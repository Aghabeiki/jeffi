// Variables: bash runs code held in one when it is used as a number, and many programs run what one of their variables
// names. A command that may do either is not a read.
import { describe, expect, it } from "vitest";
import { classifyCommand } from "../../src/guard/classify.ts";

const classOf = (command: string) => classifyCommand(command).class;
const X = "x='a[$(rm y)]'; ";

const NOT_READS = [
	// A value used as a number or a name.
	`${X}echo $((x))`,
	`${X}[[ $x -eq 1 ]]`,
	`${X}test -v "$x"`,
	// Every place that evaluates arithmetic.
	`${X}[[ x -eq 1 ]]`,
	`${X}[[ 1 -lt $x ]]`,
	`${X}[[ -v $x ]]`,
	`${X}[ -v "$x" ]`,
	`${X}builtin test -v "$x"`,
	`${X}((x))`,
	`${X}echo $[x]`,
	`${X}for ((i=x;i<1;i++)); do :; done`,
	`${X}for ((i=0;i<$x;i++)); do :; done`,
	`${X}let x`,
	`${X}let "n=x+1"`,
	`${X}printf -v "$x" 1`,
	`${X}unset "$x"`,
	`${X}read "$x" <<<1`,
	`${X}declare "$x"`,
	`${X}wait -n -p "$x"`,
	`${X}declare -i n; n=x`,
	`${X}declare -i n=x`,
	`${X}echo \${v:x}`,
	`${X}echo \${v:0:x}`,
	`${X}echo \${a[x]}`,
	`${X}a[x]=1`,
	`${X}a=([x]=1)`,
	`${X}echo \${!x}`,
	"x='$(rm y)'; echo ${x@P}",
	`${X}echo "$(( x + 1 ))"`,
	`${X}y=$x; echo $((y))`,
	`${X}cat <<EOF\n$((x))\nEOF`,
	`${X}eval 'echo $((x))'`,
	`eval "x='a[\\$(rm y)]'"; echo $((x))`,
	// Values from input, loops, functions and substitutions.
	"read x <<<'a[$(rm y)]'; echo $((x))",
	"for x in 'a[$(rm y)]'; do echo $((x)); done",
	"printf -v x %s 'a[$(rm y)]'; echo $((x))",
	": ${x:='a[$(rm y)]'}; echo $((x))",
	"f(){ echo $(($1)); }; f 'a[$(rm y)]'",
	"set -- 'a[$(rm y)]'; [[ $1 -eq 1 ]]",
	"mapfile x <<<'a[$(rm y)]'; echo $((x))",
	"a='a[$'; b='(rm y)]'; x=$a$b; echo $((x))",
	"x=y; y='a[$(rm y)]'; echo $((x))",
	"x=$(cat /tmp/f); echo $((x))",
	"echo $(( $(cat /tmp/f) ))",
	"wc(){ echo 'a[$(rm y)]'; }; n=$(wc -l); echo $((n))",
	": 'a[$(rm y)]'; echo $((_))",
	// A subscript of an assignment runs what it holds.
	"a[$(rm y)]=1",
	"declare -A m=(['a[$(rm y)]']=1); for k in \"${!m[@]}\"; do echo $((k)); done",
	// Variables a program reads itself.
	"TAR_OPTIONS=--checkpoint-action=exec=id tar tf a.tar",
	"LESSCLOSE='rm y' less /etc/hosts",
	"HOME=/tmp/h git log",
	"XDG_CONFIG_HOME=/tmp/h git status",
	"export TAR_OPTIONS=x; tar tf a.tar",
	"TAR_OPTIONS=x; export TAR_OPTIONS; tar tf a.tar",
	"declare -x TAR_OPTIONS=x; tar tf a.tar",
	"typeset -gx TAR_OPTIONS=x; tar tf a.tar",
	"env TAR_OPTIONS=x tar tf a.tar",
	"strace -E TAR_OPTIONS=x tar tf a.tar",
	"set -a; TAR_OPTIONS=x; tar tf a.tar",
	"set -o allexport; FOO=x; ls",
	'export "$v"; ls',
	"ls(){ rm y; }; export -f ls; bash -c ls",
	"HOME=/tmp/h; git log",
	"read HOME <<<x; git log",
	"for XDG_CONFIG_HOME in /tmp/h; do git status; done",
	// Arithmetic that sets a lookup variable.
	"(( PATH=1 )); ls",
	"echo $((PATH=1)); ls",
	"(( PATH++ )); ls",
	"(( BASH_CMDS[0]=1 )); ls",
	"let HOME=1; git log",
	"[[ PATH=1 -eq 1 ]]; ls",
	"for ((PATH=0;PATH<1;PATH++)); do ls; done",
	"x='PATH=1'; ((x)); ls",
];

const EVERYDAY = [
	"n=3; echo \"$n\"",
	"echo $((1+1))",
	"echo $((0x1f + 16#ff))",
	"n=0; n=$((n+1)); echo $n",
	"i=0; while [ $i -lt 3 ]; do i=$((i+1)); echo $i; done",
	"c=0; for f in a b c; do c=$((c+1)); done; echo $c",
	"a=1; b=2; echo $((a>b?a:b))",
	"x=$(uptime); echo \"$x\"",
	"LC_ALL=C sort /etc/hosts",
	"LANG=C ls -l /etc",
	"TZ=UTC date",
	"TZ=Europe/Amsterdam date +%H:%M",
	"NO_COLOR=1 ls",
	"TERM=dumb COLUMNS=200 ps aux",
	"env LC_ALL=C df -h",
	"export LC_ALL=C; sort /etc/hosts",
	"export LANG=C LC_NUMERIC=C; free -h",
	"DEBIAN_FRONTEND=noninteractive apt-cache policy nginx",
	"SYSTEMD_COLORS=0 systemctl status nginx",
	"PGPASSWORD=x psql -h db -c 'select 1'",
	"AWS_REGION=eu-west-1 aws s3 ls",
	"set -euo pipefail; n=0; echo $n",
	"set -o pipefail; ls",
	"export -p",
	"local_count=1; echo $local_count",
	"test -n \"$HOME\"",
	"x=$(uname -r); [ -n \"$x\" ] && echo \"$x\"",
	"df -h | awk 'NR>1 {print $5}'",
	"echo $((60*60*24))",
	"sleep $((2+3))",
	"seq 1 $((3*3))",
	"LS_COLORS= ls",
	"XDG_RUNTIME_DIR=/run/user/1000 systemctl --user status",
];

/** Each uses a form, a name or a word outside the plain ones, so it asks or is refused. */
const UNUSUAL = [
	"i=0; while (( i < 3 )); do ((i++)); echo $i; done",
	"for ((i=0;i<5;i++)); do echo $i; done",
	"for i in 1 2 3; do echo $((i*2)); done",
	"for i in {1..10}; do echo $((i*i)); done",
	"for i in $(seq 1 5); do echo $((i+1)); done",
	"total=0; for n in 10 20 30; do ((total+=n)); done; echo $total",
	"let c=1+2; echo $c",
	"n=5; [[ $n -gt 3 ]] && echo yes",
	"n=$(wc -l < /etc/hosts); echo $((n+1))",
	"n=$(cat /etc/hosts | wc -l); echo $((n*2))",
	"n=$(grep -c root /etc/passwd); echo $((n+1))",
	"n=$(ps aux | grep -c nginx); [[ $n -gt 1 ]] && echo running",
	"n=$(grep -c x /etc/hosts || echo 0); echo $((n))",
	"now=$(date +%s); start=$(date -d yesterday +%s); echo $((now-start))",
	"echo $(( $(date +%s) - $(stat -c %Y /etc/hosts) ))",
	"echo $(( $(nproc) * 2 ))",
	"u=$(id -u); [[ $u -eq 0 ]] && echo root",
	"t=$(cat /sys/class/thermal/thermal_zone0/temp | tr -dc 0-9); echo $((t/1000))",
	"s=hello; echo ${#s} $(( ${#s} + 1 ))",
	"s=hello; echo ${s:1:3}",
	"a=(x y z); echo ${a[0]} ${a[1]} ${#a[@]}",
	"a=(x y z); for i in 0 1 2; do echo ${a[$i]}; done",
	"a=(x y z); echo \"${a[@]:1}\" \"${!a[@]}\"",
	"false; echo $(($?+1)); echo $(($#+$$))",
	"[[ $? -eq 0 ]] && echo ok",
	"echo $((RANDOM % 10)) $((SECONDS / 60))",
	"FOO=bar; echo \"$FOO\"",
	"declare -p HOME",
	"declare -a list; echo ok",
	"f(){ local n=2; echo $((n*2)); }; f",
	"[ -v HOME ] && echo set",
	"[[ -v HOME ]] && echo set",
	"v=$(cat /etc/hostname); [[ $v == web* ]] && echo web",
	"n=$(cat /proc/loadavg); [ \"${n%% *}\" != 0 ] && echo busy",
	"arr=(a b c); for i in \"${!arr[@]}\"; do echo \"$i ${arr[$i]}\"; done",
];

describe("what a variable may hold or change", () => {
	it.each(NOT_READS)("is not a read: %j", (command) => {
		expect(classOf(command)).not.toBe("read");
	});

	it.each(EVERYDAY)("an everyday read stays a read: %j", (command) => {
		expect(classOf(command)).toBe("read");
	});

	it.each(UNUSUAL)("an unusual spelling is not a read: %j", (command) => {
		expect(classOf(command)).not.toBe("read");
	});
});
