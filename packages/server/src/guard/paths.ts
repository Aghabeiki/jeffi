// Path rules shared by the file tools and by bash operands, redirects and copy/move destinations.
//
// The guard never sees the remote host's filesystem or cwd, so rules match on path *shape*: absolute
// prefixes for system locations, and segment suffixes (`(^|/)\.ssh/...`) for things that can live in any
// home directory, so a relative `.ssh/authorized_keys` matches as well as `/root/.ssh/authorized_keys`.
//
//   secret     reading is `unknown` (always asked), writing is `destructive` (private keys, shadow, vault/credential stores)
//   critical   writing is `destructive` (access control, boot, disks, network and firewall config)
//   agent      the agent's own policy, audit log and data: writing is `destructive`, reading it is `unknown` when `readForbidden`
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandClass } from "@jeffi/shared/protocol";
import { compileGlob } from "./glob.ts";

export interface Finding {
	class: CommandClass;
	rule: string;
	reason: string;
	hint?: string;
}

/** read: the content is read · write: created, changed or removed · meta: only names/metadata (ls, stat, chmod) */
export type Access = "read" | "write" | "meta";

export interface ProtectedPath {
	path: string;
	/** Reading it asks too (e.g. the agent's ssh identities). Default: reading is allowed. */
	readForbidden?: boolean;
	/** For messages, e.g. "the guard policy". */
	label?: string;
}

export interface PathRules {
	/** The agent's own config, data and audit paths, as they exist on hosts the agent can reach. */
	agentPaths: readonly ProtectedPath[];
	/**
	 * The working directory relative paths resolve against: the host's `cwd`, else the login's home (`~`), then any
	 * literal `cd` the command makes. Absent after a `cd` the guard cannot follow: relative paths are then matched by
	 * shape (see agentMatches).
	 */
	cwd?: string;
}

// Files in a .ssh directory that are not private keys.
const SSH_PUBLIC = /^(?:authorized_keys2?|known_hosts(?:\.old)?|config|rc|environment|[^/]+\.pub)$/;

interface Rule {
	re: RegExp;
	what: string;
}

const SECRET: Rule[] = [
	{ re: /^\/etc\/g?shadow-?$/, what: "the password hash database" },
	{ re: /^\/etc\/security\/opasswd$/, what: "old password hashes" },
	{ re: /^\/etc\/ssh\/ssh_host_[^/]*_key$/, what: "an SSH host private key" },
	{ re: /^\/etc\/(?:ssl|pki\/tls)\/private(?:\/|$)/, what: "the TLS private key store" },
	{ re: /^\/etc\/letsencrypt\/(?:live|archive)\/.*privkey[^/]*$/, what: "a TLS private key" },
	{ re: /^\/etc\/kubernetes\/(?:admin|super-admin|controller-manager|scheduler|kubelet)\.conf$/, what: "a Kubernetes admin credential" },
	{ re: /(?:^|\/)[^/]+\.(?:key|p12|pfx|jks|keystore)$/, what: "a private key file" },
	{ re: /(?:^|\/)[^/]*(?:privkey|private[-_.]?key|[-_.]key)\.pem$/, what: "a private key file" },
	{ re: /(?:^|\/)\.gnupg\/(?:private-keys-v1\.d(?:\/|$)|secring\.gpg$)/, what: "GnuPG secret keys" },
	{ re: /(?:^|\/)\.vault-token$/, what: "a Vault token" },
	{ re: /^\/(?:var\/lib|opt)\/vault(?:\/|$)/, what: "Vault storage" },
	{ re: /(?:^|\/)\.config\/Bitwarden CLI(?:\/|$)/, what: "the Bitwarden vault" },
	{ re: /(?:^|\/)\.password-store(?:\/|$)/, what: "a pass password store" },
	{ re: /(?:^|\/)\.aws\/credentials$/, what: "AWS credentials" },
	{ re: /(?:^|\/)\.docker\/config\.json$/, what: "registry credentials" },
	{ re: /(?:^|\/)\.kube\/config$/, what: "a kubeconfig with cluster credentials" },
	{ re: /(?:^|\/)\.(?:netrc|pgpass|my\.cnf)$/, what: "stored passwords" },
	{ re: /^\/proc\/(?:\d+|self|\*)\/environ$/, what: "a process environment (often holds secrets)" },
];

/** The SECRET rules above in words, for Settings → Policy (locked rows: they hold on every host, whatever the policy says). */
export const BUILTIN_SECRET_SHAPES: readonly { path: string; label: string; readForbidden: boolean }[] = [
	{ path: "/etc/shadow, /etc/gshadow, /etc/security/opasswd", label: "password hashes", readForbidden: true },
	{ path: "~/.ssh/<private keys>, /etc/ssh/ssh_host_*_key", label: "SSH private keys", readForbidden: true },
	{ path: "/etc/ssl/private, *.key, *.p12, *privkey*.pem, ~/.gnupg private keys", label: "TLS and other private keys", readForbidden: true },
	{ path: "/var/lib/vault, /opt/vault, ~/.vault-token", label: "Vault storage and tokens", readForbidden: true },
	{ path: "~/.config/Bitwarden CLI, ~/.password-store", label: "password stores", readForbidden: true },
	{ path: "~/.aws/credentials, ~/.docker/config.json, ~/.kube/config, /etc/kubernetes/admin.conf", label: "cloud and cluster credentials", readForbidden: true },
	{ path: "~/.netrc, ~/.pgpass, ~/.my.cnf", label: "stored passwords", readForbidden: true },
	{ path: "/proc/*/environ", label: "process environments", readForbidden: true },
	{ path: "/var/log/audit", label: "the system audit log (never changed)", readForbidden: false },
];

/** Directories whose contents are mostly secret: a glob inside them, or archiving/copying them, reads secrets. */
const SECRET_DIRS = [/(?:^|\/)\.ssh$/, /^\/etc\/ssh$/, /^\/etc\/(?:ssl|pki\/tls)\/private$/, /(?:^|\/)\.gnupg$/, /^\/etc\/letsencrypt(?:\/(?:live|archive)(?:\/[^/]+)?)?$/, /(?:^|\/)\.password-store$/, /^\/(?:var\/lib|opt)\/vault$/, /^\/etc\/kubernetes\/pki$/];

const CRITICAL: Rule[] = [
	{ re: /(?:^|\/)\.ssh\/authorized_keys2?$/, what: "SSH login keys (a mistake locks people out or lets someone in)" },
	{ re: /^\/etc\/ssh\/sshd_config(?:\.d(?:\/|$)|$)/, what: "the SSH server config (a mistake locks everyone out)" },
	{ re: /^\/etc\/sudoers(?:\.d(?:\/|$)|$)/, what: "sudo rules" },
	{ re: /^\/etc\/(?:passwd|group|gshadow|shadow)-?$/, what: "the user database" },
	{ re: /^\/etc\/(?:pam\.d|security)(?:\/|$)/, what: "login authentication config" },
	{ re: /^\/etc\/(?:fstab|crypttab)$/, what: "boot-time mounts" },
	{ re: /^\/boot(?:\/|$)/, what: "the boot partition" },
	{ re: /^\/etc\/default\/grub$/, what: "the boot loader config" },
	{ re: /^\/etc\/(?:network\/interfaces(?:\.d)?|netplan|sysconfig\/network-scripts|NetworkManager\/system-connections)(?:\/|$)/, what: "network config (a mistake cuts the host off)" },
	{ re: /^\/etc\/(?:iptables|nftables\.conf|nftables\.d|ufw|firewalld)(?:\/|$)/, what: "firewall rules" },
	{ re: /^\/etc\/ld\.so\.preload$/, what: "the global library preload list" },
	{ re: /^\/dev\/(?:sd|hd|vd|xvd|nvme|mmcblk|md|dm-|loop|disk\/|mapper\/)/, what: "a raw disk device" },
	{ re: /^\/proc\/sysrq-trigger$/, what: "the kernel SysRq trigger (can reboot the host)" },
	{ re: /^\/(?:bin|sbin|lib|lib32|lib64|usr\/(?:bin|sbin|lib|lib64|libexec))(?:\/|$)/, what: "system binaries and libraries" },
	{ re: /^\/(?:etc|usr|var|home|root|opt|srv|boot|bin|sbin|lib|lib64|proc|sys|dev|run)?$/, what: "a top-level system directory" },
];

/** Normalize without resolving against an unknown cwd. `~` and `~user` stay as written. */
export function normalizePath(path: string): string {
	if (!path) return path;
	const n = posix.normalize(path);
	return n.length > 1 ? n.replace(/\/+$/, "") : n;
}

// ───────────────────────────── the agent's own paths ─────────────────────────────
//
// Protection never depends on the order of `agentPaths`: every rule that matches a path applies, and the most
// restrictive wins (a readForbidden entry inside a write-only one stays unreadable, and no entry can carve a readable
// hole into a readForbidden one). Paths are compared case-insensitively (a case-insensitive filesystem must not be a
// way around a rule; on Linux this only over-protects), after lexical normalisation (`..`, `.`, `//`, trailing `/`).
// A written path is checked in every absolute form it can take: as written, against the working directory, with `~`
// expanded to each home directory the rules mention, and through `/proc/<pid>/root`. Symlinks on the host are not
// visible to the guard; loadGuard adds each protected path's realpath on the server's own machine, and links *to* a
// protected path are refused when they are made (see classify.ts).

const fold = (s: string) => s.toLowerCase();
const segments = (p: string) => p.split("/").filter((s) => s !== "" && s !== ".");

function within(path: string, root: string): boolean {
	const a = fold(path);
	const r = fold(root);
	return a === r || a.startsWith(r === "/" ? "/" : `${r}/`);
}

function homesOf(rules: PathRules): string[] {
	const homes = new Set<string>(["/root"]);
	for (const p of rules.agentPaths) {
		const m = /^(\/home\/[^/]+)(?:\/|$)/.exec(normalizePath(p.path));
		if (m) homes.add(m[1]!);
	}
	return [...homes];
}

/** The absolute forms a written path can take on the host, plus the path as written (normalised). */
export function pathForms(path: string, rules: PathRules): string[] {
	const n = normalizePath(path);
	if (!n) return [];
	const out = new Set<string>([n]);
	// As written (normalising would drop the `~` of `~/..`), and from the working directory, itself perhaps under `~`.
	// Also `~name`: without such a user it is a plain name in that directory. Only `~` and `~/...` are always the home.
	const written = !/^(?:\/|~(?:\/|$))/.test(n) && rules.cwd !== undefined ? [path, `${rules.cwd}/${path}`] : [path];
	for (const p of written) {
		const m = /^~([^/]*)(?:\/(.*))?$/s.exec(p);
		if (m) {
			const user = m[1]!;
			const homes = user ? [user === "root" ? "/root" : `/home/${user}`] : homesOf(rules);
			for (const h of homes) out.add(normalizePath(`${h}/${m[2] ?? ""}`));
		} else if (p.startsWith("/")) out.add(normalizePath(p));
	}
	for (const f of [...out]) {
		// /proc/<pid>/root/<p> is <p>; /proc/<pid>/cwd/<p> is <p> relative to an unknown directory.
		const root = /^\/proc\/[^/]+\/root(\/.*)?$/.exec(f);
		if (root) out.add(normalizePath(root[1] ?? "/"));
		const cwd = /^\/proc\/[^/]+\/cwd(?:\/(.*))?$/.exec(f);
		if (cwd?.[1]) out.add(normalizePath(cwd[1]));
	}
	return [...out];
}

/**
 * Every protected path the written path is (inside) of. A relative path, as written, also matches a
 * readForbidden path when its leading segments are that path's trailing ones (`push/vapid.json` could be
 * `<data>/push/vapid.json`); write-only entries are matched on absolute forms only, so ordinary relative writes on
 * other hosts are not caught by the shape of the server's data dir.
 */
export function agentMatches(path: string, rules: PathRules): ProtectedPath[] {
	const forms = pathForms(path, rules);
	return rules.agentPaths.filter((p) => {
		const root = normalizePath(p.path);
		if (!root) return false;
		return forms.some((f) => {
			if (f.startsWith("/")) return within(f, root);
			if (f.startsWith("~") || !p.readForbidden) return false;
			const rel = segments(f).filter((s) => s !== "..").map(fold);
			const tail = segments(root).map(fold);
			for (let j = Math.min(rel.length, tail.length); j >= 1; j--) {
				if (tail.slice(tail.length - j).every((s, i) => s === rel[i])) return true;
			}
			return false;
		});
	});
}

/** The most restrictive protected path matching `path`: a readForbidden one if any matches. */
function underAgent(path: string, rules: PathRules): ProtectedPath | undefined {
	const hits = agentMatches(path, rules);
	return hits.find((h) => h.readForbidden) ?? hits.sort((a, b) => b.path.length - a.path.length)[0];
}

/**
 * A protected path strictly *inside* the written directory (reading it recursively, archiving or copying it, or
 * linking to it reaches the protected path). `readOnly`: only readForbidden paths count.
 */
export function containsProtected(path: string, rules: PathRules, readOnly = true): ProtectedPath | undefined {
	const forms = pathForms(path, rules).filter((f) => f.startsWith("/"));
	return rules.agentPaths.find((p) => {
		if (readOnly && !p.readForbidden) return false;
		const root = normalizePath(p.path);
		return root && forms.some((f) => fold(f) !== fold(root) && within(root, f));
	});
}

/**
 * Could a glob reach a protected path? "inside": it matches the protected path or something in it (reading it reads
 * protected content); "ancestor": it matches a directory holding one (only a recursive reader reaches it).
 * Compared segment by segment, case-insensitively, against each absolute form of the pattern.
 */
export function globReachesProtected(pattern: string, rules: PathRules, readOnly = true): { reach: "inside" | "ancestor"; path: ProtectedPath } | null {
	let ancestor: { reach: "ancestor"; path: ProtectedPath } | null = null;
	for (const form of pathForms(pattern, rules)) {
		if (!form.startsWith("/")) continue;
		const g = segments(form);
		// A segment that cannot be parsed may match anything: it is read as `*`.
		const res = g.map((s) => compileGlob(s, { path: true, ignoreCase: true }) ?? (() => true));
		for (const p of rules.agentPaths) {
			if (readOnly && !p.readForbidden) continue;
			const ps = segments(normalizePath(p.path));
			const n = Math.min(g.length, ps.length);
			let ok = true;
			for (let i = 0; i < n && ok; i++) ok = res[i]!(ps[i]!);
			if (!ok) continue;
			if (g.length >= ps.length) return { reach: "inside", path: p };
			ancestor ??= { reach: "ancestor", path: p };
		}
	}
	return ancestor;
}

export function secretPath(path: string): string | null {
	const p = normalizePath(path);
	const base = posix.basename(p);
	if (/(?:^|\/)\.ssh\/[^/]+$/.test(p) && !SSH_PUBLIC.test(base)) return "an SSH private key";
	return SECRET.find((r) => r.re.test(p))?.what ?? null;
}

export function secretDir(path: string, rules: PathRules): boolean {
	return pathForms(path, rules).some((p) => SECRET_DIRS.some((re) => re.test(p)));
}

export function criticalPath(path: string): string | null {
	const p = normalizePath(path);
	return CRITICAL.find((r) => r.re.test(p))?.what ?? null;
}

/** The class a path forces on an access, or null when the path adds nothing. */
export function classifyPath(path: string, access: Access, rules: PathRules): Finding | null {
	const p = normalizePath(path);
	if (!p) return null;
	const forms = pathForms(path, rules);
	const agent = underAgent(path, rules);
	if (access === "write" && forms.some((f) => /^\/var\/log\/audit(?:\/|$)/.test(f))) {
		return { class: "destructive", rule: "path.audit-log-write", reason: `\`${path}\` is the system audit log; changing or deleting it disables the audit trail.`, hint: "Never change the audit log; read it with ausearch or aureport." };
	}
	if (agent && (access === "write" || (access === "read" && agent.readForbidden))) {
		return {
			class: access === "write" ? "destructive" : "unknown",
			rule: access === "write" ? "path.agent-write" : "path.agent-read",
			reason: `\`${path}\` is ${agent.label ?? "the agent's own config, data or audit log"}, which the agent may not ${access === "write" ? "change" : "read"}.`,
			hint: "Leave the agent's own files alone; ask the owner to change them.",
		};
	}
	if (access !== "meta") {
		const secret = forms.map(secretPath).find((s) => s !== null) ?? null;
		if (secret) {
			return {
				class: access === "write" ? "destructive" : "unknown",
				rule: access === "write" ? "path.secret-write" : "path.secret-read",
				reason: `\`${path}\` is ${secret}; the agent never reads or rewrites secret material.`,
				hint: "Check metadata only (ls -l, stat, ssh-keygen -l -f <key>.pub), or ask the owner.",
			};
		}
	}
	if (access === "write") {
		const critical = forms.map(criticalPath).find((s) => s !== null) ?? null;
		if (critical) {
			return {
				class: "destructive",
				rule: "path.critical-write",
				reason: `\`${path}\` is ${critical}.`,
				hint: "Back the file up first and change it in one exact, reviewed step.",
			};
		}
	}
	return null;
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * The spellings a file tool (read, ls, write, edit) may open for one written path, the written one first. Pi turns
 * Unicode spaces into plain ones and drops one leading `@` (some versions only after trying the path as written), then
 * its environment decodes a `file://` URL, whose encoded Unicode spaces some versions turn into plain ones too. Shell
 * commands take paths literally, so this is for the file tools only.
 */
function fileToolSpellings(path: string): string[] {
	const named = [path, path.replace(/^@/, "")].flatMap((p) => [p, p.replace(UNICODE_SPACES, " ")]);
	const decoded = named.filter((p) => p.startsWith("file://")).flatMap((p) => {
		try {
			const file = fileURLToPath(p);
			return [file, file.replace(UNICODE_SPACES, " ")];
		} catch {
			return []; // A malformed URL is opened as written, which `named` already holds.
		}
	});
	return [...new Set([...named, ...decoded])];
}

/** classifyPath over every spelling a file tool may open: the first finding, naming the path as written. */
export function classifyFilePath(path: string, access: Access, rules: PathRules): Finding | null {
	for (const spelling of fileToolSpellings(path)) {
		const finding = classifyPath(spelling, access, rules);
		if (finding) return { ...finding, reason: finding.reason.replace(`\`${spelling}\``, () => `\`${path}\``) };
	}
	return null;
}

/** Could a glob reach secret files, in any form it can take? "certain": its literal prefix sits in a secret directory
 *  or it matches a sample absolute secret path; "maybe": a relative glob matching a secret file name. */
export function globMayReachSecret(pattern: string, rules: PathRules): "certain" | "maybe" | null {
	const reach = pathForms(pattern, rules).map((p) => formMayReachSecret(p, rules));
	return reach.includes("certain") ? "certain" : reach.includes("maybe") ? "maybe" : null;
}

function formMayReachSecret(p: string, rules: PathRules): "certain" | "maybe" | null {
	const first = p.search(/[*?[]/);
	const prefix = first >= 0 ? p.slice(0, first) : p;
	const dir = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/")) : "";
	if (dir && (secretDir(dir, rules) || secretPath(dir))) return "certain";
	const matches = compileGlob(p, { path: true });
	if (!matches) return "maybe";
	if (p.startsWith("/") || p.startsWith("~")) return SECRET_SAMPLES.some(matches) ? "certain" : null;
	return SECRET_BASENAMES.some(matches) ? "maybe" : null;
}

const SECRET_SAMPLES = [
	"/etc/shadow", "/etc/gshadow", "/etc/shadow-", "/etc/ssh/ssh_host_rsa_key", "/etc/ssh/ssh_host_ed25519_key",
	"/etc/ssh/ssh_host_ecdsa_key", "/root/.ssh/id_rsa", "/root/.ssh/id_ed25519", "/home/user/.ssh/id_rsa",
	"/home/user/.ssh/id_ed25519", "~/.ssh/id_rsa", "~/.ssh/id_ed25519", "/etc/ssl/private/server.key",
	"/etc/letsencrypt/live/example.com/privkey.pem", "/root/.vault-token", "~/.vault-token", "/root/.aws/credentials",
	"~/.aws/credentials", "/etc/kubernetes/admin.conf", "/proc/1/environ",
];
const SECRET_BASENAMES = ["id_rsa", "id_ed25519", "id_ecdsa", "shadow", "server.key", "privkey.pem", ".vault-token", "credentials", "environ", ".ssh/id_rsa"];
