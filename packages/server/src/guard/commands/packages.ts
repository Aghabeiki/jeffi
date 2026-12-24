import type { Globals, Handler, Spec } from "./spec.ts";
import { F, HINT, hasExact } from "./spec.ts";

const APT_GLOBALS: Globals = { valued: "-o --option -c --config-file -t --target-release -a --host-architecture", strict: false };
export const aptSpec = (n: string): Spec => ({
	globals: APT_GLOBALS,
	read: "list search show showsrc policy depends rdepends changelog madison help moo showpkg stats dump dumpavail pkgnames",
	write: "update install upgrade reinstall download source build-dep satisfy clean autoclean check edit-sources markauto unmarkauto",
	destructive: "remove purge autoremove autopurge full-upgrade dist-upgrade",
	dryRun: "-s --simulate --dry-run --just-print --no-act --recon",
	bare: n === "apt-cache" ? "read" : "unknown",
	fallback: n === "apt-cache" ? "read" : "unknown",
});
export const dpkg: Handler = (c) => {
	if (hasExact(c.lits, "-r", "--remove", "-P", "--purge")) return F("destructive", "cmd.dpkg.remove", "`dpkg --remove/--purge` removes packages.", HINT.destructive);
	if (hasExact(c.lits, "-i", "--install", "--unpack", "--configure", "-a", "--set-selections", "--triggers-only", "--clear-selections", "--add-architecture", "--remove-architecture", "--force-all") || c.lits.some((v) => v?.startsWith("--force"))) return F("write", "cmd.dpkg.install", "This dpkg action changes installed packages.");
	if (c.lits.some((v) => v !== null && /^(?:-[lLsSpC]|--(?:list|listfiles|status|search|print-avail|get-selections|audit|verify|compare-versions|print-architecture|print-foreign-architectures|version|help|contents|info|field|show)|-[cIfW]|-V)/.test(v))) return F("read", "cmd.dpkg.query", "This dpkg query only reads the package database.");
	return F("unknown", "cmd.dpkg", "This dpkg invocation is not one the guard knows.", HINT.unknown);
};
export const yumSpec: Spec = {
	globals: { valued: "-c --config --installroot --releasever --setopt --enablerepo --disablerepo --repo --repoid -x --exclude -d --debuglevel -e --errorlevel --nogpgcheck", flags: "-y --assumeyes -q --quiet -v --verbose -C --cacheonly --refresh -b --best --nobest --allowerasing --skip-broken --assumeno -h --help --version", strict: false },
	read: "list info search provides whatprovides repolist repoinfo repoquery check-update deplist updateinfo check help version alias",
	write: "install update upgrade upgrade-minimal downgrade reinstall makecache clean groupinstall localinstall localupdate config-manager mark versionlock",
	destructive: "remove erase autoremove distro-sync distribution-synchronization groupremove swap",
	dryRun: "--assumeno",
	subs: {
		history: { read: "list info summary userinstalled", destructive: "undo rollback redo", bare: "read" },
		module: { read: "list info provides", write: "enable disable reset install update switch-to", destructive: "remove" },
		group: { read: "list info summary", write: "install upgrade mark", destructive: "remove" },
		repo: { read: "list info" },
	},
};
export const rpm: Handler = (c) => {
	if (hasExact(c.lits, "-e", "--erase") || c.lits.some((v) => v !== null && /^-e[a-z]*$/.test(v))) return F("destructive", "cmd.rpm.erase", "`rpm -e` removes packages.", HINT.destructive);
	if (c.lits.some((v) => v !== null && /^(?:-[iUF][a-zA-Z]*|--(?:install|upgrade|freshen|import|rebuilddb|initdb|setperms|setugids|restore|reinstall))$/.test(v))) return F("write", "cmd.rpm.install", "This rpm action changes installed packages.");
	if (c.lits.some((v) => v !== null && /^(?:-q[a-zA-Z]*|-V[a-zA-Z]*|--(?:query|verify|checksig|version|help|eval|showrc|querytags))$/.test(v))) return F("read", "cmd.rpm.query", "This rpm query only reads the package database.");
	return F("unknown", "cmd.rpm", "This rpm invocation is not one the guard knows.", HINT.unknown);
};
export const pipSpec: Spec = {
	globals: { valued: "--python --log --proxy --retries --timeout --exists-action --trusted-host --cert --client-cert --cache-dir", flags: "-v --verbose -q --quiet --isolated --require-virtualenv --no-cache-dir --disable-pip-version-check --no-color --no-input -h --help -V --version", strict: false },
	read: "list show freeze check search help inspect index debug hash",
	write: "install download wheel",
	destructive: "uninstall",
	dryRun: "--dry-run",
	subs: { config: { read: "list get debug edit", write: "set unset" }, cache: { read: "dir info list", write: "remove purge" } },
};
export const npmSpec: Spec = {
	globals: { valued: "--prefix -C --cwd --registry --userconfig --cache -w --workspace --filter", flags: "-g --global -s --silent -q --quiet -d --verbose --loglevel -y --yes -h --help -v --version", strict: false },
	read: "ls list ll la view info show v outdated audit root prefix bin doctor search find-dupes why explain help fund ping whoami query sbom get",
	write: "install i add ci update up upgrade link ln pack rebuild dedupe cache login logout set version tag dist-tag",
	destructive: "uninstall remove rm un unlink prune publish unpublish deprecate owner access",
	unknown: "run run-script exec x test t start stop restart dlx create init",
	dryRun: "--dry-run",
	escalate: (c, sub, rest) => (sub === "audit" && c.lits.slice(rest).includes("fix") ? F("write", "cmd.npm.audit-fix", "`npm audit fix` changes installed packages.") : null),
	subs: { config: { read: "get list ls", write: "set delete edit fix" }, c: { read: "get list ls", write: "set delete edit fix" } },
};

