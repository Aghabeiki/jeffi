import type { Globals, Handler, Spec } from "./spec.ts";
import { F, HINT, hasExact } from "./spec.ts";

const APT_GLOBALS: Globals = { valued: "-o --option -c --config-file -t --target-release -a --host-architecture", strict: false, read: "-qsy --simulate --quiet --dry-run" };
const APT_READS = "-aqvsynfi --installed --upgradable --all-versions --full --names-only --simulate --dry-run --just-print --no-act --recon --recurse --no-install-recommends --no-recommends --no-suggests --important --yes --quiet";
export const aptSpec = (n: string): Spec => ({
	globals: APT_GLOBALS,
	options: APT_READS,
	read: n === "apt-cache" ? "search show showsrc policy depends rdepends madison help showpkg stats dump dumpavail pkgnames unmet" : n === "aptitude" ? "search show why why-not versions changelog help" : "list search show showsrc policy depends rdepends changelog madison help",
	write: "update install upgrade reinstall download source build-dep satisfy clean autoclean check edit-sources markauto unmarkauto",
	destructive: "remove purge autoremove autopurge full-upgrade dist-upgrade",
	dryRun: { words: "-s --simulate --dry-run --just-print --no-act --recon", of: "install upgrade full-upgrade dist-upgrade remove purge autoremove autopurge reinstall satisfy build-dep" },
	bare: n === "apt-cache" ? "read" : "unknown",
});
export const dpkg: Handler = (c) => {
	if (hasExact(c.lits, "-r", "--remove", "-P", "--purge")) return F("destructive", "cmd.dpkg.remove", "`dpkg --remove/--purge` removes packages.", HINT.destructive);
	if (hasExact(c.lits, "-i", "--install", "--unpack", "--configure", "-a", "--set-selections", "--triggers-only", "--clear-selections", "--add-architecture", "--remove-architecture", "--force-all") || c.lits.some((v) => v?.startsWith("--force"))) return F("write", "cmd.dpkg.install", "This dpkg action changes installed packages.");
	if (c.lits.some((v) => v !== null && /^(?:-[lLsSpC]|--(?:list|listfiles|status|search|print-avail|get-selections|audit|verify|compare-versions|print-architecture|print-foreign-architectures|version|help|contents|info|field|show)|-[cIfW]|-V)/.test(v))) return F("read", "cmd.dpkg.query", "This dpkg query only reads the package database.");
	return F("unknown", "cmd.dpkg", "This dpkg invocation is not one the guard knows.", HINT.unknown);
};
const YUM_READS = "-qvylC --installed --available --updates --all --recent --extras --upgrades --obsoletes --assumeno --showduplicates --cacheonly --quiet --requires --provides --whatprovides= --whatrequires= --list";
export const yumSpec: Spec = {
	globals: { valued: "-c --config --installroot --releasever --setopt --enablerepo --disablerepo --repo --repoid -x --exclude -d --debuglevel -e --errorlevel --nogpgcheck", flags: "-y --assumeyes -q --quiet -v --verbose -C --cacheonly --refresh -b --best --nobest --allowerasing --skip-broken --assumeno -h --help --version", strict: false, read: "-qCy --quiet --cacheonly --assumeno" },
	options: YUM_READS,
	read: "list info search provides whatprovides repolist repoinfo repoquery check-update deplist updateinfo check help version",
	write: "install update upgrade upgrade-minimal downgrade reinstall makecache clean groupinstall localinstall localupdate config-manager mark versionlock",
	destructive: "remove erase autoremove distro-sync distribution-synchronization groupremove swap",
	dryRun: { words: "--assumeno", of: "install update upgrade upgrade-minimal downgrade reinstall remove erase autoremove distro-sync distribution-synchronization groupinstall groupremove swap" },
	subs: {
		alias: { options: YUM_READS, read: "list", write: "add delete", bare: "read" },
		history: { options: YUM_READS, read: "list info summary userinstalled", destructive: "undo rollback redo", bare: "read" },
		module: { options: YUM_READS, read: "list info provides", write: "enable disable reset install update switch-to", destructive: "remove" },
		group: { options: YUM_READS, read: "list info summary", write: "install upgrade mark", destructive: "remove" },
		repo: { options: YUM_READS, read: "list info" },
	},
};
export const rpm: Handler = (c) => {
	if (hasExact(c.lits, "-e", "--erase") || c.lits.some((v) => v !== null && /^-e[a-z]*$/.test(v))) return F("destructive", "cmd.rpm.erase", "`rpm -e` removes packages.", HINT.destructive);
	if (c.lits.some((v) => v !== null && /^(?:-[iUF][a-zA-Z]*|--(?:install|upgrade|freshen|import|rebuilddb|initdb|setperms|setugids|restore|reinstall))$/.test(v))) return F("write", "cmd.rpm.install", "This rpm action changes installed packages.");
	if (c.lits.some((v) => v !== null && /^(?:-q[a-zA-Z]*|-V[a-zA-Z]*|--(?:query|verify|checksig|version|help|showrc|querytags))$/.test(v))) return F("read", "cmd.rpm.query", "This rpm query only reads the package database.");
	return F("unknown", "cmd.rpm", "This rpm invocation is not one the guard knows.", HINT.unknown);
};
const PIP_READS = "-vqlof --verbose --quiet --outdated --uptodate --editable --local --user --format= --files --all --not-required --path=";
export const pipSpec: Spec = {
	globals: { valued: "--python --log --proxy --retries --timeout --exists-action --trusted-host --cert --client-cert --cache-dir", flags: "-v --verbose -q --quiet --isolated --require-virtualenv --no-cache-dir --disable-pip-version-check --no-color --no-input -h --help -V --version", strict: false, read: "-qv --quiet --verbose --disable-pip-version-check --no-color" },
	options: PIP_READS,
	read: "list show freeze check search help inspect debug hash",
	write: "install download wheel",
	destructive: "uninstall",
	subs: { index: { options: PIP_READS, read: "versions" }, config: { options: PIP_READS, read: "list get debug", write: "set unset edit" }, cache: { options: PIP_READS, read: "dir info list", write: "remove purge" } },
};
const NPM_READS = "-gla --global --all --depth= --json --long --parseable --prefix= --omit= --production";
export const npmSpec: Spec = {
	globals: { valued: "--prefix -C --cwd --registry --userconfig --cache -w --workspace --filter", flags: "-g --global -s --silent -q --quiet -d --verbose --loglevel -y --yes -h --help -v --version", strict: false, read: "-gs --global --silent" },
	options: NPM_READS,
	read: "ls list ll la view info show v outdated audit root prefix bin search why explain help fund ping whoami query sbom get",
	write: "install i add ci update up upgrade link ln pack rebuild dedupe cache login logout set version tag dist-tag",
	destructive: "uninstall remove rm un unlink prune publish unpublish deprecate owner access",
	unknown: "run run-script exec x test t start stop restart dlx create init",
	// `audit` alone or `audit signatures`; `audit fix` installs.
	escalate: (c, sub, rest) => (sub === "audit" && c.lits.slice(rest).some((v) => v !== null && !v.startsWith("-") && v !== "signatures") ? F("write", "cmd.npm.audit-fix", "`npm audit fix` changes installed packages.") : null),
	subs: { config: { options: NPM_READS, read: "get list ls", write: "set delete edit fix" }, c: { options: NPM_READS, read: "get list ls", write: "set delete edit fix" } },
};

