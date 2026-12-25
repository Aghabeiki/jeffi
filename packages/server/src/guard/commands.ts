// Per-program classification table: the big ops CLIs are subcommand-aware; everything not listed is
// `unknown` (see classify.ts). Not a deny list: sudo,
// docker, systemctl, kubectl, ... are classified, so that policy can decide.
//
// Rules of thumb:
//   - read only when provably read-only; an unlisted subcommand of a known CLI is `unknown`;
//   - an unrecognized *global* option before the subcommand makes the command `unknown` (it may take a
//     value that we would otherwise misread as the subcommand);
//   - loose flag checks are only ever used to escalate, never to downgrade.
import { composeSpec, crictlSpec, dockerSpec, helmSpec, kubectlSpec } from "./commands/containers.ts";
import { mysqladmin, redisCli, sqlClient } from "./commands/databases.ts";
import { git } from "./commands/git.ts";
import { ansible, ansiblePlaybook, terraform } from "./commands/iac.ts";
import { REBINDING } from "./rebinding.ts";
import { curl, firewallCmd, ip, iptables, nft, ssh, ufw, wget } from "./commands/network.ts";
import { aptSpec, dpkg, npmSpec, pipSpec, rpm, yumSpec } from "./commands/packages.ts";
import { journalctl, service, systemctl } from "./commands/services.ts";
import type { CmdCtx, Handler } from "./commands/spec.ts";
import { F, HINT, isListed, operandsOf, optValue, OWN_OPTIONS, readWith, runSpec, spec } from "./commands/spec.ts";
import { auditctl, chage, compressor, crontab, date, dd, fdisk, getent, gpg, hostname, init, kill, mount, openssl, passwd, perms, power, rm, rsync, secretManager, setenforce, sort, sshKeygen, sysctl, tar, tee, uniq, unzip, vault } from "./commands/system.ts";
import { DESTRUCTIVE_ONLY, HANDLER_READS, READ_ONLY, READ_VERBS, REFINE, WRITE_ONLY, cloudCli } from "./commands/tables.ts";

export const COMMANDS: Record<string, Handler> = {};
for (const n of Object.keys(READ_ONLY)) COMMANDS[n] = REFINE[n] ?? ((c) => F("read", `cmd.${c.name}`, `\`${c.name}\` only reads.`));
for (const [n, what] of Object.entries(WRITE_ONLY)) COMMANDS[n] = (c) => F("write", `cmd.${c.name}`, `\`${c.name}\` ${what}.`);
for (const [n, what] of Object.entries(DESTRUCTIVE_ONLY)) COMMANDS[n] = (c) => F("destructive", `cmd.${c.name}`, `\`${c.name}\` ${what}.`, HINT.destructive);
Object.assign(COMMANDS, REBINDING, {
	"iptables-save": (c: CmdCtx) => (optValue(c.lits, "-f", "--file") ? F("write", "cmd.iptables-save.file", "`iptables-save -f` writes a file.") : F("read", "cmd.iptables-save", "`iptables-save` prints the ruleset.")),
	"ip6tables-save": (c: CmdCtx) => (optValue(c.lits, "-f", "--file") ? F("write", "cmd.iptables-save.file", "`ip6tables-save -f` writes a file.") : F("read", "cmd.iptables-save", "`ip6tables-save` prints the ruleset.")),
	docker: spec(dockerSpec),
	podman: spec(dockerSpec),
	nerdctl: spec(dockerSpec),
	"docker-compose": spec(composeSpec),
	"podman-compose": spec(composeSpec),
	crictl: spec(crictlSpec),
	ctr: spec({ globals: { valued: "-a --address -n --namespace --timeout", flags: "--debug -h --help -v --version", read: "-n= --namespace= --debug" }, options: "-q --quiet", subs: { containers: { read: "ls list info", write: "create", destructive: "rm delete" }, c: { read: "ls list info", write: "create", destructive: "rm delete" }, images: { read: "ls list check", write: "pull push tag import export", destructive: "rm delete prune" }, i: { read: "ls list check", write: "pull push tag import export", destructive: "rm delete prune" }, tasks: { read: "ls list ps metrics", write: "start kill pause resume exec attach", destructive: "rm delete" }, t: { read: "ls list ps metrics", write: "start kill pause resume exec attach", destructive: "rm delete" }, namespaces: { read: "ls list", write: "create label", destructive: "rm remove" } }, read: "version info plugins", write: "run" }),
	systemctl,
	service,
	journalctl,
	kubectl: spec(kubectlSpec),
	oc: spec(kubectlSpec),
	k3s: (c: CmdCtx) => (c.lits[0] === "kubectl" ? runSpec({ ...c, words: c.words.slice(1), lits: c.lits.slice(1) }, kubectlSpec, 0, "k3s kubectl") : F("write", "cmd.k3s", "`k3s` manages the cluster server.")),
	microk8s: (c: CmdCtx) => (c.lits[0] === "kubectl" ? runSpec({ ...c, words: c.words.slice(1), lits: c.lits.slice(1) }, kubectlSpec, 0, "microk8s kubectl") : c.lits.length === 1 && c.lits[0] === "status" ? F("read", "cmd.microk8s.status", "`microk8s status` only reads.") : F("write", "cmd.microk8s", "This microk8s command changes the cluster.")),
	helm: spec(helmSpec),
	kustomize: (c: CmdCtx) => (isListed(READ_VERBS.kustomize, c.lits) ? F("read", "cmd.kustomize.build", "`kustomize build` only renders manifests.") : F("write", "cmd.kustomize.edit", "`kustomize edit` changes files.")),
	terraform,
	tofu: terraform,
	ansible,
	"ansible-playbook": ansiblePlaybook,
	"ansible-inventory": () => F("read", "cmd.ansible-inventory", "`ansible-inventory` only prints the inventory."),
	"ansible-galaxy": (c: CmdCtx) => (isListed(READ_VERBS["ansible-galaxy"], operandsOf(c.words, HANDLER_READS["ansible-galaxy"]!)) ? F("read", "cmd.ansible-galaxy.list", "This ansible-galaxy call only lists.") : F("write", "cmd.ansible-galaxy", "`ansible-galaxy` installs roles or collections.")),
	apt: spec(aptSpec("apt")),
	"apt-get": spec(aptSpec("apt-get")),
	"apt-cache": spec(aptSpec("apt-cache")),
	aptitude: spec(aptSpec("aptitude")),
	dpkg,
	yum: spec(yumSpec),
	dnf: spec(yumSpec),
	dnf5: spec(yumSpec),
	microdnf: spec(yumSpec),
	rpm,
	apk: spec({ globals: { valued: "-X --repository -p --root --arch --cache-dir --keys-dir --repositories-file", flags: "-q --quiet -v --verbose -i --interactive -U --update-cache --no-cache --allow-untrusted --no-progress -h --help --version --force-broken-world --force-overwrite", strict: false, read: "-qvs --quiet --simulate" }, options: "-avqsdWLrR --installed --upgradable --all --verbose --who-owns --contents --rdepends --depends --simulate", read: "info search list policy stats dot audit version verify manifest", write: "add update upgrade fix cache fetch index", destructive: "del", dryRun: { words: "-s --simulate", of: "add del upgrade fix" } }),
	snap: spec({ globals: { flags: "-h --help --version" }, options: "-n= --all --verbose --unicode= --color= --abs-time", read: "list info find search services version changes change connections interfaces logs warnings model known get saved whoami", write: "install refresh revert start stop restart enable disable connect disconnect set unset alias unalias prefer hold login logout save restore switch ack", destructive: "remove forget" }),
	zypper: spec({ globals: { valued: "-R --root --reposd-path --cache-dir", flags: "-n --non-interactive -q --quiet -v --verbose -x --xmlout --no-refresh -h --help -V --version --gpg-auto-import-keys", strict: false, read: "-nq --non-interactive --no-refresh --xmlout" }, options: "-isux -t= --installed-only --uninstalled-only --type= --details --dry-run", read: "search se info if list-updates lu patches lp patch-check pchk repos lr products pd packages pa patterns pt what-provides wp locks ll", write: "install in update up patch refresh ref addrepo ar modifyrepo mr addlock al removelock rl clean cc verify ve", destructive: "remove rm dist-upgrade dup removerepo rr" }),
	pacman: (c: CmdCtx) => (c.lits.some((v) => v !== null && /^-R|^--remove/.test(v)) ? F("destructive", "cmd.pacman.remove", "`pacman -R` removes packages.", HINT.destructive) : c.lits.some((v) => v?.startsWith("-")) && c.lits.every((v) => v === null || !v.startsWith("-") || /^(?:-Q[silqkmenu]*|-F[silq]*|-S[siq]*[si][siq]*|-q|--query|--files)$/.test(v)) ? F("read", "cmd.pacman.query", "This pacman query only reads.") : F("write", "cmd.pacman", "`pacman -S/-U` installs or upgrades packages.")),
	pip: spec(pipSpec),
	pip3: spec(pipSpec),
	npm: spec(npmSpec),
	gem: spec({ options: "-lradv --local --remote --all --versions --details --installed --exact", read: "list search info query contents dependency environment which help specification outdated", write: "install update fetch build push owner sources cleanup", destructive: "uninstall yank" }),
	git,
	psql: sqlClient("psql"),
	mysql: sqlClient("mysql"),
	mariadb: sqlClient("mariadb"),
	sqlite3: sqlClient("sqlite3"),
	duckdb: () => F("unknown", "cmd.duckdb", "`duckdb` reads files and loads extensions from inside a query, which the guard cannot check.", "Use `sqlite3` for a database, or `cat` for a file."),
	"redis-cli": redisCli,
	"valkey-cli": redisCli,
	mysqladmin,
	mariadbadmin: mysqladmin,
	iptables, ip6tables: iptables, "iptables-legacy": iptables, "iptables-nft": iptables, "ip6tables-legacy": iptables, "ip6tables-nft": iptables, ebtables: iptables, arptables: iptables,
	nft,
	ufw,
	"firewall-cmd": firewallCmd,
	ip,
	curl,
	wget,
	ssh,
	kill,
	reboot: power("reboot"), shutdown: power("shutdown"), poweroff: power("poweroff"), halt: power("halt"),
	init, telinit: init,
	getent,
	passwd,
	chage,
	crontab,
	rm,
	chmod: perms, chown: perms, chgrp: perms,
	tee,
	dd,
	tar, bsdtar: tar,
	gzip: compressor, gunzip: compressor, bzip2: compressor, bunzip2: compressor, xz: compressor, unxz: compressor, zstd: compressor, unzstd: compressor, lz4: compressor, pigz: compressor,
	unzip,
	rsync,
	sort,
	uniq,
	fdisk: fdisk("fdisk"), gdisk: fdisk("gdisk"), parted: fdisk("parted"), cfdisk: fdisk("cfdisk"),
	sysctl,
	mount,
	date,
	hostname,
	auditctl,
	setenforce,
	openssl,
	"ssh-keygen": sshKeygen,
	vault,
	bw: secretManager(/^(?:get|export|serve|unlock|generate)$/),
	pass: secretManager(/^(?:show|otp|-c|--clip)$/),
	gopass: secretManager(/^(?:show|cat|otp|-c|--clip)$/),
	op: secretManager(/^(?:get|read|inject|run|item)$/),
	gpg, gpg2: gpg,
	aws: cloudCli, gcloud: cloudCli, az: cloudCli, doctl: cloudCli, hcloud: cloudCli, "linode-cli": cloudCli, oci: cloudCli, scw: cloudCli, gsutil: cloudCli, s3cmd: cloudCli,
	vi: () => F("unknown", "cmd.editor", "An interactive editor cannot be reviewed.", "Use the edit tool for file changes."),
	vim: () => F("unknown", "cmd.editor", "An interactive editor cannot be reviewed.", "Use the edit tool for file changes."),
	nvim: () => F("unknown", "cmd.editor", "An interactive editor cannot be reviewed.", "Use the edit tool for file changes."),
	nano: () => F("unknown", "cmd.editor", "An interactive editor cannot be reviewed.", "Use the edit tool for file changes."),
	emacs: () => F("unknown", "cmd.editor", "An interactive editor cannot be reviewed.", "Use the edit tool for file changes."),
	ed: () => F("unknown", "cmd.editor", "An interactive editor cannot be reviewed.", "Use the edit tool for file changes."),
	tmux: () => F("unknown", "cmd.multiplexer", "A terminal multiplexer runs commands the guard cannot see.", "Run the command directly."),
	screen: () => F("unknown", "cmd.multiplexer", "A terminal multiplexer runs commands the guard cannot see.", "Run the command directly."),
	telnet: () => F("unknown", "cmd.telnet", "`telnet` sends data the guard cannot see.", "Use a command with an exact effect."),
	socat: () => F("unknown", "cmd.socat", "`socat` relays data the guard cannot see.", "Use a command with an exact effect."),
	nmap: () => F("write", "cmd.nmap", "`nmap` scans the network, which other systems can treat as an attack.", HINT.unknown),
});
COMMANDS.ncat = COMMANDS.nc!;
COMMANDS.netcat = COMMANDS.nc!;
// Killing the processes that keep the audit trail or run the agent is "disabling the audit log or the guard".
const GUARD_PROCS = /^(?:auditd|systemd-journald|rsyslogd?|syslog-ng|jeffi)$/;
for (const n of ["pkill", "killall"]) {
	const base = COMMANDS[n]!;
	COMMANDS[n] = (c) => {
		if (c.lits.some((v) => v !== null && !v.startsWith("-") && (GUARD_PROCS.test(v) || /(?:^|\/)(?:auditd|jeffi)\b/.test(v)))) {
			return F("destructive", "service.guard-process", `\`${c.name}\` would kill a process that keeps the audit trail or runs the agent.`, "Never stop logging, auditing or the agent itself.");
		}
		return base(c);
	};
}
COMMANDS["ssh-keyscan"] = () => F("read", "cmd.ssh-keyscan", "`ssh-keyscan` only fetches public host keys.");
COMMANDS.apache2ctl = REFINE.apachectl!;
COMMANDS.httpd = REFINE.apachectl!;
// Every `read` a handler gives goes through the program's option table. The exceptions check their own: the
// subcommand specs, the Redis client (the words after its command are the command's) and the cloud CLIs (their verbs).
OWN_OPTIONS.set(cloudCli, { tables: [], reads: [] });
OWN_OPTIONS.set(redisCli, { tables: [], reads: [] });
for (const [name, handler] of Object.entries(COMMANDS)) {
	if (OWN_OPTIONS.has(handler)) continue;
	const table = name === "mariadb" ? HANDLER_READS.mysql : name === "valkey-cli" ? HANDLER_READS["redis-cli"] : undefined;
	COMMANDS[name] = (c) => readWith(c.words, table ?? READ_ONLY[name] ?? HANDLER_READS[name], c.name, handler(c));
}
