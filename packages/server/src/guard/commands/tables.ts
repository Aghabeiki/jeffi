import type { Handler } from "./spec.ts";
import { DEFAULT_DYN, F, HINT, hasExact, hasFlag, operands, optValue } from "./spec.ts";

export const cloudCli: Handler = (c) => {
	const ops = c.lits.filter((v, i) => v === null || (!v.startsWith("-") && !(i > 0 && /^--(?:region|profile|output|project|zone|format|query|subscription|resource-group|endpoint-url|filter|limit|account|configuration|cluster|location|-g|-o)$/.test(c.lits[i - 1] ?? ""))));
	if (ops.some((v) => v === null)) return F("dynamic", "bash.dynamic-args", `\`${c.name}\` arguments are expanded at run time.`, DEFAULT_DYN);
	const words = ops as string[];
	if (!words.length || words.every((w) => /^(?:help|version|--version)$/.test(w))) return F("read", `cmd.${c.name}.help`, `\`${c.name}\` only prints help or version.`);
	const label = `${c.name} ${words.slice(0, 3).join(" ")}`;
	if (words.some((w) => /^(?:delete|remove|rm|rb|terminate|destroy|purge|deregister|detach|revoke|disable|stop|reboot|reset|wipe|deprovision|scale-in|release|cancel|abort)(?:[-_].*)?$/.test(w) || /^.*-(?:delete|remove|terminate|destroy)$/.test(w))) return F("destructive", `cmd.${c.name}.delete`, `\`${label}\` deletes, stops or revokes cloud resources.`, HINT.destructive);
	if (c.name === "aws" && words[0] === "s3" && (words[1] === "sync" && hasExact(c.lits, "--delete") || words[1] === "mv")) return F("destructive", "cmd.aws.s3-delete", `\`${label}\` deletes objects.`, HINT.destructive);
	if (/(?:secret|password|credential|token|key|kms|ssm|keyvault|keychain)/.test(words.join(" ")) && words.some((w) => /^(?:get|describe|show|reveal|decrypt|access|get-secret-value|get-parameters?|get-parameter|print-access-token|print-identity-token|get-credentials|create-access-key|list-keys|get-session-token|export)$/.test(w))) return F("unknown", `cmd.${c.name}.secret-read`, `\`${label}\` reveals secret values or credentials.`, "Use the secret where it is needed without printing it; ask the owner.");
	if (words.every((w, i) => i === 0 || /^(?:describe|list|get|show|ls|wait|help|version|whoami|account|info|query|status|search|logs|tail|monitor|metrics|config|configure)$|^(?:describe|list|get|show|search|lookup|batch-get|head|query|scan|validate|estimate|simulate|test|check|filter|tail|preview)[-_]/.test(w) || i < words.length - 1)) {
		const verb = words[words.length - 1]!;
		if (/^(?:describe|list|get|show|ls|wait|help|version|whoami|info|query|status|search|logs|tail|monitor|metrics)$|^(?:describe|list|get|show|search|lookup|batch-get|head|query|scan|validate|estimate|simulate|check|filter|tail|preview)[-_]/.test(verb)) return F("read", `cmd.${c.name}.read`, `\`${label}\` only reads.`);
	}
	if (words.slice(1).some((w) => /^(?:describe|list|get|show|ls|wait|logs|tail|search|whoami|info)(?:[-_].*)?$/.test(w)) && !words.slice(1).some((w) => /^(?:create|update|put|set|modify|start|run|attach|add|apply|deploy|import|copy|cp|mv|tag|untag|invoke|send|publish|associate|enable|restore|resize|upload|ssh|scp|exec|connect)/.test(w))) return F("read", `cmd.${c.name}.read`, `\`${label}\` only reads.`);
	return F("write", `cmd.${c.name}.write`, `\`${label}\` changes cloud resources.`, HINT.write);
};


export const READ_ONLY = [
	"ls", "cat", "tac", "head", "tail", "less", "more", "most", "wc", "pwd", "which", "whereis", "type", "echo", "printf", "true", "false", ":",
	"grep", "egrep", "fgrep", "zgrep", "rg", "ag", "ack", "stat", "file", "du", "df", "free", "uptime", "uname", "whoami", "id", "groups",
	"w", "who", "last", "lastb", "lastlog", "users", "logname", "tty", "printenv", "ps", "pgrep", "pidof", "top", "htop", "atop", "btop",
	"vmstat", "iostat", "mpstat", "sar", "pidstat", "dstat", "nproc", "lscpu", "lsmem", "lsblk", "blkid", "lspci", "lsusb", "lsmod",
	"modinfo", "lshw", "dmidecode", "sensors", "lsof", "ss", "netstat", "ping", "ping6", "traceroute", "traceroute6", "tracepath", "mtr",
	"dig", "nslookup", "host", "whois", "arp", "realpath", "readlink", "basename", "dirname", "namei", "tree", "locate", "plocate", "mlocate",
	"diff", "cmp", "comm", "sdiff", "cut", "paste", "join", "column", "tr", "rev", "fold", "fmt", "nl", "expand", "unexpand", "strings",
	"od", "hexdump", "xxd", "base64", "base32", "md5sum", "sha1sum", "sha224sum", "sha256sum", "sha384sum", "sha512sum", "b2sum", "cksum",
	"sum", "jq", "yq", "xmllint", "zcat", "bzcat", "xzcat", "zstdcat", "zless", "zmore", "lz4cat", "seq", "sleep", "test", "[", "expr",
	"numfmt", "getconf", "arch", "lsb_release", "findmnt", "lsns", "lsipc", "lslocks", "lslogins", "pstree", "iotop", "iftop", "nethogs",
	"nload", "bmon", "slabtop", "free", "tload", "getfacl", "lsattr", "ausearch", "aureport", "aa-status", "getenforce", "sestatus",
	"systemd-analyze", "systemd-cgls", "systemd-cgtop", "systemd-detect-virt", "systemd-delta", "virt-what", "ldd", "nm", "objdump",
	"readelf", "size", "fuser", "pwdx", "ulimit", "umask", "cd", "pushd", "popd", "dirs", "alias", "unalias", "hash", "set", "shopt",
	"unset", "read", "wait", "jobs", "shift", "exit", "return", "let", "getopts", "history", "clear", "reset", "tput", "stty", "cal",
	"factor", "yes", "look", "iconv", "envsubst", "ssh-keyscan", "ethtool", "tc", "bridge", "arping", "ifstat",
	"iwconfig", "mii-tool", "pg_isready", "chronyc", "ntpq", "timedatectl", "hostnamectl", "localectl", "loginctl", "resolvectl",
	"busctl", "networkctl", "coredumpctl", "machinectl", "lvs", "vgs", "pvs", "lvdisplay", "vgdisplay", "pvdisplay", "lvscan", "vgscan",
	"pvscan", "smartctl", "nvme", "hdparm", "swapon", "efibootmgr", "mokutil", "dmesg", "tcpdump", "tshark", "ngrep", "nmcli", "iw",
	"rpcinfo", "showmount", "exportfs", "nfsstat", "ipcs", "zdump", "certbot", "nginx", "apachectl", "apache2ctl",
	"httpd", "haproxy", "caddy", "sshd", "named-checkconf", "named-checkzone", "visudo", "logrotate", "pg_dump", "pg_dumpall",
	"mysqldump", "mongodump", "etcdctl", "consul", "nomad", "zfs", "zpool", "cryptsetup", "lvm", "fsck", "e2fsck", "tune2fs", "dumpe2fs",
	"xfs_info", "xfs_repair", "btrfs", "modprobe", "ifconfig", "route", "nc", "ncat", "netcat", "atq", "conntrack", "apt-mark", "dpkg-query", "debsums",
	"checkrestart", "glances", "ctop", "flatpak",
];

/** Commands from READ_ONLY whose read-ness depends on arguments are refined here. */
export const REFINE: Record<string, Handler> = {
	dmesg: (c) => (hasFlag(c.lits, "-c", "-C", "--clear", "--read-clear", "-n", "--console-level", "-D", "--console-off", "-E", "--console-on") ? F("write", "cmd.dmesg.clear", "This dmesg option clears the buffer or changes console logging.") : F("read", "cmd.dmesg", "`dmesg` only reads the kernel log.")),
	tcpdump: (c) => (hasFlag(c.lits, "-w", "-z", "-Z") ? F("write", "cmd.tcpdump.write", "`tcpdump -w` writes a capture file.") : F("read", "cmd.tcpdump", "`tcpdump` only watches traffic.")),
	tshark: (c) => (hasFlag(c.lits, "-w") ? F("write", "cmd.tshark.write", "`tshark -w` writes a capture file.") : F("read", "cmd.tshark", "`tshark` only watches traffic.")),
	ethtool: (c) => (c.lits.some((v) => v !== null && /^(?:-[sKACGLEeWfrpmNUu]|--(?:change|offload|pause|coalesce|set-ring|set-channels|set-eee|change-eeprom|set-priv-flags|flash|reset|set-fec|set-phy-tunable|identify|set-rxfh|config-nfc))$/.test(v)) ? F("write", "cmd.ethtool.set", "This ethtool option changes NIC settings.") : F("read", "cmd.ethtool", "`ethtool` without set options only reads NIC settings.")),
	tc: (c) => (c.lits.some((v) => v !== null && /^(?:add|del|delete|change|replace|link|flush)$/.test(v)) ? F("write", "cmd.tc.change", "`tc` changes traffic control.") : F("read", "cmd.tc", "`tc show` only reads.")),
	bridge: (c) => (c.lits.some((v) => v !== null && /^(?:add|del|delete|change|replace|set|flush|append)$/.test(v)) ? F("write", "cmd.bridge.change", "`bridge` changes bridge config.") : F("read", "cmd.bridge", "`bridge show` only reads.")),
	nmcli: (c) => {
		const ops = c.lits.filter((v) => v === null || !v.startsWith("-"));
		if (ops.includes("off") && /^n/.test(ops[0] ?? "")) return F("destructive", "cmd.nmcli.networking-off", "`nmcli networking off` cuts the host off.", "Ask the owner.");
		if (ops.length <= 1 || ops.some((v) => v !== null && /^(?:show|status|list|monitor|connectivity|permissions|logging|general|g)$/.test(v)) && !ops.some((v) => v !== null && /^(?:up|down|modify|mod|delete|del|add|edit|connect|disconnect|set|reapply|reload|load|import|export|on|off|rescan|wifi)$/.test(v))) return F("read", "cmd.nmcli.show", "This nmcli call only shows state.");
		if (ops.some((v) => v === "down" || v === "disconnect" || v === "delete" || v === "del")) return F("destructive", "cmd.nmcli.down", "Taking a connection down can cut the host off.", "Ask the owner.");
		return F("write", "cmd.nmcli", "This nmcli call changes network configuration.");
	},
	iw: (c) => (c.lits.some((v) => v !== null && /^(?:set|connect|disconnect|del|add|scan)$/.test(v)) ? F("write", "cmd.iw", "This iw call changes wireless settings.") : F("read", "cmd.iw.show", "`iw` only shows wireless state.")),
	timedatectl: (c) => (c.lits.some((v) => v !== null && /^set-/.test(v)) ? F("write", "cmd.timedatectl.set", "`timedatectl set-*` changes time settings.") : F("read", "cmd.timedatectl", "`timedatectl` only shows time settings.")),
	hostnamectl: (c) => (c.lits.some((v) => v !== null && /^(?:set-|hostname$|icon-name$|chassis$|deployment$|location$)/.test(v)) && operands(c.lits).length > 1 ? F("write", "cmd.hostnamectl.set", "`hostnamectl set-*` renames the host.") : F("read", "cmd.hostnamectl", "`hostnamectl` only shows host info.")),
	localectl: (c) => (c.lits.some((v) => v !== null && /^set-/.test(v)) ? F("write", "cmd.localectl.set", "`localectl set-*` changes the locale.") : F("read", "cmd.localectl", "`localectl` only shows locale settings.")),
	loginctl: (c) => {
		const v = operands(c.lits)[0];
		if (v && /^(?:reboot|poweroff|halt|suspend|hibernate|hybrid-sleep|suspend-then-hibernate)$/.test(v)) return F("destructive", "cmd.loginctl.power", `\`loginctl ${v}\` takes the host down.`, "Ask the owner.");
		return !v || /^(?:list-|show-|session-status|user-status|seat-status)/.test(v) ? F("read", "cmd.loginctl", "`loginctl` only lists sessions.") : F("write", "cmd.loginctl.change", `\`loginctl ${v}\` changes sessions.`);
	},
	resolvectl: (c) => (c.lits.some((v) => v !== null && /^(?:flush-caches|reset-statistics|reset-server-features|dns|domain|default-route|llmnr|mdns|dnssec|dnsovertls|nta|revert|log-level)$/.test(v)) && (operands(c.lits).length > 1 || /^(?:flush|reset)/.test(operands(c.lits)[0] ?? "")) ? F("write", "cmd.resolvectl.set", "This resolvectl call changes resolver state.") : F("read", "cmd.resolvectl", "`resolvectl` only queries.")),
	busctl: (c) => (c.lits.some((v) => v === "call" || v === "set-property" || v === "emit") ? F("write", "cmd.busctl.call", "`busctl call` invokes D-Bus methods that can change anything.", HINT.unknown) : F("read", "cmd.busctl", "`busctl` only lists and introspects.")),
	networkctl: (c) => (c.lits.some((v) => v !== null && /^(?:up|down|renew|forcerenew|reconfigure|reload|delete|edit)$/.test(v)) ? F(c.lits.includes("down") || c.lits.includes("delete") ? "destructive" : "write", "cmd.networkctl.change", "This networkctl call changes links.", HINT.destructive) : F("read", "cmd.networkctl", "`networkctl` only shows links.")),
	coredumpctl: (c) => (c.lits.some((v) => v === "debug" || v === "gdb") ? F("unknown", "cmd.coredumpctl.debug", "`coredumpctl debug` starts a debugger.", HINT.unknown) : F("read", "cmd.coredumpctl", "`coredumpctl` only lists dumps.")),
	machinectl: (c) => (operands(c.lits).every((v) => v !== null && /^(?:list|list-images|status|show|show-image)$/.test(v)) ? F("read", "cmd.machinectl", "`machinectl list/status` only reads.") : F("write", "cmd.machinectl.change", "This machinectl call changes containers or VMs.")),
	chronyc: (c) => (c.lits.every((v) => v === null || /^(?:tracking|sources|sourcestats|activity|ntpdata|clients|serverstats|rtcdata|smoothing|manual|-[nNhcmv46]|list|waitsync)$/.test(v) || v.startsWith("-")) ? F("read", "cmd.chronyc", "This chronyc call only reports.") : F("write", "cmd.chronyc.change", "This chronyc call changes time sync.")),
	smartctl: (c) => (hasFlag(c.lits, "-t", "--test", "-s", "--smart", "-o", "--offlineauto", "-S", "--saveauto", "-X", "--abort") ? F("write", "cmd.smartctl.test", "This smartctl option starts a test or changes drive settings.") : F("read", "cmd.smartctl", "`smartctl -a/-i/-H` only reads drive health.")),
	nvme: (c) => (c.lits.some((v) => v !== null && /^(?:format|sanitize|delete-ns|create-ns|attach-ns|detach-ns|fw-download|fw-commit|set-feature|write|write-zeroes|dsm|reset|subsystem-reset)$/.test(v)) ? F("destructive", "cmd.nvme.format", "This nvme command can erase or reconfigure the drive.", "Ask the owner.") : F("read", "cmd.nvme", "This nvme command only lists or reads health.")),
	hdparm: (c) => (c.lits.every((v) => v === null || !v.startsWith("-") || /^-(?:I|i|g|C|t|T|tT|Tt|v|-help|h|V)$/.test(v)) ? F("read", "cmd.hdparm", "This hdparm call only reads.") : F("destructive", "cmd.hdparm.set", "This hdparm option changes drive settings and can destroy data.", "Ask the owner.")),
	swapon: (c) => (c.lits.length === 0 || hasFlag(c.lits, "--show", "-s", "--summary") ? F("read", "cmd.swapon.show", "`swapon --show` only lists swap.") : F("write", "cmd.swapon", "`swapon` enables swap.")),
	efibootmgr: (c) => (c.lits.length === 0 || c.lits.every((v) => v === "-v" || v === "--verbose") ? F("read", "cmd.efibootmgr", "`efibootmgr` without options only lists boot entries.") : F("destructive", "cmd.efibootmgr.change", "`efibootmgr` changes boot entries.", "Ask the owner.")),
	mokutil: (c) => (c.lits.every((v) => v !== null && /^--(?:sb-state|list-enrolled|list-new|list-delete|test-key|help|version)$/.test(v)) ? F("read", "cmd.mokutil", "This mokutil call only lists.") : F("destructive", "cmd.mokutil.change", "This mokutil call changes Secure Boot keys.", "Ask the owner.")),
	rpcinfo: () => F("read", "cmd.rpcinfo", "`rpcinfo` only queries."),
	exportfs: (c) => (c.lits.every((v) => v === "-v" || v === "-s") ? F("read", "cmd.exportfs", "`exportfs -v/-s` only lists exports.") : F("write", "cmd.exportfs.change", "`exportfs` changes NFS exports.")),
	certbot: (c) => {
		const v = operands(c.lits)[0];
		if (v === "certificates" || v === "plugins" || hasExact(c.lits, "--dry-run", "--version", "-h", "--help")) return F("read", "cmd.certbot.read", "This certbot call only lists or does a dry run.");
		if (v === "revoke" || v === "delete") return F("destructive", `cmd.certbot.${v}`, `\`certbot ${v}\` revokes or deletes a certificate.`, HINT.destructive);
		return F("write", `cmd.certbot.${v ?? "run"}`, `\`certbot ${v ?? ""}\` obtains or installs certificates.`);
	},
	nginx: (c) => (hasFlag(c.lits, "-t", "-T", "-v", "-V", "-h") && !hasExact(c.lits, "-s") ? F("read", "cmd.nginx.test", "`nginx -t/-T/-v` only checks config or prints version.") : F("write", "cmd.nginx", "`nginx` starts or signals the server.")),
	apachectl: (c) => (c.lits.every((v) => v !== null && /^(?:configtest|-t|-S|-M|-v|-V|-l|-L|status|fullstatus|-D|DUMP_\w+|-h)$/.test(v)) && c.lits.length ? F("read", `cmd.${c.name}.test`, `\`${c.name} configtest\` only checks config.`) : F("write", `cmd.${c.name}`, `\`${c.name}\` starts, stops or reloads Apache.`)),
	haproxy: (c) => (hasFlag(c.lits, "-c", "-v", "-vv") ? F("read", "cmd.haproxy.check", "`haproxy -c` only checks config.") : F("write", "cmd.haproxy", "`haproxy` starts the proxy.")),
	caddy: (c) => (/^(?:validate|version|list-modules|build-info|environ|adapt|fmt|help|hash-password)$/.test(c.lits[0] ?? "") && !hasExact(c.lits, "--overwrite", "-w") ? F("read", "cmd.caddy.read", "This caddy command only checks or prints.") : F("write", "cmd.caddy", "This caddy command starts, stops or reloads the server.")),
	sshd: (c) => (hasFlag(c.lits, "-t", "-T", "-V") ? F("read", "cmd.sshd.test", "`sshd -t/-T` only checks the config.") : F("write", "cmd.sshd", "`sshd` starts an SSH server.")),
	visudo: (c) => (hasFlag(c.lits, "-c", "--check") ? F("read", "cmd.visudo.check", "`visudo -c` only checks syntax.") : F("unknown", "cmd.visudo.edit", "`visudo` opens an editor on sudo rules.", "Write the rule to a file, check it with `visudo -cf <file>`, and ask the owner.")),
	logrotate: (c) => (hasFlag(c.lits, "-d", "--debug") ? F("read", "cmd.logrotate.debug", "`logrotate -d` is a dry run.") : F("write", "cmd.logrotate", "`logrotate` rotates (and may delete) logs.")),
	pg_dump: (c) => (optValue(c.lits, "-f", "--file") ? F("write", "cmd.pg_dump.file", "`pg_dump -f` writes a dump file.") : F("read", "cmd.pg_dump", "`pg_dump` reads the database to stdout.")),
	pg_dumpall: (c) => (optValue(c.lits, "-f", "--file") ? F("write", "cmd.pg_dumpall.file", "`pg_dumpall -f` writes a dump file.") : F("read", "cmd.pg_dumpall", "`pg_dumpall` reads databases to stdout.")),
	mysqldump: (c) => (optValue(c.lits, "-r", "--result-file", "--tab", "-T") ? F("write", "cmd.mysqldump.file", "mysqldump writes dump files.") : F("read", "cmd.mysqldump", "`mysqldump` reads the database to stdout.")),
	mongodump: () => F("write", "cmd.mongodump", "`mongodump` writes dump files."),
	etcdctl: (c) => (operands(c.lits).some((v) => v !== null && /^(?:del|delete|defrag|compact|compaction|snapshot\s*restore|member|move-leader|alarm|auth|role|user|lease)$/.test(v)) ? F(operands(c.lits).some((v) => v === "del" || v === "delete" || v === "compact" || v === "compaction") ? "destructive" : "write", "cmd.etcdctl.change", "This etcdctl call changes the cluster store.", HINT.destructive) : operands(c.lits).some((v) => v === "put" || v === "txn" || v === "snapshot") ? F("write", "cmd.etcdctl.put", "This etcdctl call writes.") : F("read", "cmd.etcdctl", "This etcdctl call only reads.")),
	consul: (c) => (/^(?:members|info|version|catalog|monitor|operator|validate|rtt|debug|watch)$/.test(operands(c.lits)[0] ?? "") ? F("read", "cmd.consul.read", "This consul command only reads.") : F("write", "cmd.consul", "This consul command changes the cluster.")),
	nomad: (c) => (/^(?:status|version|node|alloc|job|eval|deployment|namespace|server|operator)$/.test(operands(c.lits)[0] ?? "") && operands(c.lits).some((v) => v === "status" || v === "inspect" || v === "logs" || v === "list" || v === "members" || v === "history") ? F("read", "cmd.nomad.read", "This nomad command only reads.") : operands(c.lits).some((v) => v === "stop" || v === "purge" || v === "drain" || v === "gc") ? F("destructive", "cmd.nomad.stop", "This nomad command stops or purges workloads.", HINT.destructive) : F("write", "cmd.nomad", "This nomad command changes the cluster.")),
	zfs: (c) => {
		const v = operands(c.lits)[0];
		if (!v || /^(?:list|get|holds|userspace|groupspace|projectspace|diff|version|help)$/.test(v)) return F("read", "cmd.zfs.list", "This zfs command only lists.");
		if (/^(?:destroy|rollback|redact)$/.test(v)) return F("destructive", `cmd.zfs.${v}`, `\`zfs ${v}\` deletes datasets, snapshots or newer data.`, HINT.destructive);
		return F("write", `cmd.zfs.${v}`, `\`zfs ${v}\` changes datasets.`);
	},
	zpool: (c) => {
		const v = operands(c.lits)[0];
		if (!v || /^(?:list|status|get|iostat|history|events|version|help|import)$/.test(v) && (v !== "import" || operands(c.lits).length === 1)) return F("read", "cmd.zpool.list", "This zpool command only lists.");
		if (/^(?:destroy|labelclear|detach|remove|offline|split|reguid|export)$/.test(v)) return F("destructive", `cmd.zpool.${v}`, `\`zpool ${v}\` removes pools or devices.`, HINT.destructive);
		return F("write", `cmd.zpool.${v}`, `\`zpool ${v}\` changes pools.`);
	},
	cryptsetup: (c) => {
		const v = operands(c.lits)[0];
		if (v && /^(?:status|luksDump|isLuks|luksUUID|tcryptDump|bitlkDump|benchmark|--version|--help)$/.test(v)) return F("read", "cmd.cryptsetup.status", "This cryptsetup command only reads.");
		if (v && /^(?:luksFormat|erase|luksErase|luksKillSlot|luksRemoveKey|reencrypt|repair|convert|tcryptFormat)$/.test(v)) return F("destructive", `cmd.cryptsetup.${v}`, `\`cryptsetup ${v}\` can make data unrecoverable.`, "Ask the owner.");
		return F("write", `cmd.cryptsetup.${v ?? "unknown"}`, `\`cryptsetup ${v ?? ""}\` changes encrypted devices.`);
	},
	lvm: (c) => (/^(?:lvs|vgs|pvs|lvdisplay|vgdisplay|pvdisplay|lvscan|vgscan|pvscan|version|help|fullreport|config|dumpconfig|devtypes|formats|segtypes|systemid|tags)$/.test(operands(c.lits)[0] ?? "") ? F("read", "cmd.lvm.report", "This lvm command only reports.") : F("unknown", "cmd.lvm", "This lvm command is not one the guard knows; use the lv*/vg*/pv* tools.", HINT.unknown)),
	fsck: (c) => (hasFlag(c.lits, "-n", "-N") ? F("read", `cmd.${c.name}.check`, `\`${c.name} -n\` only checks.`) : F("destructive", `cmd.${c.name}`, `\`${c.name}\` repairs a filesystem and can lose data.`, "Run it with -n first and ask the owner.")),
	e2fsck: (c) => (hasFlag(c.lits, "-n") ? F("read", "cmd.e2fsck.check", "`e2fsck -n` only checks.") : F("destructive", "cmd.e2fsck", "`e2fsck` repairs a filesystem and can lose data.", "Run it with -n first and ask the owner.")),
	xfs_repair: (c) => (hasFlag(c.lits, "-n") ? F("read", "cmd.xfs_repair.check", "`xfs_repair -n` only checks.") : F("destructive", "cmd.xfs_repair", "`xfs_repair` repairs a filesystem and can lose data.", "Run it with -n first and ask the owner.")),
	tune2fs: (c) => (c.lits.every((v) => v === "-l" || v === null || !v.startsWith("-")) ? F("read", "cmd.tune2fs.list", "`tune2fs -l` only lists.") : F("write", "cmd.tune2fs", "`tune2fs` changes filesystem settings.")),
	btrfs: (c) => {
		const ops = operands(c.lits);
		if (ops.some((v) => v !== null && /^(?:delete|remove|rescue|zero-log|replace|balance|convert)$/.test(v))) return F("destructive", "cmd.btrfs.delete", "This btrfs command deletes or reshapes data.", HINT.destructive);
		if (ops.some((v) => v !== null && /^(?:show|list|df|usage|stats|status|get|du|find-new|version|help)$/.test(v))) return F("read", "cmd.btrfs.show", "This btrfs command only reports.");
		return F("write", "cmd.btrfs", "This btrfs command changes the filesystem.");
	},
	modprobe: (c) => (hasFlag(c.lits, "-n", "--dry-run", "-D", "--show-depends", "-c", "--showconfig", "-V", "--version") ? F("read", "cmd.modprobe.dry-run", "This modprobe call only shows.") : hasFlag(c.lits, "-r", "--remove") ? F("destructive", "cmd.modprobe.remove", "`modprobe -r` unloads a kernel module (a NIC or storage driver takes the host down).", HINT.destructive) : F("write", "cmd.modprobe", "`modprobe` loads a kernel module.")),
	ifconfig: (c) => (c.lits.includes("down") ? F("destructive", "cmd.ifconfig.down", "`ifconfig <iface> down` can cut the host off.", "Ask the owner.") : operands(c.lits).length <= 1 && c.lits.every((v) => v === null || !v.startsWith("-") || /^-[asv]$/.test(v)) ? F("read", "cmd.ifconfig", "`ifconfig [iface]` only shows interfaces.") : F("write", "cmd.ifconfig.set", "`ifconfig` changes an interface.")),
	route: (c) => (operands(c.lits).some((v) => v === "add" || v === "del" || v === "delete" || v === "flush" || v === "change") ? F(operands(c.lits).includes("flush") ? "destructive" : "write", "cmd.route.change", "`route add/del` changes routing.", HINT.destructive) : F("read", "cmd.route", "`route -n` only shows routes.")),
	nc: (c) => (hasFlag(c.lits, "-z") && !hasFlag(c.lits, "-l", "-e", "-c") ? F("read", `cmd.${c.name}.scan`, `\`${c.name} -z\` only checks that a port is open.`) : hasFlag(c.lits, "-l", "--listen") ? F("write", `cmd.${c.name}.listen`, `\`${c.name} -l\` opens a listener.`) : hasFlag(c.lits, "-e", "-c", "--exec", "--sh-exec", "--lua-exec") ? F("dynamic", `cmd.${c.name}.exec`, `\`${c.name} -e\` runs a program for each connection.`, "Do not expose shells over the network.") : F("unknown", `cmd.${c.name}`, `\`${c.name}\` sends data the guard cannot see.`, "Use a command with an exact effect.")),
	atq: () => F("read", "cmd.atq", "`atq` only lists jobs."),
	"apt-mark": (c) => (/^(?:showhold|showmanual|showauto|showinstall|showremove|showpurge)$/.test(operands(c.lits)[0] ?? "") ? F("read", "cmd.apt-mark.show", "`apt-mark show*` only lists.") : F("write", "cmd.apt-mark", "`apt-mark` changes package marks.")),
	flatpak: (c) => (/^(?:list|info|search|remotes|history|ps|documents|permissions)$/.test(operands(c.lits)[0] ?? "") ? F("read", "cmd.flatpak.list", "This flatpak command only lists.") : operands(c.lits)[0] === "uninstall" ? F("destructive", "cmd.flatpak.uninstall", "`flatpak uninstall` removes apps.", HINT.destructive) : F("write", "cmd.flatpak", "This flatpak command changes apps.")),
	xxd: (c) => (hasFlag(c.lits, "-r", "--revert") && operands(c.lits).length >= 2 ? F("write", "cmd.xxd.revert", "`xxd -r IN OUT` writes OUT.") : F("read", "cmd.xxd", "`xxd` only prints a hex dump.")),
	yq: (c) => (hasFlag(c.lits, "-i", "--inplace") ? F("write", "cmd.yq.inplace", "`yq -i` edits files in place.") : F("read", "cmd.yq", "`yq` only prints.")),
	iconv: (c) => (optValue(c.lits, "-o", "--output") ? F("write", "cmd.iconv.output", "`iconv -o` writes a file.") : F("read", "cmd.iconv", "`iconv` only prints.")),
	xmllint: (c) => (optValue(c.lits, "--output", "-o") ? F("write", "cmd.xmllint.output", "`xmllint --output` writes a file.") : F("read", "cmd.xmllint", "`xmllint` only prints or validates.")),
	fuser: (c) => (hasFlag(c.lits, "-k", "--kill") ? F("write", "cmd.fuser.kill", "`fuser -k` kills processes.") : F("read", "cmd.fuser", "`fuser` only lists processes using files.")),
	stty: () => F("read", "cmd.stty", "`stty` only affects the session terminal."),
	top: () => F("read", "cmd.top", "`top` only shows processes."),
	rg: (c) => (hasExact(c.lits, "--pre", "--hostname-bin") ? F("dynamic", "cmd.rg.exec", "`rg --pre/--hostname-bin` runs another program.", "Drop the option.") : F("read", "cmd.rg", "`rg` only searches.")),
	ldd: () => F("unknown", "cmd.ldd", "`ldd` may execute the binary it inspects.", "Use `readelf -d` or `objdump -p` instead."),
	conntrack: (c) => (hasFlag(c.lits, "-L", "--dump", "-G", "--get", "-S", "--stats", "-C", "--count", "-E", "--event") && !hasFlag(c.lits, "-D", "--delete", "-F", "--flush", "-U", "--update", "-I", "--create") ? F("read", "cmd.conntrack.list", "This conntrack call only lists.") : F("write", "cmd.conntrack", "This conntrack call changes connection tracking.")),
};

export const WRITE_ONLY: Record<string, string> = {
	mkdir: "creates directories", touch: "creates files or updates timestamps", mktemp: "creates a temporary file", mkfifo: "creates a FIFO",
	mknod: "creates a device node", cp: "copies files", mv: "moves or renames files", install: "installs files", ln: "creates links",
	rmdir: "removes empty directories", patch: "patches files", split: "writes split files", csplit: "writes split files", zip: "writes a zip archive",
	scp: "copies files between hosts", sftp: "transfers files", useradd: "creates a user", adduser: "creates a user", usermod: "changes a user",
	groupadd: "creates a group", groupmod: "changes a group", gpasswd: "changes group membership", chpasswd: "changes passwords",
	chsh: "changes a login shell", chfn: "changes user info", newusers: "creates users", pkill: "kills processes by name",
	killall: "kills processes by name", renice: "changes process priority", at: "schedules a job", batch: "schedules a job",
	atrm: "removes a scheduled job", logger: "writes to the system log", umount: "detaches a filesystem", swapoff: "disables swap",
	ifup: "brings an interface up", ifreload: "reloads interfaces", lvcreate: "creates a logical volume", lvextend: "extends a logical volume", vgextend: "extends a volume group",
	pvcreate: "initialises a physical volume", vgcreate: "creates a volume group", lvrename: "renames a logical volume", vgchange: "changes a volume group",
	lvchange: "changes a logical volume", xfs_growfs: "grows a filesystem", insmod: "loads a kernel module", rmmod: "unloads a kernel module",
	hwclock: "reads or sets the hardware clock", ntpdate: "sets the clock", "update-alternatives": "changes default commands",
	"update-grub": "regenerates the boot menu", "grub-mkconfig": "regenerates the boot menu", "update-initramfs": "rebuilds the initramfs",
	dracut: "rebuilds the initramfs", "systemd-tmpfiles": "creates or cleans files", ldconfig: "rebuilds the linker cache",
	"update-ca-certificates": "rebuilds the CA store", "update-ca-trust": "rebuilds the CA store", updatedb: "rebuilds the locate database",
	"a2enmod": "enables an Apache module", "a2dismod": "disables an Apache module", "a2ensite": "enables a site", "a2dissite": "disables a site",
	"dpkg-reconfigure": "reconfigures a package", "ssh-copy-id": "installs an SSH key on another host", "ssh-add": "loads keys into the agent",
	"pg_ctl": "controls a PostgreSQL server", "pg_ctlcluster": "controls a PostgreSQL cluster", createdb: "creates a database", createuser: "creates a database role",
	"pg_restore": "restores a database dump", mongorestore: "restores a database dump", "docker-credential-helper": "stores credentials",
	chattr: "changes file attributes", setfacl: "changes ACLs", "systemd-sysusers": "creates system users",
	pipx: "manages Python apps", brew: "manages packages", ipset: "changes IP sets",
	wall: "messages all users",
};
export const DESTRUCTIVE_ONLY: Record<string, string> = {
	shred: "overwrites files to destroy them", wipefs: "erases filesystem signatures", blkdiscard: "discards every block on a device",
	sfdisk: "rewrites partition tables", sgdisk: "rewrites partition tables", mkswap: "formats a swap area", lvremove: "deletes a logical volume",
	vgremove: "deletes a volume group", ifdown: "takes a network interface down (can cut the host off)", pvremove: "wipes a physical volume", lvreduce: "shrinks a logical volume (data loss)",
	vgreduce: "removes a disk from a volume group", lvresize: "resizes a logical volume (shrinking loses data)", resize2fs: "resizes a filesystem (shrinking loses data)",
	userdel: "deletes a user", deluser: "deletes a user", groupdel: "deletes a group", delgroup: "deletes a group", dropdb: "drops a database",
	dropuser: "drops a database role", killall5: "kills every process", "iptables-restore": "replaces the firewall ruleset",
	"ip6tables-restore": "replaces the firewall ruleset", "kexec": "boots another kernel", "pg_resetwal": "resets the PostgreSQL WAL (data loss)",
	truncate: "truncates files, destroying their contents", unlink: "deletes a file", srm: "securely deletes files", "debootstrap": "installs a system tree",
};

