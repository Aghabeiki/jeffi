import type { Finding } from "../paths.ts";
import type { CmdCtx, Handler } from "./spec.ts";
import { F, HINT, fed, hasExact, hasFlag, isListed, operandsOf, optValue, psShowsEnv } from "./spec.ts";

/**
 * The subcommands and verbs that only read, per program (`isListed` in spec.ts says how a path is written). The words
 * are the operands: options are checked against the tables below. What is not listed here is not a `read`.
 */
export const READ_VERBS: Record<string, readonly string[]> = {
	apachectl: ["configtest|status|fullstatus"],
	"apt-mark": ["showhold|showmanual|showauto|showinstall|showremove|showpurge *"],
	getent: ["passwd|group|hosts|services|protocols|networks|ahosts|ahostsv4|ahostsv6|netgroup|rpc|ethers|aliases|initgroups *"],
	// Exact words, options included: the only cloud commands that are a read.
	aws: ["sts get-caller-identity", "s3 ls"],
	bw: ["ls|list|status|version|help|find|search|whoami"],
	gopass: ["ls|list|status|version|help|find|search|whoami"],
	op: ["ls|list|status|version|help|find|search|whoami"],
	pass: ["ls|list|status|version|help|find|search|whoami"],
	brctl: ["show *", "showmacs|showstp ?"],
	bridge: ["link|fdb|vlan|mdb|vni", "link|fdb|vlan|mdb|vni show|list|lst *", "monitor *"],
	btrfs: ["version", "help *", "filesystem show|df|usage|du *", "subvolume list|show|get-default *", "device stats|usage *", "scrub|balance status *", "qgroup show *", "property get|list *"],
	busctl: ["", "list", "status|tree|introspect|get-property *"],
	caddy: ["validate|adapt|help *", "version|list-modules|build-info|environ|hash-password", "fmt ?"],
	certbot: ["certificates|plugins"],
	chronyc: ["tracking|sources|sourcestats|activity|ntpdata|clients|serverstats|rtcdata|smoothing|waitsync *", "manual list"],
	consul: ["members|info|version", "catalog datacenters|nodes|services", "operator raft list-peers", "validate|rtt *"],
	coredumpctl: ["", "list|info *"],
	cryptsetup: ["status|luksDump|isLuks|luksUUID|tcryptDump|bitlkDump ?", "benchmark"],
	etcdctl: ["endpoint health|status|hashkv", "member|alarm list", "version"],
	flatpak: ["list|info|search|remotes|history|ps|documents|permissions *"],
	"ansible-galaxy": ["list|info|search *", "role|collection list|info|search *"],
	"git branch": ["-a|-r|-v|-l|-vv|-av|-va|-ar|-rv|-avv|-rvv|-vr|--all|--remotes|--verbose|--list|--show-current|--no-color|--color|--contains|--merged|--no-merged|--sort=*|--format=*|--points-at"],
	"git config": ["get|list"],
	"git reflog": ["show|list|exists|HEAD"],
	"git remote": ["show|get-url"],
	"git stash": ["list|show"],
	"git submodule": ["status|summary"],
	"git tag": ["-l|--list|-n*|--contains|--points-at|--sort=*|--merged|--no-merged|--format=*|-v|--verify"],
	"git worktree": ["list"],
	git: ["status|log|diff|show|rev-parse|describe|blame|annotate|ls-files|ls-remote|ls-tree|shortlog|grep|cat-file|show-ref|for-each-ref|count-objects|fsck|verify-commit|verify-tag|whatchanged|rev-list|name-rev|cherry|merge-base|show-branch|check-ignore|check-attr|var|help|version|range-diff|diff-tree|diff-files|diff-index"],
	// The only keys `git -c` may set: none of them runs a program or reads another config.
	"git -c": ["core.quotepath|core.abbrev|color.ui|color.status|color.diff|color.branch|log.date|log.decorate|diff.context|diff.renames|diff.noprefix|diff.algorithm|safe.directory|advice.detachedHead"],
	ip: ["help", "monitor *", "?", "? show|list|lst|ls|sh|help *", "a|addr|address|r|ro|route|n|neigh|neighbour|neighbor|ru|rule s|l *", "l|link|netns l *", "xfrm policy", "xfrm policy show|list *", "r|ro|route|netns get *", "netns identify *"],
	kustomize: ["build *", "version"],
	mysqladmin: ["status|extended-status|ping|version|variables|processlist|proc"],
	nft: ["", "list|monitor|describe *"],
	service: ["? status|configtest|check|show"],
	systemctl: ["status|show|is-active|is-enabled|is-failed|is-system-running|list-units|list-unit-files|list-sockets|list-timers|list-jobs|list-dependencies|list-machines|list-automounts|list-paths|cat|help|get-default *", "log-level|log-target|service-watchdogs"],
	terraform: ["validate *", "version", "providers", "state list|show *", "workspace list|show"],
	ufw: ["", "status|show *", "version", "app list", "app info ?"],
	// Server commands that only read, without regard to case (databases.ts upper-cases them).
	"redis-cli": [
		"GET|MGET|KEYS|SCAN|SSCAN|HSCAN|ZSCAN|INFO|TTL|PTTL|TYPE|EXISTS|STRLEN|HGET|HMGET|HGETALL|HKEYS|HVALS|HLEN|HEXISTS|LRANGE|LLEN|LINDEX|SMEMBERS|SCARD|SISMEMBER|ZRANGE|ZRANGEBYSCORE|ZREVRANGE|ZCARD|ZSCORE|ZCOUNT|ZRANK|PING|ECHO|DBSIZE|TIME|LASTSAVE|ROLE|XRANGE|XREVRANGE|XLEN|XPENDING|DUMP|RANDOMKEY|LOLWUT|GETRANGE|BITCOUNT|PFCOUNT|GEOPOS|GEODIST|SRANDMEMBER|MONITOR *",
		"CLIENT LIST|INFO|GETNAME|ID *", "CONFIG GET ?", "ACL WHOAMI|USERS|CAT", "ACL LOG", "MODULE LIST", "FUNCTION LIST *", "SCRIPT EXISTS *", "SLOWLOG LEN", "SLOWLOG GET *", "LATENCY LATEST|DOCTOR", "LATENCY HISTORY ?",
		"MEMORY USAGE|STATS|DOCTOR *", "CLUSTER INFO|NODES|SLOTS|SHARDS|MYID|COUNTKEYSINSLOT|KEYSLOT *", "COMMAND", "COMMAND COUNT|INFO|DOCS|LIST *", "PUBSUB CHANNELS|NUMSUB|NUMPAT|SHARDCHANNELS *", "OBJECT ENCODING|FREQ|IDLETIME|REFCOUNT ?", "XINFO STREAM|GROUPS|CONSUMERS *",
	],
	hostnamectl: ["", "status|hostname|icon-name|chassis|deployment|location"],
	ifstatus: ["?"],
	iw: ["list|phy|dev|help", "reg get", "phy ? info", "dev ? info|link", "dev ? station|survey|scan dump", "dev ? station get ?", "dev ? get power_save"],
	iwinfo: ["", "? info|assoclist|freqlist|txpowerlist|countrylist|htmodelist"],
	localectl: ["", "status|list-locales|list-keymaps|list-x11-keymap-models|list-x11-keymap-layouts|list-x11-keymap-options", "list-x11-keymap-variants *"],
	loginctl: ["", "list-sessions|list-users|list-seats", "session-status|user-status|seat-status|show-session|show-user|show-seat *"],
	lvm: ["lvs|vgs|pvs|lvdisplay|vgdisplay|pvdisplay|lvscan|vgscan|pvscan|fullreport *", "version|help|config|dumpconfig|devtypes|formats|segtypes|systemid|tags"],
	machinectl: ["", "list|list-images|status|show|show-image *"],
	networkctl: ["", "list|status|lldp *"],
	nmcli: [
		"", "general|g", "general|g status|permissions|logging|hostname", "networking|n", "networking|n connectivity", "radio|r", "radio|r all|wifi|wwan", "monitor|m",
		"connection|con|c", "connection|con|c show *", "device|dev|d", "device|dev|d status", "device|dev|d show *", "device|dev|d wifi", "device|dev|d wifi list *",
	],
	openssl: ["x509|req|s_client|verify|version|crl|ciphers|asn1parse|dgst|speed|rand|list|errstr|s_time|ocsp|sess_id|help|crl2pkcs7|pkcs7|storeutl|nseq|prime|info"],
	nomad: ["version", "status *", "node|alloc status *", "alloc logs *", "job status|inspect|history *", "eval|deployment|namespace status|list *", "server members", "operator raft list-peers"],
	nvme: ["list|list-subsys|list-ns|id-ctrl|id-ns|smart-log|error-log|fw-log|get-feature|self-test-log|help *", "version"],
	opkg: ["list|list-installed|list-upgradable|list-changed-conffiles|info|status|search|find|depends|whatdepends|whatprovides|compare-versions *", "files ?", "print-architecture"],
	"fail2ban-client": ["status", "status ?"],
	fw4: ["print"],
	"ha-manager": ["status"],
	pvecm: ["status|nodes"],
	tailscale: ["status"],
	pct: ["list", "status|config|pending|df|listsnapshot ?"],
	pvesm: ["status", "list ?"],
	pveversion: [""],
	qm: ["list", "status|config|pending|listsnapshot ?"],
	resolvectl: ["", "status|query|service|openpgp|tlsa *", "statistics|show-cache|show-server-state|monitor|log-level", "dns|domain|default-route|llmnr|mdns|dnssec|dnsovertls|nta", "dns|domain|default-route|llmnr|mdns|dnssec|dnsovertls|nta ?"],
	"systemd-analyze": ["", "time|blame|unit-paths", "critical-chain|unit-files|calendar|timestamp|timespan|security|syscall-filter|filesystems|capability|exit-status|dot|verify *"],
	tc: ["qdisc|class|filter|actions|chain", "qdisc|class|filter|actions|chain show|list|ls|lst *"],
	timedatectl: ["", "status|show|list-timezones|timesync-status|show-timesync"],
	ubus: ["list *", "call system board|info", "call network.interface|network.interface.* status|dump", "call network.device status", "call network.device status ?", "call iwinfo info|devices|assoclist|freqlist|countrylist|txpowerlist", "call iwinfo info|assoclist|freqlist|countrylist|txpowerlist ?", "call dhcp ipv4leases|ipv6leases"],
	// The named configs hold no keys or passwords; `network` and `wireless` do, so they are not here.
	uci: ["show|changes dhcp|system|firewall|dropbear|fstab|uhttpd|luci|dhcp.*|system.*|firewall.*|dropbear.*|fstab.*|uhttpd.*|luci.*"],
	vault: ["status|version", "path-help ?", "secrets|auth|audit|policy|plugin|namespace list *", "policy read ?", "kv list *", "kv metadata get ?"],
	wg: ["", "show", "show ?", "show ? public-key|listen-port|fwmark|peers|endpoints|allowed-ips|latest-handshakes|transfer|persistent-keepalive"],
	zfs: ["", "list|get|holds|userspace|groupspace|projectspace|diff|help *", "version"],
	zpool: ["", "list|status|get|iostat|history|events|help *", "version", "import"],
};

/** SQL words that may stand before `(` in a read: keywords and functions that only compute or look at the schema. */
export const SQL_CALLS: ReadonlySet<string> = new Set("SELECT FROM WHERE AND OR NOT IN EXISTS AS ON USING JOIN VALUES OVER FILTER BY HAVING UNION INTERSECT EXCEPT WITH ALL ANY WHEN THEN ELSE CASE LIKE BETWEEN IS EXPLAIN DISTINCT LIMIT COUNT SUM MIN MAX AVG TOTAL COALESCE NULLIF IFNULL IIF IF LENGTH CHAR_LENGTH LOWER UPPER SUBSTR SUBSTRING TRIM LTRIM RTRIM ROUND ABS FLOOR CEIL CEILING MOD DATE TIME DATETIME STRFTIME JULIANDAY NOW CURRENT_DATABASE CURRENT_SCHEMA CURRENT_USER DATABASE SCHEMA USER VERSION CONNECTION_ID UNIX_TIMESTAMP FROM_UNIXTIME DATE_FORMAT DATEDIFF DATE_TRUNC DATE_PART EXTRACT AGE TO_CHAR TO_TIMESTAMP CAST CONCAT CONCAT_WS REPLACE SPLIT_PART LEFT RIGHT LPAD RPAD INSTR FORMAT PRINTF HEX TYPEOF MD5 JSON_EXTRACT JSON_BUILD_OBJECT ARRAY_AGG STRING_AGG GROUP_CONCAT ROW_NUMBER RANK DENSE_RANK LAG LEAD GREATEST LEAST PG_SIZE_PRETTY PG_DATABASE_SIZE PG_TOTAL_RELATION_SIZE PG_RELATION_SIZE PG_TABLE_SIZE PG_INDEXES_SIZE PG_IS_IN_RECOVERY PG_POSTMASTER_START_TIME INET_SERVER_ADDR TABLE_INFO TABLE_XINFO INDEX_LIST INDEX_INFO FOREIGN_KEY_LIST".split(" "));

/**
 * `uci get config.section.option` prints one value, so a config that holds keys may be asked for these options. A
 * section alone (`config.section`) prints only its type.
 */
export const UCI_OPTIONS: ReadonlySet<string> = new Set("ipaddr netmask gateway dns proto device ifname ssid channel disabled enabled hostname timezone zonename mode network encryption hwmode htmode country ports name target src dest leasetime start limit interface ignore".split(" "));

const CLOUD_DELETE = /^(?:delete|remove|rm|rb|terminate|destroy|purge|deregister|detach|revoke|disable|stop|reboot|reset|wipe|deprovision|scale-in|release|cancel|abort)(?:[-_].*)?$|^.*-(?:delete|remove|terminate|destroy)$/;
/** What a cloud CLI prints or changes cannot be checked, so it asks; what deletes says so. */
export const cloudCli: Handler = (c) => {
	if (isListed(READ_VERBS[c.name], c.lits)) return F("read", `cmd.${c.name}.read`, `This \`${c.name}\` command only reads.`);
	if (c.lits.length && c.lits.every((v) => v !== null && /^(?:help|version|-h|--help|--version)$/.test(v))) return F("read", `cmd.${c.name}.help`, `\`${c.name}\` only prints help or version.`);
	const words = c.lits.filter((v): v is string => v !== null && !v.startsWith("-"));
	const label = `${c.name} ${words.slice(0, 3).join(" ")}`;
	const s3 = c.name === "aws" && words.includes("s3") && (words.includes("mv") || (words.includes("sync") && hasExact(c.lits, "--delete")));
	if (s3 || words.some((w) => CLOUD_DELETE.test(w))) return F("destructive", `cmd.${c.name}.delete`, `\`${label}\` deletes, stops or revokes cloud resources.`, HINT.destructive);
	return F("unknown", `cmd.${c.name}`, `What \`${label}\` reads or changes in the cloud cannot be checked.`, "Ask the owner to run it, or to approve this exact command.");
};


/**
 * Programs that may only read, each with every option a read may use. A word that starts with `-` and is not listed is
 * not a read (spec.ts, `readWith`). `-abc` lists short flags, `-n=` takes a value, `-d=?` takes an attached one,
 * `--name`, `--name=` and `--name=?` are the long forms, `~-word` is a single-dash word taken as written, `#` allows
 * `-20`, and `*` allows any word (the program has no option that acts). `--help` and `--version` are always allowed.
 */
export const READ_ONLY: Record<string, string> = {
	echo: "*", true: "*", false: "*", ":": "*", test: "*", "[": "*", expr: "*", basename: "*", dirname: "*", shift: "*", exit: "*", return: "*",
	printf: "", getopts: "", cd: "-LPe", pushd: "-n", popd: "-n", dirs: "-clpv", pwd: "-LP", type: "-afptP", alias: "-p", unalias: "-a",
	hash: "-rtld", set: "-eux -o=", shopt: "-pq", unset: "-fv", read: "-rs -p= -t= -n= -d= -u=", wait: "-fn", ulimit: "-SHacdefilmnpqrstuvx", umask: "-pS",
	iconv: "-csl -f= -t= --from-code= --to-code= --list --silent --verbose",
	fuser: "-almsuvw46 -n= --all --mount --silent --user --verbose --namespace= --ipv4 --ipv6 --list-signals",
	slabtop: "-o -d= -s= --once --delay= --sort=",
	btop: "-lV --low-color --version",
	ls: "-aAbBcCdfFgGhHiklLmnNopqQrRsStTuUvwxXZ1 -I= --all --almost-all --author --escape --classify=? --color=? --directory --human-readable --si --inode --reverse --recursive --size --sort= --time= --time-style= --group-directories-first --full-time --block-size= --hide= --ignore= --width= --format= --indicator-style= --quoting-style= --numeric-uid-gid --dereference --zero",
	cat: "-AbeEnstTuv --show-all --number-nonblank --show-ends --number --squeeze-blank --show-tabs --show-nonprinting",
	tac: "-br -s= --before --regex --separator=",
	head: "# -qvz -n= -c= --lines= --bytes= --quiet --silent --verbose",
	tail: "# -fFqvz -n= -c= -s= --lines= --bytes= --follow=? --retry --pid= --sleep-interval= --quiet --silent --verbose",
	less: "-eEfFgGiIJmMnNqQrRsSuUwWX -x= --quit-if-one-screen --no-init --RAW-CONTROL-CHARS --chop-long-lines",
	more: "# -dflpcsu -n=",
	wc: "-clmwL --bytes --chars --lines --words --max-line-length --total=",
	which: "-a", whereis: "-bms",
	grep: "# -EFGPiwxvclLnHhoqsabIrRzZTU -e= -f= -m= -A= -B= -C= -d= -D= --extended-regexp --fixed-strings --basic-regexp --perl-regexp --ignore-case --word-regexp --line-regexp --invert-match --count --files-with-matches --files-without-match --line-number --with-filename --no-filename --only-matching --quiet --silent --no-messages --text --recursive --dereference-recursive --regexp= --file= --max-count= --after-context= --before-context= --context= --color=? --colour=? --include= --exclude= --exclude-dir= --directories= --line-buffered --binary-files= --null --null-data",
	egrep: "# -iwxvclLnHhoqsaIrRzZ -e= -f= -m= -A= -B= -C= --ignore-case --invert-match --count --line-number --only-matching --quiet --recursive --color=? --include= --exclude= --exclude-dir=",
	fgrep: "# -iwxvclLnHhoqsaIrRzZ -e= -f= -m= -A= -B= -C= --ignore-case --invert-match --count --line-number --only-matching --quiet --recursive --color=? --include= --exclude= --exclude-dir=",
	zgrep: "# -EFiwxvclLnHhoqs -e= -f= -m= -A= -B= -C=",
	rg: "# -abcFHIilLnNopqsSuUvVwxz. -e= -f= -g= -t= -T= -A= -B= -C= -m= -M= -d= -j= -r= -E= --ignore-case --smart-case --fixed-strings --line-number --no-line-number --files --files-with-matches --count --hidden --no-ignore --glob= --type= --type-not= --context= --after-context= --before-context= --max-count= --max-depth= --no-heading --with-filename --no-filename --json --color= --sort=",
	stat: "-Lft -c= --dereference --file-system --terse --format= --printf=",
	file: "-bihLszk0r -F= -e= --brief --mime --mime-type --mime-encoding --dereference --separator=",
	du: "-abcDhHklLmsSx0 -d= -t= -B= --all --apparent-size --summarize --total --human-readable --si --max-depth= --threshold= --block-size= --one-file-system --exclude= --time=? --time-style= --inodes --dereference",
	df: "-ahHiklPTv -B= -t= -x= --all --human-readable --si --inodes --local --portability --print-type --total --output=? --type= --exclude-type= --block-size=",
	free: "-bkmghwtlLv -s= -c= --bytes --kilo --mega --giga --kibi --mebi --gibi --human --wide --total --lohi --seconds= --count= --si",
	uptime: "-psr --pretty --since --raw", htop: "-tH -d= -p= -u= -s= --no-color --tree",
	uname: "-asnrvmpio --all --kernel-name --nodename --kernel-release --kernel-version --machine --processor --hardware-platform --operating-system",
	whoami: "", id: "-ugGnrzZ --user --group --groups --name --real --context", groups: "", w: "-hsfoiupc", who: "-abdHlmpqrstTu --all --boot --count --login --runlevel",
	last: "# -adFiRwx -n= -s= -t= -f= -p= --limit= --since= --until= --fullnames --fulltimes --nohostname --ip", lastb: "# -adFiRwx -n= -s= -t= -p=", users: "", logname: "", tty: "-s",
	printenv: "-0 --null",
	ps: "# -AaCcdefFHjlLMmNVwy -o= -O= -p= -u= -U= -g= -G= -t= -s= -C= -q= --forest --headers --no-headers --no-heading --sort= --pid= --ppid= --user= --format= --cols= --width= --deselect",
	pgrep: "-aflnovwxci -u= -U= -P= -g= -G= -s= -t= -d= -r= --list-name --list-full --newest --oldest --count --full --exact --parent= --euid= --uid= --delimiter=",
	pidof: "-sxqw -o= -S=",
	top: "-bcHiS -n= -d= -p= -u= -U= -o= -w=?", vmstat: "-adsnwtDS -p= -m -S= --active --stats --wide --timestamp --unit= --disk",
	nproc: "--all --ignore=", lscpu: "-aJxyb -c=? -e=? -p=? --all --json --extended=? --parse=?", lsmem: "-aJnr -b -o= --all --bytes --json --output=",
	lsblk: "-abdfmnpJlOPrStz -o= -e= -I= -x= --all --bytes --nodeps --fs --perms --noheadings --paths --json --list --output= --output-all --pairs --raw --scsi --topology --exclude= --include= --sort=",
	blkid: "-ik -s= -o= -t= -L= -U=", lspci: "-vkntmqDxb -s= -d=", lsusb: "-vt -s= -d=", lsmod: "", modinfo: "-ad0 -F= -p -n -l --field= --parameters --filename --author --description",
	dmidecode: "-qu -t= -s= --quiet --type= --string=", sensors: "-fuAj --fahrenheit --no-adapter",
	lsof: "-nPlRtbwhU -a -i=? -p= -u= -c= -d= -s=? -g=? -F=?",
	ss: "-tulwxnpaloemisrhH46 -f= --tcp --udp --listening --all --numeric --processes --extended --summary --info --memory --options --no-header --family=",
	netstat: "-tulwxnpaeoircsgWv46 -l --tcp --udp --listening --all --numeric --route --interfaces --statistics --groups --wide --extend --program",
	ping: "-nqvaDOU46b -c= -W= -i= -I= -s= -t= -w= -M= -Q=", ping6: "-nqvaDOUb -c= -W= -i= -I= -s= -t= -w=",
	traceroute: "-46IT -n -m= -q= -w= -p= -f= -s= -i=", traceroute6: "-IT -n -m= -q= -w= -p= -f=", tracepath: "-46nb -m= -p= -l=",
	mtr: "-46rwnbzeTu -c= -i= -m= -P= -s= -o= --report --report-wide --no-dns --show-ips --aslookup --tcp --udp --json --report-cycles=",
	dig: "-46 -x= -p= -t= -c= -q= -b= -u", nslookup: "~-type=a ~-type=aaaa ~-type=mx ~-type=ns ~-type=txt ~-type=soa ~-type=ptr ~-type=any ~-debug", host: "-46aCdlrsTvw -t= -c= -N= -R= -W=",
	whois: "-H -h= -p=", arp: "-aenv -i= -H= --numeric --verbose",
	realpath: "-emLPqsz --canonicalize-existing --canonicalize-missing --logical --physical --quiet --strip --no-symlinks --zero --relative-to= --relative-base=",
	readlink: "-femnqsvz --canonicalize --canonicalize-existing --canonicalize-missing --no-newline --quiet --silent --verbose --zero",
	namei: "-lmovnx --long --modes --owners --vertical --nosymlinks --mountpoints",
	tree: "-adfhifpsugDFqNQJCnrtUSx -L= -I= -P= --dirsfirst --du --si --noreport --gitignore --prune --filelimit= --timefmt=",
	locate: "-ibcer0w -l= -d= --ignore-case --basename --count --existing --regex --limit=", plocate: "-ibce0w -l= -d= --ignore-case --basename --count --existing --limit=",
	diff: "# -qsuNribBwaEZpTty -c -e -n -U= -C= -W= -x= -I= --brief --report-identical-files --unified=? --context=? --new-file --recursive --ignore-case --ignore-space-change --ignore-all-space --ignore-blank-lines --text --side-by-side --width= --exclude= --color=? --suppress-common-lines --strip-trailing-cr --no-dereference",
	cmp: "-bls -i= -n= --silent --quiet --verbose --print-bytes --ignore-initial= --bytes=", comm: "-123z --nocheck-order --check-order --output-delimiter= --total",
	cut: "-snz -b= -c= -d= -f= --bytes= --characters= --delimiter= --fields= --complement --only-delimited --output-delimiter=",
	paste: "-sz -d= --serial --delimiters=", join: "-iz -a= -v= -e= -j= -o= -t= -1= -2=", column: "-tnxeJ -s= -o= -c= -N= --table --separator= --output-separator= --output-width= --json",
	tr: "-cCdst --complement --delete --squeeze-repeats --truncate-set1", rev: "", fold: "-bs -w= --bytes --spaces --width=", fmt: "-cstu -w= -g= -p= --width=", nl: "-p -b= -d= -f= -h= -i= -n= -s= -v= -w= --body-numbering= --number-format= --number-width= --number-separator=",
	expand: "-i -t= --initial --tabs=", unexpand: "-a -t= --all --first-only --tabs=", strings: "# -adfw -n= -t= -e= --all --bytes= --radix= --encoding= --print-file-name",
	od: "-AbcdfiloxsvN -A= -j= -N= -t= -w=? --address-radix= --skip-bytes= --read-bytes= --format= --width=?", hexdump: "-bcCdovx -n= -s= -e= -f= --canonical --length= --skip= --no-squeezing",
	base64: "-di -w= --decode --ignore-garbage --wrap=", base32: "-di -w= --decode --ignore-garbage --wrap=",
	md5sum: "-bctwz --binary --check --tag --text --quiet --status --ignore-missing --strict --warn --zero", sha1sum: "-bctwz --binary --check --tag --text --quiet --status --ignore-missing", sha224sum: "-bctwz --check --quiet --status",
	sha256sum: "-bctwz --binary --check --tag --text --quiet --status --ignore-missing --strict --warn --zero", sha384sum: "-bctwz --check --quiet --status", sha512sum: "-bctwz --binary --check --tag --text --quiet --status --ignore-missing",
	b2sum: "-bctwz -l= --check --length= --quiet --status", cksum: "-a= -l= --algorithm= --length= --check", sum: "-rs --sysv",
	jq: "-crRsnejaSCMf -L= --compact-output --raw-output --raw-input --slurp --null-input --exit-status --join-output --ascii-output --sort-keys --color-output --monochrome-output --tab --indent= --arg --argjson --from-file --args --jsonargs --raw-output0",
	zcat: "-fq", bzcat: "-s", xzcat: "-fq", zstdcat: "-fq",
	seq: "# -w -s= -f= --equal-width --separator= --format=", sleep: "", numfmt: "-d= --from= --to= --field= --suffix= --padding= --delimiter= --header=? --round= --grouping --invalid=",
	arch: "", lsb_release: "-adircs --all --description --id --release --codename --short",
	findmnt: "-lDnrJfkm -o= -t= -S= -T= -M= --list --df --noheadings --raw --json --fstab --kernel --mtab --output= --types= --source= --target= --mountpoint=",
	lsns: "-Jlnr -t= -o= -p= --json --type= --output=", lslocks: "-Jnru -o= -p= --json --output=", lslogins: "-aeflnrsu -o= -l= -g=", pstree: "-aAcghlnpsStTuUZ -H= -N=",
	getfacl: "-aceEsRLPtn --access --default --recursive --omit-header --numeric --absolute-names", lsattr: "-aRdlpv",
	"systemd-analyze": "--no-pager --user --system --order --require", "systemd-cgls": "-l -u= --no-pager --all --full", "systemd-detect-virt": "-cvqr --container --vm --quiet --chroot --list", "systemd-delta": "-t= --no-pager --type= --diff=?",
	getenforce: "", sestatus: "-vb", nm: "-aCDglnoprSsuA --demangle --dynamic --extern-only --defined-only --undefined-only", objdump: "-adfhpstTxrRCjS -j= --disassemble --file-headers --section-headers --private-headers --syms --dynamic-syms",
	readelf: "-ahlSsndrVAuWe --all --file-header --program-headers --section-headers --syms --notes --dynamic --relocs --version-info --wide", size: "-ABGdoxt --format= --radix=", pwdx: "",
	clear: "-x", tput: "-T=", cal: "# -13smyjw -n= --three --year --monday --sunday", factor: "", yes: "", look: "-adf -t=",
	"ssh-keyscan": "-46cDHv -p= -t= -T=", ethtool: "-acgikmPST --driver --show-offload --show-features --show-ring --show-channels --show-coalesce --show-pause --statistics --show-time-stamping --show-eee --module-info --show-permaddr",
	tc: "-sdjpr", bridge: "-sdjp -c", chronyc: "-nNcv46",
	timedatectl: "-pa --no-pager --property= --all --value", hostnamectl: "--static --transient --pretty --no-ask-password --json=", localectl: "--no-pager --full",
	loginctl: "-pals --no-pager --no-legend --property= --all --value --full", resolvectl: "-46 -i= --no-pager --interface= --protocol= --type= --class= --legend=",
	busctl: "-lj --no-pager --no-legend --system --user --list --full --json= --acquired --unique", networkctl: "-ans --no-pager --no-legend --all --stats --lines= --full", coredumpctl: "-1r -n= --no-pager --no-legend --reverse --since= --until= --field=", machinectl: "-pal --no-pager --no-legend --all --full",
	lvs: "-a -o= -o= --all --noheadings --units= --options= --segments --separator=", vgs: "-a -o= --all --noheadings --units= --options= --separator=", pvs: "-a -o= --all --noheadings --units= --options= --separator=",
	lvdisplay: "-amvc --all --maps --verbose", vgdisplay: "-asvc --all --short --verbose", pvdisplay: "-amsvc --all --maps --verbose", lvscan: "-a --all", vgscan: "", pvscan: "",
	smartctl: "-aiHAxc -l= -d= --all --info --health --attributes --xall --capabilities --log= --device= --scan --json=?", nvme: "-o= --output-format=", hdparm: "-IigCtTvhV", swapon: "-s --show=? --summary --bytes --noheadings --raw",
	efibootmgr: "-v --verbose", mokutil: "--sb-state --list-enrolled --list-new --list-delete --test-key",
	dmesg: "-HkTtuxdLPr -l= -f= --human --kernel --ctime --notime --userspace --decode --show-delta --follow --nopager --color=? --level= --facility= --json --since= --until=",
	tcpdump: "-nqvteXxASlKNp -i= -c= -s= -r= -D -j= --list-interfaces",
	nmcli: "-atpv --active -f= -g= -m= -c= --terse --pretty --fields= --get-values= --mode= --colors=", iw: "", rpcinfo: "-pms", showmount: "-ade --all --directories --exports", exportfs: "-sv", nfsstat: "-scnr234mZ --server --client --mounts",
	ipcs: "-mqsatpclubih", zdump: "-vVi -c=", certbot: "", nginx: "-tTvVq", apachectl: "-tSMvVlL -D=", apache2ctl: "-tSMvVlL -D=", httpd: "-tSMvVlL -D=", haproxy: "-cqvV -f=", caddy: "--config= --adapter= --pretty", sshd: "-tTV -f= -C=",
	"named-checkzone": "-djqDv -c= -t= -w=", visudo: "-cq -f= --check --quiet --file=", logrotate: "-dv -s= --debug --verbose --state=",
	pg_dump: "", pg_dumpall: "", mysqldump: "-h= -u= -P= -p=? --all-databases --databases --no-data --single-transaction --tables", mongodump: "",
	etcdctl: "", consul: "", nomad: "", zfs: "-Hprv -t= -o= -s=", zpool: "-Hpvx -o=",
	cryptsetup: "-v --verbose", lvm: "", fsck: "-nNVAC -t=", e2fsck: "-nfv", tune2fs: "-l", dumpe2fs: "-h", xfs_info: "", xfs_repair: "-nv", btrfs: "-v",
	modprobe: "-ncVv --dry-run --show-depends --showconfig --verbose", ifconfig: "-asv", route: "-nevC46", nc: "-zvnu46 -w=", ncat: "-zvnu46 -w=", netcat: "-zvnu46 -w=", atq: "-V -q=", "apt-mark": "", conntrack: "-LCSGEn --dump --count --stats --get --event", "dpkg-query": "-lLsSpW -f= --list --listfiles --status --search --show --showformat=",
	sdiff: "-sbBiWZlat -w= --suppress-common-lines --width=", zless: "", zmore: "", lsipc: "-mqsgJlnrcP -i= -o=", reset: "", stty: "-ag --all", envsubst: "-v",
	arping: "-fqbD -c= -w= -I= -s=", ifstat: "-ajpsz --json --pretty", "virt-what": "", "systemd-cgtop": "-bptcmi1 -d= -n= --iterations= --batch --order= --delay=", "mii-tool": "-v",
	ausearch: "-i -m= -k= -x= -f= -p= -c= ~-ts ~-te ~-ua ~-ui --interpret --message= --start= --end= --key= --raw --format=", aureport: "-iaflmux ~-au ~-ts ~-te --summary --interpret --failed --success --start= --end=",
	xmllint: "--noout --format --xpath= --schema= --valid --dtdvalid= --relaxng= --recover --noblanks --html --version",
	flatpak: "-d --app --runtime --columns= --user --system",
	pg_isready: "-q -d= -h= -U= -p= -t= --host= --port= --username= --dbname=",
	iostat: "-cdhkmNstxyz -p= -g= -j= -o= --human --pretty --dec=",
	uci: "-qXn", logread: "-f -e= -l=", ubus: "-vS -t=", iwinfo: "", ifstatus: "", opkg: "", pct: "", qm: "--verbose --current --snapshot=", pvesm: "--content= --storage= --vmid=", pveversion: "-v --verbose", pvecm: "", "ha-manager": "--verbose", "fail2ban-client": "", tailscale: "--json --peers=? --self=? --active", fw4: "",
	mdadm: "-DEsbv --detail --examine --scan --brief --verbose", brctl: "", wg: "",
};

/** Programs with a handler of their own (commands.ts) that can answer `read`: the options such a read may use. */
export const HANDLER_READS: Record<string, string> = {
	"iptables-save": "-c -t=", "ip6tables-save": "-c -t=",
	iptables: "-nvxL -t= -S -C= -V -w=? --list=? --list-rules=? --numeric --verbose --exact --line-numbers --table= --wait=?",
	nft: "-anNsjycv -a --handle --numeric --stateless --json --check -f= --file=", ufw: "--dry-run", "firewall-cmd": "--state --list-all --list-all-zones --list-services --list-ports --list-rich-rules --get-active-zones --get-default-zone --get-zones --get-services --zone= --permanent --query-service= --query-port= --info-service= --info-zone= --check-config",
	ip: "-46sdjo ~-br ~-brief ~-stats ~-details ~-oneline ~-json ~-pretty ~-color ~-human ~-timestamp ~-statistics",
	kill: "# -lL -s= ~-HUP ~-TERM --list --table", reboot: "", shutdown: "--show", poweroff: "", halt: "",
	passwd: "-Sa --status --all", chage: "-l --list", crontab: "-l -u=", getent: "-s=", tee: "-ai --append --ignore-interrupts", dd: "",
	tar: "-tzjJv -f= --list --gzip --bzip2 --xz --zstd --verbose --file=",
	gzip: "-cdtlvkf --stdout --to-stdout --decompress --test --list", gunzip: "-ctlvk --stdout --test --list", bzip2: "-cdtkv --stdout --test --decompress", bunzip2: "-ctkv", xz: "-cdtlkv --stdout --test --list --decompress", unxz: "-ctlkv", zstd: "-cdtlkv --stdout --test --list --decompress", unzstd: "-ctlkv", lz4: "-cdtkv", pigz: "-cdtlkv",
	unzip: "-ltvZpzq", rsync: "-navzrhiq --dry-run --delete --delete-before --delete-during --delete-delay --delete-after --delete-excluded --remove-source-files --exclude= --include= --list-only --archive --verbose --itemize-changes --stats --human-readable",
	sort: "# -bdfghiMnRrsuVzcCm -k= -t= -S= -T= --ignore-leading-blanks --dictionary-order --ignore-case --general-numeric-sort --human-numeric-sort --month-sort --numeric-sort --reverse --stable --unique --version-sort --zero-terminated --check=? --merge --key= --field-separator= --buffer-size= --parallel=",
	uniq: "# -cdDiuz -f= -s= -w= --count --repeated --unique --ignore-case --skip-fields= --skip-chars= --check-chars= --zero-terminated",
	fdisk: "-lsVh -u=? -o= --list --getsz", gdisk: "-l", parted: "-lsm --list --script --machine", cfdisk: "",
	sysctl: "-anNbeqr --all --values --names --binary --ignore --pattern=", mount: "-lhV -t= --types= --show-labels", date: "-uR -I=? -d= -r= --utc --universal --date= --reference= --iso-8601=? --rfc-email --rfc-3339=",
	hostname: "-fsdiIAay --fqdn --long --short --domain --ip-address --all-ip-addresses --all-fqdns --alias", auditctl: "-lsvh", setenforce: "",
	openssl: "~-in ~-noout ~-enddate ~-startdate ~-dates ~-subject ~-issuer ~-text ~-fingerprint ~-sha256 ~-serial ~-checkend ~-inform ~-connect ~-servername ~-showcerts ~-brief ~-CAfile ~-CApath ~-ext ~-verify",
	"ssh-keygen": "-lFBy -E= -f=", ssh: "-VG", gpg: "-kK --list-keys --list-secret-keys --list-public-keys --fingerprint --list-sigs --check-sigs --verify --with-colons --keyid-format", gpg2: "-kK --list-keys --list-secret-keys --fingerprint --verify --with-colons --keyid-format",
	vault: "~-format=json ~-format=yaml ~-detailed", bw: "", pass: "", gopass: "", op: "",
	service: "--status-all",
	systemctl: "-aflqrv -t= -p= -P= -n= -o= -M= -H= --all --full --no-pager --no-legend --plain --quiet --value --recursive --reverse --after --before --show-types --system --user --failed --type= --state= --property= --lines= --output= --dry-run",
	journalctl: "# -abefklmnqrx -u= -t= -p= -o= -g= -S= -U= -c= -D= -i= --all --boot=? --follow --pager-end --catalog --dmesg --lines=? --output= --quiet --reverse --merge --no-pager --no-full --full --no-tail --no-hostname --unit= --user-unit= --user --system --identifier= --priority= --since= --until= --grep= --case-sensitive=? --cursor= --after-cursor= --show-cursor --output-fields= --utc --list-boots --list-catalog --dump-catalog --disk-usage --header --verify --fields --field= --facility= --directory= --file= --root=",
	git: "# -pPvhCqsbuzrlnwaiEFGLMtcdomS -C= -c= -e= -L= -S= -G= -U= -M=? -C=? -u=? --no-pager --paginate --git-dir= --work-tree= --no-optional-locks --no-replace-objects --literal-pathspecs --short --branch --porcelain=? --long --untracked-files=? --ignored=? --ignore-submodules=? --column=? --show-stash --ahead-behind --no-ahead-behind --renames --no-renames --oneline --stat=? --numstat --shortstat --name-only --name-status --summary --patch --no-patch --graph --all --branches=? --tags=? --remotes=? --decorate=? --no-decorate --abbrev-commit --abbrev=? --format= --pretty=? --date= --since= --until= --after= --before= --author= --committer= --grep= --max-count= --skip= --reverse --first-parent --merges --no-merges --follow --cached --staged --no-ext-diff --no-textconv --color=? --no-color --word-diff=? --unified= --ignore-space-change --ignore-all-space --ignore-blank-lines --diff-filter= --relative=? --check --raw --quiet --exit-code --verify --abbrev-ref --show-toplevel --git-common-dir --is-inside-work-tree --show-current --symbolic-full-name --sort= --count --points-at= --contains=? --no-contains=? --merged=? --no-merged=? --heads --refs --list --get --get-all --get-regexp --global --local --system --show-origin --show-scope --get-urlmatch --always --dirty=? --match= --exclude= --line-number --ignore-case --word-regexp --extended-regexp --fixed-strings --files-with-matches --others --exclude-standard --stage --modified --deleted --error-unmatch --recurse-submodules --porcelain --dry-run --verbose --show-signature --batch --batch-check --textconv",
	curl: "-46aBfGIjklNpRsSvZ#sSfLvIikgq -A= -b= -e= -H= -m= -o= -w= -r= -u= -x= -X= -D= -c= -d= -F= -T= -z= -Y= -y= -E= --append --basic --compressed --digest --fail --fail-with-body --get --head --http1.0 --http1.1 --http2 --http2-prior-knowledge --http3 --insecure --ipv4 --ipv6 --location --location-trusted --no-buffer --no-progress-meter --path-as-is --progress-bar --show-error --silent --verbose --globoff --include --url= --user-agent= --cookie= --referer= --header= --max-time= --output= --write-out= --range= --user= --proxy= --request= --dump-header= --cookie-jar= --data= --data-ascii= --data-binary= --data-raw= --data-urlencode= --form= --form-string= --json= --upload-file= --connect-timeout= --retry= --retry-delay= --retry-max-time= --retry-all-errors --max-redirs= --cacert= --capath= --cert= --key= --noproxy= --resolve= --connect-to= --proto= --interface= --limit-rate= --use-ascii",
	wget: "-46qSvc -O= -t= -T= -U= -w= --quiet --server-response --verbose --no-verbose --spider --no-check-certificate --output-document= --tries= --timeout= --user-agent= --wait= --header= --method= --post-data= --post-file= --body-data= --body-file= --max-redirect=",
	terraform: "~-help ~-version ~-json ~-no-color ~-input=false ~-refresh=false ~-check ~-diff ~-recursive", tofu: "~-help ~-version ~-json ~-no-color ~-check ~-diff",
	kustomize: "", ansible: "-mb -a= --list-hosts --module-name= --args= --become", "ansible-playbook": "-v -l= --syntax-check --list-hosts --list-tasks --list-tags --limit=", "ansible-inventory": "--graph", "ansible-galaxy": "-p=",
	dpkg: "-lLsSpCcIfWV --list --listfiles --status --search --print-avail --get-selections --audit --verify --compare-versions --print-architecture --print-foreign-architectures --contents --info --field --show",
	rpm: "-qaVilcdRf --query --verify --checksig --showrc --querytags --qf= --queryformat=",
	pacman: "-QFSsilqkmenu --query --files",
	mysqladmin: "-h= -u= -P= -p=?",
	// The clients' own parsers read their words (databases.ts); these are the options a read query may come with.
	psql: "-abeElqsS1XAHtxz0wWV? -c= -d= -v= -P= -F= -R= -T= -h= -p= -U= --echo-all --echo-errors --echo-queries --echo-hidden --list --quiet --single-step --single-line --single-transaction --no-psqlrc --no-align --html --tuples-only --expanded --field-separator-zero --record-separator-zero --no-password --password --csv --no-readline --command= --dbname= --set= --variable= --pset= --field-separator= --record-separator= --table-attr= --host= --port= --username=",
	mysql: "-ABCEGHLNQRUnqrstvVwX -e= -D= -h= -P= -S= -u= -p=? --batch --binary-mode --column-names --comments --compress --force --html --line-numbers --no-auto-rehash --raw --safe-updates --silent --skip-column-names --skip-comments --skip-line-numbers --table --unbuffered --verbose --vertical --xml --i-am-a-dummy --no-defaults --print-defaults --execute= --database= --host= --port= --socket= --user= --password=? --connect-timeout= --default-character-set= --protocol= --ssl-mode= --ssl-ca= --ssl-cert= --ssl-key= --max-allowed-packet= --net-buffer-length=",
	sqlite3: "--ascii --bail --batch --box --column --csv --echo --header --noheader --html --json --line --list --markdown --quote --readonly --safe --stats --table --tabs --nofollow --cmd= --separator= --newline= --nullvalue=",
	"redis-cli": "-c -e -2 -3 -h= -p= -s= -a= -u= -n= -r= -i= --user= --pass= --askpass --sni= --cacert= --cert= --key= --tls --insecure --raw --no-raw --csv --json --no-auth-warning --stat --latency --latency-history --latency-dist --bigkeys --memkeys --hotkeys --scan --pattern= --count= --intrinsic-latency=",
	k3s: "*", microk8s: "*",
	// Wrappers and find (runners.ts): their own words, not those of the command they run.
	time: "-apvq -f= -o= --format= --output= --append --portability --verbose --quiet", strace: "-cCfFhikqrtTvVwxyz -e= -E= -s= -p= -u= -a= -o= -P= -S= -I= -b= -X= -O= --attach= --output= --env= --trace= --follow-forks", pkexec: "-u= --user=", run0: "-u= --user=",
	find: "# -HLP -O= -D= ~-name ~-iname ~-path ~-ipath ~-regex ~-iregex ~-regextype ~-lname ~-ilname ~-type ~-xtype ~-size ~-empty ~-mtime ~-mmin ~-atime ~-amin ~-ctime ~-cmin ~-newer ~-anewer ~-cnewer ~-newermt ~-used ~-user ~-group ~-uid ~-gid ~-nouser ~-nogroup ~-perm ~-readable ~-writable ~-executable ~-links ~-inum ~-samefile ~-fstype ~-maxdepth ~-mindepth ~-depth ~-d ~-mount ~-xdev ~-daystart ~-follow ~-noleaf ~-ignore_readdir_race ~-noignore_readdir_race ~-prune ~-quit ~-print ~-print0 ~-printf ~-ls ~-true ~-false ~-not ~-and ~-or ~-a ~-o",
};

const operands = (c: CmdCtx) => operandsOf(c.words, READ_ONLY[c.name] ?? "");
/** `read` when the operands are a listed command of the program, else what `otherwise` says about them. */
const verbs = (c: CmdCtx, otherwise: (ops: Array<string | null>) => Finding, paths = READ_VERBS[c.name]) => {
	const ops = operands(c);
	return isListed(paths, ops) ? F("read", `cmd.${c.name}.read`, `This \`${c.name}\` command only reads.`) : otherwise(ops);
};
const changes = (what: string): Handler => (c) => verbs(c, () => F("write", `cmd.${c.name}.change`, `\`${c.name}\` ${what}, or this is not a form the guard knows as a read.`, HINT.write));
const notListed = (c: CmdCtx) => F("unknown", `cmd.${c.name}`, `This \`${c.name}\` call is not one the guard knows as a read.`, HINT.unknown);
const has = (ops: ReadonlyArray<string | null>, words: RegExp) => ops.some((v) => v !== null && words.test(v));
const POWER = /^(?:reboot|poweroff|halt|suspend|hibernate|hybrid-sleep|suspend-then-hibernate)$/;
/** `-l` values of smartctl that only print a log. A value with numbers after `scterc` or `sct…` sets one. */
const SMART_LOGS = /^(?:error|selftest|selective|background|directory|scttemp|scttempsts|scttemphist|scterc|xerror|xselftest|sataphy|sasphy|devstat|defects|ssd)$/;

/** Read-only programs whose class depends on the subcommand or an argument. */
export const REFINE: Record<string, Handler> = {
	"systemd-analyze": (c) => verbs(c, (ops) => (ops[0] === "cat-config" || ops[0] === "dump" ? notListed(c) : F("write", "cmd.systemd-analyze.change", "`systemd-analyze` changes how systemd runs, or runs a command.", HINT.write))),
	ps: (c) => (psShowsEnv(c.words) ? F("unknown", "cmd.ps.environment", "`ps` with `e` prints process environments, which hold passwords.", "Use `ps aux` or `ps -ef`.") : F("read", "cmd.ps", "`ps` only reads.")),
	nslookup: (c) => ((operands(c)[0] ?? "-") === "-" && fed(c.stdin) ? F("unknown", "cmd.nslookup.input", "`nslookup` sends each line of its input to a name server.", "Name the host: `nslookup example.com`.") : F("read", "cmd.nslookup", "`nslookup` looks up a name.")),
	tcpdump: (c) => (!hasFlag(c.lits, "-r") && hasFlag(c.lits, "-A", "-x", "-X") ? F("unknown", "cmd.tcpdump.payload", "`tcpdump -A/-X` prints what goes over the network, passwords included.", "Leave out `-A`, `-x` and `-X`.") : F("read", "cmd.tcpdump", "`tcpdump` only reads.")),
	coredumpctl: (c) => (c.lits.some((v) => v?.includes("ENVIRON")) ? notListed(c) : verbs(c, () => notListed(c))),
	pvecm: (c) => verbs(c, () => notListed(c)),
	"ha-manager": (c) => verbs(c, () => notListed(c)),
	"fail2ban-client": (c) => verbs(c, () => notListed(c)),
	tailscale: (c) => verbs(c, () => notListed(c)),
	fw4: (c) => verbs(c, () => notListed(c)),
	ethtool: (c) => (operands(c).length <= 1 ? F("read", "cmd.ethtool", "`ethtool` only reads NIC settings.") : F("write", "cmd.ethtool.set", "This ethtool call changes NIC settings.")),
	tc: changes("changes traffic control"),
	bridge: changes("changes bridge config"),
	nmcli: (c) => verbs(c, (ops) => (has(ops, /^(?:down|disconnect|delete|del|off)$/) ? F("destructive", "cmd.nmcli.down", "Taking a connection or the network down can cut the host off.", "Ask the owner.") : F("write", "cmd.nmcli", "This nmcli call changes network configuration."))),
	iw: changes("changes wireless settings"),
	timedatectl: changes("changes time settings"),
	hostnamectl: changes("renames the host"),
	localectl: changes("changes the locale"),
	loginctl: (c) => verbs(c, (ops) => (POWER.test(ops[0] ?? "") ? F("destructive", "cmd.loginctl.power", `\`loginctl ${ops[0]}\` takes the host down.`, "Ask the owner.") : F("write", "cmd.loginctl.change", "`loginctl` changes sessions."))),
	resolvectl: changes("changes resolver state"),
	busctl: (c) => verbs(c, (ops) => F(ops[0] === "monitor" ? "unknown" : "write", "cmd.busctl.call", "`busctl monitor` prints other programs' messages, and `busctl call` invokes D-Bus methods that can change anything.", HINT.unknown)),
	networkctl: (c) => verbs(c, (ops) => F(has(ops, /^(?:down|delete)$/) ? "destructive" : "write", "cmd.networkctl.change", "This networkctl call changes links.", HINT.destructive)),
	machinectl: changes("changes containers or VMs"),
	chronyc: changes("changes time sync, or reads commands from input"),
	nvme: (c) => verbs(c, (ops) => (has(ops, /^(?:format|sanitize|delete-ns|create-ns|attach-ns|detach-ns|fw-download|fw-commit|set-feature|write|write-zeroes|dsm|reset|subsystem-reset|disconnect|disconnect-all)$/) ? F("destructive", "cmd.nvme.format", "This nvme command can erase or reconfigure the drive.", "Ask the owner.") : notListed(c))),
	smartctl: (c) => {
		const logs = c.lits.flatMap((v, i) => (v === "-l" || v === "--log" ? [c.lits[i + 1] ?? ""] : /^(?:--log=|-[aiHAxc]*l)(.+)$/.exec(v ?? "")?.slice(1) ?? []));
		return logs.every((log) => SMART_LOGS.test(log)) ? F("read", "cmd.smartctl", "`smartctl` only reads drive health.") : F("write", "cmd.smartctl.set", "`smartctl -l` with a value changes a drive setting, or the log is not a known one.");
	},
	hdparm: (c) => (c.lits.every((v) => v === null || !v.startsWith("-") || /^-(?:I|i|g|C|t|T|tT|Tt|v|-help|h|V)$/.test(v)) ? F("read", "cmd.hdparm", "This hdparm call only reads.") : F("destructive", "cmd.hdparm.set", "This hdparm option changes drive settings and can destroy data.", "Ask the owner.")),
	swapon: (c) => (!operands(c).length && (!c.lits.length || hasFlag(c.lits, "--show", "-s", "--summary")) ? F("read", "cmd.swapon.show", "`swapon --show` only lists swap.") : F("write", "cmd.swapon", "`swapon` enables swap.")),
	efibootmgr: (c) => (c.lits.every((v) => v === "-v" || v === "--verbose") ? F("read", "cmd.efibootmgr", "`efibootmgr` without options only lists boot entries.") : F("destructive", "cmd.efibootmgr.change", "`efibootmgr` changes boot entries.", "Ask the owner.")),
	mokutil: (c) => (c.lits.every((v, i) => v !== null && (/^--(?:sb-state|list-enrolled|list-new|list-delete|test-key|help|version)$/.test(v) || (c.lits[i - 1] === "--test-key" && !v.startsWith("-")))) ? F("read", "cmd.mokutil", "This mokutil call only lists.") : F("destructive", "cmd.mokutil.change", "This mokutil call changes Secure Boot keys.", "Ask the owner.")),
	exportfs: (c) => (c.lits.every((v) => v === "-v" || v === "-s") ? F("read", "cmd.exportfs", "`exportfs -v/-s` only lists exports.") : F("write", "cmd.exportfs.change", "`exportfs` changes NFS exports.")),
	certbot: (c) => verbs(c, (ops) => {
		const v = ops[0];
		if (!ops.length && c.lits.every((x) => x === "--version" || x === "--help")) return F("read", "cmd.certbot.read", "This certbot call only prints help or version.");
		if (v === "revoke" || v === "delete") return F("destructive", `cmd.certbot.${v}`, `\`certbot ${v}\` revokes or deletes a certificate.`, HINT.destructive);
		return F("write", `cmd.certbot.${v ?? "run"}`, `\`certbot ${v ?? ""}\` obtains or installs certificates, or runs their hooks.`);
	}),
	nginx: (c) => (hasFlag(c.lits, "-t", "-T", "-v", "-V") && !operands(c).length ? F("read", "cmd.nginx.test", "`nginx -t/-T/-v` only checks config or prints it.") : F("write", "cmd.nginx", "`nginx` starts or signals the server.")),
	apachectl: (c) => {
		const ops = operands(c);
		const only = hasFlag(c.lits, "-t", "-S", "-M", "-v", "-V", "-l", "-L") && !ops.length && c.lits.every((v, i) => c.lits[i - 1] !== "-D" || !!v?.startsWith("DUMP_"));
		return only || (!c.lits.some((v) => v?.startsWith("-")) && isListed(READ_VERBS.apachectl, ops)) ? F("read", `cmd.${c.name}.test`, `\`${c.name} configtest\` only checks config.`) : F("write", `cmd.${c.name}`, `\`${c.name}\` starts, stops or reloads Apache.`);
	},
	// haproxy does not join flags: `-Vc` is not `-V -c`, and starts the proxy.
	haproxy: (c) => (c.lits.some((v) => v === "-c" || v === "-v" || v === "-vv") && c.lits.every((v, i) => v !== null && (/^-(?:c|q|v|vv|V|f)$/.test(v) || !v.startsWith("-") && c.lits.slice(0, i).includes("-f"))) ? F("read", "cmd.haproxy.check", "`haproxy -c` only checks config.") : F("write", "cmd.haproxy", "`haproxy` starts the proxy.")),
	caddy: changes("starts, stops or reloads the server, or writes a file"),
	sshd: (c) => (hasFlag(c.lits, "-t", "-T", "-V") && !operands(c).length ? F("read", "cmd.sshd.test", "`sshd -t/-T` only checks the config.") : F("write", "cmd.sshd", "`sshd` starts an SSH server.")),
	visudo: (c) => (hasFlag(c.lits, "-c", "--check") ? F("read", "cmd.visudo.check", "`visudo -c` only checks syntax.") : F("unknown", "cmd.visudo.edit", "`visudo` opens an editor on sudo rules.", "Write the rule to a file, check it with `visudo -cf <file>`, and ask the owner.")),
	logrotate: (c) => (hasFlag(c.lits, "-d", "--debug") ? F("read", "cmd.logrotate.debug", "`logrotate -d` is a dry run.") : F("write", "cmd.logrotate", "`logrotate` rotates (and may delete) logs.")),
	pg_dump: (c) => (optValue(c.lits, "-f", "--file") ? F("write", "cmd.pg_dump.file", "`pg_dump -f` writes a dump file.") : F("read", "cmd.pg_dump", "`pg_dump` reads the database to stdout.")),
	pg_dumpall: (c) => (c.lits.length && c.lits.every((v) => v === "--help" || v === "--version") ? F("read", "cmd.pg_dumpall", "`pg_dumpall` only prints help or version.") : F("unknown", "cmd.pg_dumpall.secrets", "`pg_dumpall` dumps the roles with their password hashes.", "Use `pg_dump <database>`.")),
	mysqldump: (c) => {
		if (optValue(c.lits, "-r", "--result-file", "--tab", "-T")) return F("write", "cmd.mysqldump.file", "mysqldump writes dump files.");
		if (c.lits.some((v) => v === "--all-databases" || v === "mysql")) return F("unknown", "cmd.mysqldump.secrets", "This dump holds the `mysql` database, with password hashes.", "Dump one application database by name.");
		return F("read", "cmd.mysqldump", "`mysqldump` reads the database to stdout.");
	},
	mongodump: () => F("write", "cmd.mongodump", "`mongodump` writes dump files."),
	etcdctl: (c) => verbs(c, (ops) => (ops[0] === "get" ? notListed(c) : F(ops[0] === "del" || ops[0] === "compaction" ? "destructive" : "write", "cmd.etcdctl.change", "This etcdctl call changes the cluster store or runs a command.", HINT.destructive))),
	consul: changes("changes the cluster"),
	nomad: (c) => verbs(c, (ops) => (has(ops, /^(?:stop|purge|drain|gc)$/) ? F("destructive", "cmd.nomad.stop", "This nomad command stops or purges workloads.", HINT.destructive) : F("write", "cmd.nomad", "This nomad command changes the cluster."))),
	zfs: (c) => verbs(c, (ops) => (/^(?:destroy|rollback|redact)$/.test(ops[0] ?? "") ? F("destructive", `cmd.zfs.${ops[0]}`, `\`zfs ${ops[0]}\` deletes datasets, snapshots or newer data.`, HINT.destructive) : F("write", `cmd.zfs.${ops[0]}`, `\`zfs ${ops[0]}\` changes datasets.`))),
	zpool: (c) => verbs(c, (ops) => (/^(?:destroy|labelclear|detach|remove|offline|split|reguid|export)$/.test(ops[0] ?? "") ? F("destructive", `cmd.zpool.${ops[0]}`, `\`zpool ${ops[0]}\` removes pools or devices.`, HINT.destructive) : F("write", `cmd.zpool.${ops[0]}`, `\`zpool ${ops[0]}\` changes pools.`))),
	cryptsetup: (c) => verbs(c, (ops) => (/^(?:luksFormat|erase|luksErase|luksKillSlot|luksRemoveKey|reencrypt|repair|convert|tcryptFormat)$/.test(ops[0] ?? "") ? F("destructive", `cmd.cryptsetup.${ops[0]}`, `\`cryptsetup ${ops[0]}\` can make data unrecoverable.`, "Ask the owner.") : F("write", `cmd.cryptsetup.${ops[0] ?? "unknown"}`, `\`cryptsetup ${ops[0] ?? ""}\` changes encrypted devices.`))),
	lvm: (c) => verbs(c, () => F("unknown", "cmd.lvm", "This lvm command is not one the guard knows; use the lv*/vg*/pv* tools.", HINT.unknown)),
	fsck: (c) => (hasFlag(c.lits, "-n", "-N") && !c.lits.includes("--") ? F("read", `cmd.${c.name}.check`, `\`${c.name} -n\` only checks.`) : F("destructive", `cmd.${c.name}`, `\`${c.name}\` repairs a filesystem and can lose data.`, "Run it with -n first and ask the owner.")),
	e2fsck: (c) => (hasFlag(c.lits, "-n") ? F("read", "cmd.e2fsck.check", "`e2fsck -n` only checks.") : F("destructive", "cmd.e2fsck", "`e2fsck` repairs a filesystem and can lose data.", "Run it with -n first and ask the owner.")),
	xfs_repair: (c) => (hasFlag(c.lits, "-n") ? F("read", "cmd.xfs_repair.check", "`xfs_repair -n` only checks.") : F("destructive", "cmd.xfs_repair", "`xfs_repair` repairs a filesystem and can lose data.", "Run it with -n first and ask the owner.")),
	tune2fs: (c) => (c.lits.includes("-l") ? F("read", "cmd.tune2fs.list", "`tune2fs -l` only lists.") : F("write", "cmd.tune2fs", "`tune2fs` changes filesystem settings.")),
	btrfs: (c) => verbs(c, (ops) => (has(ops, /^(?:delete|remove|rescue|zero-log|replace|balance|convert)$/) ? F("destructive", "cmd.btrfs.delete", "This btrfs command deletes or reshapes data.", HINT.destructive) : F("write", "cmd.btrfs", "This btrfs command changes the filesystem."))),
	modprobe: (c) => (hasFlag(c.lits, "-n", "--dry-run", "-D", "--show-depends", "-c", "--showconfig", "-V", "--version") ? F("read", "cmd.modprobe.dry-run", "This modprobe call only shows.") : hasFlag(c.lits, "-r", "--remove") ? F("destructive", "cmd.modprobe.remove", "`modprobe -r` unloads a kernel module (a NIC or storage driver takes the host down).", HINT.destructive) : F("write", "cmd.modprobe", "`modprobe` loads a kernel module.")),
	ifconfig: (c) => (c.lits.includes("down") ? F("destructive", "cmd.ifconfig.down", "`ifconfig <iface> down` can cut the host off.", "Ask the owner.") : operands(c).length <= 1 ? F("read", "cmd.ifconfig", "`ifconfig [iface]` only shows interfaces.") : F("write", "cmd.ifconfig.set", "`ifconfig` changes an interface.")),
	route: (c) => {
		const ops = operands(c);
		return !ops.length ? F("read", "cmd.route", "`route -n` only shows routes.") : F(ops.includes("flush") ? "destructive" : "write", "cmd.route.change", "`route add/del` changes routing.", HINT.destructive);
	},
	nc: (c) => (hasFlag(c.lits, "-z") && !hasFlag(c.lits, "-l", "-e", "-c") ? F("read", `cmd.${c.name}.scan`, `\`${c.name} -z\` only checks that a port is open.`) : hasFlag(c.lits, "-l", "--listen") ? F("write", `cmd.${c.name}.listen`, `\`${c.name} -l\` opens a listener.`) : hasFlag(c.lits, "-e", "-c", "--exec", "--sh-exec", "--lua-exec") ? F("dynamic", `cmd.${c.name}.exec`, `\`${c.name} -e\` runs a program for each connection.`, "Do not expose shells over the network.") : F("unknown", `cmd.${c.name}`, `\`${c.name}\` sends data the guard cannot see.`, "Use a command with an exact effect.")),
	"apt-mark": changes("changes package marks"),
	flatpak: (c) => verbs(c, (ops) => (ops[0] === "uninstall" ? F("destructive", "cmd.flatpak.uninstall", "`flatpak uninstall` removes apps.", HINT.destructive) : F("write", "cmd.flatpak", "This flatpak command changes apps."))),
	rg: (c) => (hasExact(c.lits, "--pre", "--hostname-bin") ? F("dynamic", "cmd.rg.exec", "`rg --pre/--hostname-bin` runs another program.", "Drop the option.") : F("read", "cmd.rg", "`rg` only searches.")),
	conntrack: (c) => (hasFlag(c.lits, "-L", "--dump", "-G", "--get", "-S", "--stats", "-C", "--count", "-E", "--event") && !operands(c).length ? F("read", "cmd.conntrack.list", "This conntrack call only lists.") : F("write", "cmd.conntrack", "This conntrack call changes connection tracking.")),
	// A word that starts with `+` is a command for the pager, `!` among them.
	less: (c) => (operands(c).some((v) => v?.startsWith("+")) ? F("unknown", `cmd.${c.name}.command`, `\`${c.name} +…\` runs a pager command, which can start a program.`, `Use \`${c.name}\` with options and file names only.`) : F("read", `cmd.${c.name}`, `\`${c.name}\` only reads.`)),
	stty: (c) => (!operands(c).length ? F("read", "cmd.stty", "`stty` only prints terminal settings.") : F("write", "cmd.stty.set", "`stty` with a setting changes the terminal or serial line.")),
	opkg: changes("changes installed packages"),
	pct: changes("changes containers"),
	qm: changes("changes virtual machines"),
	pvesm: changes("changes storage"),
	pveversion: changes("is given more than it prints"),
	ifstatus: changes("is given more than one interface"),
	iwinfo: changes("scans or changes a radio"),
	brctl: changes("changes a bridge"),
	wg: (c) => verbs(c, (ops) => (ops[0] === "show" || ops[0] === "showconf" || ops[0] === "genkey" || ops[0] === "genpsk" ? F("unknown", "cmd.wg.secret-read", "This `wg` call prints private or preshared keys.", "Use `wg show` or `wg show <interface> peers`.") : F("write", "cmd.wg.set", "This `wg` call changes a tunnel."))),
	mdadm: (c) => (hasFlag(c.lits, "-D", "--detail", "-E", "--examine") ? F("read", "cmd.mdadm.detail", "`mdadm --detail` only reads.") : F("write", "cmd.mdadm", "This `mdadm` call changes RAID arrays.", HINT.write)),
	ubus: (c) => verbs(c, () => F("unknown", "cmd.ubus.call", "This `ubus` call may change the router or print keys (`network.wireless status` does).", "Use `ubus list`, `ubus call system board` or `ubus call network.interface.wan status`.")),
	uci: (c) => {
		const ops = operands(c);
		const [verb, path] = ops;
		const [, section, option] = (path ?? "").split(".");
		if (ops.length === 2 && verb === "get" && path && (isListed(READ_VERBS.uci, ["show", path]) || (section !== undefined && (option === undefined || UCI_OPTIONS.has(option))))) return F("read", "cmd.uci.get", "`uci get` prints one setting that is not a key or password.");
		return verbs(c, () => (verb === "get" || verb === "show" || verb === "changes" || verb === "export" ? F("unknown", "cmd.uci.secret-read", "This `uci` call can print Wi-Fi keys and passwords (`wireless`, `network`).", "Read one setting with `uci get wireless.radio0.channel`, or use `uci show dhcp`.") : F("write", "cmd.uci.change", "`uci` changes the router's settings.", HINT.write)));
	},
};
REFINE.more = REFINE.zless = REFINE.zmore = REFINE.less!;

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

