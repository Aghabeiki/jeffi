/**
 * Zero-native-addon Linux PTY for the admin runtime terminal (`/ws/terminal`): a small /usr/bin/perl relay (perl-base,
 * preinstalled on Debian node images and Linux distros) owns the /dev/ptmx master, forks the shell on /dev/pts/N and
 * bridges stdin/stdout. Its fd 3 carries resize commands ("rows cols\n"). The ioctls are Linux constants, identical on
 * x86_64 and aarch64: TIOCGPTN, TIOCSPTLCK, TIOCSWINSZ, TIOCSCTTY.
 *
 * When the relay ends (the terminal closed, or the shell exited) the daemon ends the shell's whole session
 * (session.ts), including background jobs the shell put in process groups of their own.
 *
 * The shell runs with HOME, the npm global prefix and the Claude config dir inside <dataDir>, so installs and CLI
 * state survive container upgrades (see docker/entrypoint.sh).
 */
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { NPM_CACHE_DIR } from "../mcp/child-env.ts";
import { pathExists } from "../store/exists.ts";
import { endSession } from "./session.ts";

export interface PtyOptions {
	dataDir: string;
	cols?: number;
	rows?: number;
	env?: NodeJS.ProcessEnv;
	shell?: string;
}
export interface PtyHandle {
	write(data: Buffer | string): void;
	resize(cols: number, rows: number): void;
	onData(cb: (chunk: Buffer) => void): void;
	onExit(cb: (code: number) => void): void;
	kill(): void;
}

/** Clamps to [lo, hi], falling back to `fallback` for NaN / non-integers. */
const clamp = (value: number | undefined, lo: number, hi: number, fallback: number): number => {
	const n = Math.trunc(Number(value));
	return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : fallback;
};

/** The relay's stderr is read only until it has named the shell's session. */
const STDERR_CAP = 4096;

const PERL_PTY_SCRIPT = `
use strict;
use warnings;
use POSIX qw(setsid);
my ($rows, $cols, $shell, @shellArgs) = @ARGV;
sysopen(my $ptmx, "/dev/ptmx", 2) or die "ptmx: $!";
my $num = pack("L", 0);
ioctl($ptmx, 0x80045430, $num) or die "TIOCGPTN: $!";
$num = unpack("L", $num);
my $lock = pack("L", 0);
ioctl($ptmx, 0x40045431, $lock) or die "TIOCSPTLCK: $!";
ioctl($ptmx, 0x5414, pack("SSSS", $rows, $cols, 0, 0)) or die "TIOCSWINSZ: $!";
$SIG{CHLD} = sub { };    # only wakes select(); the shell is reaped by the waitpid below
my $pid = fork();
die "fork: $!" unless defined $pid;
if ($pid == 0) {
	close($ptmx);
	setsid();
	sysopen(my $pts, "/dev/pts/$num", 2) or die "pts: $!";
	ioctl($pts, 0x540E, 0);
	POSIX::dup2(fileno($pts), 0);
	POSIX::dup2(fileno($pts), 1);
	POSIX::dup2(fileno($pts), 2);
	close($pts) if fileno($pts) > 2;
	exec { $shell } $shell, @shellArgs;
	die "exec $shell: $!";
}
# The daemon ends the shell's whole session when the terminal closes (terminal/session.ts); it needs the shell's pid.
# The tag lets it skip anything else perl writes to stderr first (locale warnings).
syswrite(STDERR, "SID=$pid\n");
open(my $ctrl, "+<&=3") or die "ctrl: $!";
$SIG{TERM} = $SIG{INT} = $SIG{HUP} = sub { kill("HUP", -$pid) };
my $buf = "";
my $watchCtrl = 1;
my $status = -1;
while (1) {
	# A background job that holds the terminal keeps the master open after the shell is gone, so EOF on the master
	# cannot be relied on: the shell's own exit ends the terminal.
	if (waitpid($pid, 1) > 0) { $status = $?; last; }
	my $rin = "";
	vec($rin, fileno(STDIN), 1) = 1;
	vec($rin, fileno($ptmx), 1) = 1;
	vec($rin, fileno($ctrl), 1) = 1 if $watchCtrl;
	# The timeout covers a SIGCHLD that lands between the waitpid above and this select.
	my $n = select(my $rout = $rin, undef, undef, 1);
	next if $n == 0 || ($n < 0 && $!{EINTR});
	last if $n < 0;
	if (vec($rout, fileno(STDIN), 1)) {
		my $chunk;
		my $got = sysread(STDIN, $chunk, 65536);
		if (!defined $got || $got == 0) { close($ptmx); last; }
		syswrite($ptmx, $chunk);
	}
	if (vec($rout, fileno($ptmx), 1)) {
		my $chunk;
		my $got = sysread($ptmx, $chunk, 65536);
		last unless defined $got && $got > 0;
		syswrite(STDOUT, $chunk);
	}
	if ($watchCtrl && vec($rout, fileno($ctrl), 1)) {
		my $chunk;
		my $got = sysread($ctrl, $chunk, 4096);
		if (!defined $got || $got == 0) { $watchCtrl = 0; next; }
		$buf .= $chunk;
		while ($buf =~ s/^([^\\n]*)\\n//) {
			my ($r, $c) = split(/ /, $1);
			next unless defined $r && defined $c;
			ioctl($ptmx, 0x5414, pack("SSSS", $r, $c, 0, 0));
			kill("WINCH", -$pid);
		}
	}
}
if ($status != -1) {
	# The shell exited: pass on what it wrote last, without waiting for a job that still holds the terminal.
	my $rest = "";
	vec($rest, fileno($ptmx), 1) = 1;
	while (select(my $ready = $rest, undef, undef, 0) > 0) {
		my $got = sysread($ptmx, my $chunk, 65536);
		last unless defined $got && $got > 0;
		syswrite(STDOUT, $chunk);
	}
} else {
	kill("HUP", -$pid);
	for my $i (1 .. 20) {
		my $reaped = waitpid($pid, 1);
		if ($reaped > 0) { $status = $?; last; }
		select(undef, undef, undef, 0.025);
	}
}
# The shell is gone or about to be, but a background job that ignored HUP (nohup, disown) is still in its process group:
# KILL the group in every case, so closing a terminal never leaves one behind. The group id cannot be reused while a member lives.
kill("KILL", -$pid);
if ($status == -1) { waitpid($pid, 0); $status = $?; }
exit($status >> 8);
`;

/** The environment for optional pass-through vars; JEFFI_* and NODE_OPTIONS never reach the shell. */
const PASS_THROUGH = ["TZ", "LC_ALL", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"] as const;

export async function spawnPty(options: PtyOptions): Promise<PtyHandle> {
	const root = resolve(options.dataDir);
	const sourceEnv = options.env ?? process.env;
	const homeDir = join(root, "home");
	const claudeDir = sourceEnv.CLAUDE_CONFIG_DIR ?? join(root, "claude");
	const npmPrefix = join(root, "npm");
	const binDir = join(root, "bin");
	const npmCache = NPM_CACHE_DIR; // the per-UID cache every npm of the server shares (mcp/child-env.ts)
	for (const [dir, mode] of [[homeDir, 0o700], [claudeDir, 0o700], [npmPrefix, 0o755], [binDir, 0o755], [npmCache, 0o700]] as const) {
		await mkdir(dir, { recursive: true, mode });
	}
	const childEnv: NodeJS.ProcessEnv = {
		HOME: homeDir,
		// `npm install -g <pkg>` then lands its bins in <dataDir>/npm/bin without --prefix.
		NPM_CONFIG_PREFIX: npmPrefix,
		NPM_CONFIG_CACHE: npmCache,
		CLAUDE_CONFIG_DIR: claudeDir,
		PATH: [binDir, join(npmPrefix, "bin"), sourceEnv.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"].join(":"),
		TERM: "xterm-256color",
		COLORTERM: "truecolor",
		LANG: sourceEnv.LANG ?? "C.UTF-8",
		// `claude auth login` prints its clickable link instead of failing on a missing xdg-open.
		BROWSER: "echo",
		PERL_BADLANG: "0", // an uninstalled LANG/LC_ALL must not put a warning on the relay's stderr
		PS1: "Jeffi:\\w\\$ ",
	};
	for (const name of PASS_THROUGH) {
		const value = sourceEnv[name];
		if (value !== undefined) childEnv[name] = value;
	}
	const shell = options.shell ?? ((await pathExists("/bin/bash")) ? "/bin/bash" : "/bin/sh");
	const shellArgs = shell.endsWith("bash") ? ["--noprofile", "--norc", "-i"] : ["-i"];
	const rows = clamp(options.rows, 5, 200, 24);
	const cols = clamp(options.cols, 20, 400, 80);
	const child = spawn("perl", ["-e", PERL_PTY_SCRIPT, String(rows), String(cols), shell, ...shellArgs], { cwd: homeDir, env: childEnv, stdio: ["pipe", "pipe", "pipe", "pipe"] });
	const control = child.stdio[3] as NodeJS.WritableStream;
	// A missing perl is an async 'error' on the child, and a write after the shell went away is EPIPE on its pipes: neither may reach the process.
	let failure: Error | undefined;
	const exitListeners: ((code: number) => void)[] = [];
	child.on("error", (error) => {
		failure = error;
		for (const cb of exitListeners) cb(127);
	});
	// The relay tells the shell's pid on stderr as `SID=<pid>`, after any warnings perl prints first, the id of its session. However the relay ends, nothing the shell started outlives it.
	let shellPid: number | undefined;
	let stderrText = "";
	child.stderr.on("data", (chunk: Buffer) => {
		if (shellPid !== undefined || stderrText.length >= STDERR_CAP) return;
		stderrText += chunk.toString();
		const pid = Number(/^SID=(\d+)$/m.exec(stderrText)?.[1]);
		if (Number.isInteger(pid) && pid > 1) shellPid = pid;
	});
	child.on("exit", () => {
		if (shellPid !== undefined) void endSession(shellPid).catch((error) => console.error(`terminal: could not end session ${shellPid}:`, error));
	});
	for (const pipe of [child.stdin, child.stdout, child.stderr, control] as (NodeJS.EventEmitter | null)[]) pipe?.on("error", () => undefined); // The shell is gone; its exit is reported by 'exit'.
	return {
		write: (data) => {
			child.stdin?.write(data);
		},
		resize: (nextCols, nextRows) => {
			control.write(`${clamp(nextRows, 5, 200, rows)} ${clamp(nextCols, 20, 400, cols)}\n`);
		},
		onData: (cb) => {
			child.stdout?.on("data", cb);
		},
		onExit: (cb) => {
			if (failure !== undefined) return void queueMicrotask(() => cb(127));
			exitListeners.push(cb);
			child.on("exit", (code) => cb(code ?? 1));
		},
		kill: () => {
			child.stdin?.end();
			control.end();
			child.kill("SIGTERM");
			const force = setTimeout(() => child.kill("SIGKILL"), 1000);
			force.unref();
		},
	};
}