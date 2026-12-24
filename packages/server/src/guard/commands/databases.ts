import { wordText } from "../parse/ast.ts";
import { literalArg, optionTable, parseOptions } from "../parse/argv.ts";
import { destructiveSql, type SqlClient } from "../parse/sql.ts";
import { type Finding } from "../paths.ts";
import type { Handler } from "./spec.ts";
import { F, HINT, findSub, hasExact, operands } from "./spec.ts";

const PSQL_OPTIONS = optionTable({
	short: "abeElqsS1XAHtxz0wWV?",
	long: "echo-all echo-errors echo-queries echo-hidden list quiet single-step single-line single-transaction no-psqlrc no-align html tuples-only expanded field-separator-zero record-separator-zero no-password password version csv no-readline",
	valued: ["c command", "d dbname", "f file", "v set", "variable", "L log-file", "o output", "P pset", "F field-separator", "R record-separator", "T table-attr", "h host", "p port", "U username"],
	attached: ["help"],
});
const MYSQL_OPTIONS = optionTable({
	short: "ABCEGHLNQRUnqrstvVwX", long: "batch binary-mode column-names comments compress force html line-numbers no-auto-rehash raw safe-updates silent skip-column-names skip-comments skip-line-numbers table unbuffered verbose version vertical xml i-am-a-dummy no-defaults print-defaults",
	valued: ["e execute", "D database", "h host", "P port", "S socket", "u user", "character-sets-dir", "connect-timeout", "default-character-set", "defaults-file", "defaults-extra-file", "login-path", "protocol", "ssl-mode", "ssl-ca", "ssl-cert", "ssl-key", "init-command", "max-allowed-packet", "net-buffer-length", "pager", "prompt", "tee"],
	attached: ["p password", "help"],
});
const SQLITE_OPTIONS = optionTable({
	long: "ascii bail batch box column csv echo header noheader html interactive json line list markdown quote readonly safe stats table version tabs nofollow memtrace",
	valued: ["cmd", "init", "separator", "newline", "nullvalue", "vfs", "mmap", "lookaside", "maxsize", "pagecache", "heap"],
});
const READ_SQL = /^\s*(?:SELECT|SHOW|EXPLAIN|DESCRIBE|DESC|VALUES|TABLE|WITH|\\[dlz?]|\\conninfo|\\timing|\\x|\\echo|\\q|\.tables|\.schema|\.databases|\.indexes|\.version|PRAGMA\s+\w+\s*(?:;|$)|STATUS|HELP|USE|SET\s+(?:SESSION\s+)?(?:search_path|statement_timeout|lock_timeout|TRANSACTION\s+READ\s+ONLY|application_name)|BEGIN\s+(?:TRANSACTION\s+)?READ\s+ONLY|COMMIT|ROLLBACK)\b/i;
const WRITE_DANGER = /\b(?:INTO\s+OUTFILE|INTO\s+DUMPFILE|COPY\b[\s\S]*\b(?:TO|FROM)\s+PROGRAM|pg_read_file|pg_ls_dir|pg_read_binary_file|lo_import|lo_export|LOAD_FILE|LOAD\s+DATA|nextval|setval|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|set_config|dblink|ATTACH|\\!|\\o|\\w|\\copy|\\i|\\ir|\\g\s*\|)/i;

function classifySql(text: string, client: SqlClient, label: string): Finding {
	const hit = destructiveSql(text, client);
	if (hit === undefined && !/^\s*\\[a-z?]/i.test(text)) return F("unknown", "sql.unparsed", `The SQL given to \`${label}\` could not be inspected.`, "Send plain SQL without client meta-commands.");
	if (hit) return F("destructive", "sql.destructive", `\`${label}\` runs \`${hit}\`, which deletes data or schema.`, "Read with SELECT, or change rows with an exact WHERE clause; ask the owner for drops and full-table deletes.");
	if (WRITE_DANGER.test(text)) return F("write", "sql.side-effect", `The SQL given to \`${label}\` reads or writes server files, runs programs or changes server state.`, HINT.write);
	const statements = text.split(";").map((s) => s.trim()).filter(Boolean);
	if (statements.length && statements.every((s) => READ_SQL.test(s) && !/\b(?:INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|LOCK|VACUUM|REINDEX|CLUSTER|CALL|DO|REFRESH|COPY)\b/i.test(s.replace(/'(?:[^']|'')*'/g, "''")))) {
		return F("read", "sql.read", `\`${label}\` only runs read queries.`);
	}
	return F("write", "sql.write", `\`${label}\` changes data or schema.`, HINT.write);
}

export const sqlClient = (client: SqlClient): Handler => (c) => {
	const options = client === "psql" ? PSQL_OPTIONS : client === "sqlite3" || client === "duckdb" ? SQLITE_OPTIONS : MYSQL_OPTIONS;
	const words = client === "sqlite3" || client === "duckdb" ? c.words.map((w) => w) : c.words;
	const parsed = parseOptions(words, options, { prefixes: client === "psql", dynamicOperands: true, dynamicAttached: true });
	const label = c.name;
	if (parsed.kind === "uncertain") return F("unknown", "bash.unknown-option", `Cannot read the \`${label}\` options at \`${wordText(parsed.word)}\`.`, "Use standard client options.");
	if (client === "psql" && (parsed.flags.has("list") || parsed.flags.has("l"))) return F("read", "sql.list", "`psql -l` only lists databases.");
	if (parsed.flags.has("version") || parsed.flags.has("help")) return F("read", "sql.version", `\`${label}\` only prints version or help.`);
	const commands = [...(parsed.values.get(client === "psql" ? "command" : client === "mysql" || client === "mariadb" ? "execute" : "cmd") ?? [])];
	if (client === "sqlite3" || client === "duckdb") commands.push(...parsed.operands.slice(1));
	const findings: Finding[] = [];
	if (parsed.values.has("file") || parsed.values.has("init")) return F("unknown", "sql.file", `\`${label} -f\` runs a SQL file the guard cannot read.`, "Show the file with cat first, then pass the statements with -c.");
	if (parsed.values.has("output") || parsed.values.has("log-file") || parsed.values.has("tee")) findings.push(F("write", "sql.output-file", `\`${label}\` writes query output to a file.`));
	const texts: string[] = [];
	for (const w of commands) {
		const t = literalArg(w);
		if (t === null) return [...findings, F("dynamic", "sql.dynamic", `The SQL given to \`${label}\` is expanded at run time.`, "Pass the SQL as a literal single-quoted string.")];
		texts.push(t);
	}
	if (!commands.length) {
		const s = c.stdin;
		if (s.kind === "heredoc") {
			if (s.text === null) return [...findings, F("dynamic", "sql.dynamic", `The SQL fed to \`${label}\` contains shell expansions.`, "Quote the heredoc delimiter (<<'SQL').")];
			texts.push(s.text);
		} else if (s.kind === "pipe") return [...findings, F("dynamic", "sql.piped", `\`${label}\` runs SQL produced by another command.`, "Pass the SQL literally with -c.")];
		else if (s.kind === "file") return [...findings, F("unknown", "sql.file", `\`${label}\` runs SQL from a file the guard cannot read.`, "Show the file, then pass the statements with -c.")];
		else return [...findings, F("unknown", "sql.interactive", `\`${label}\` without a query starts an interactive session.`, "Pass the query with -c / -e.")];
	}
	findings.push(...texts.map((t) => classifySql(t, client, label)));
	return findings;
};

const REDIS_READ = /^(?:GET|MGET|KEYS|SCAN|SSCAN|HSCAN|ZSCAN|INFO|TTL|PTTL|TYPE|EXISTS|STRLEN|HGET|HMGET|HGETALL|HKEYS|HVALS|HLEN|HEXISTS|LRANGE|LLEN|LINDEX|SMEMBERS|SCARD|SISMEMBER|ZRANGE|ZRANGEBYSCORE|ZREVRANGE|ZCARD|ZSCORE|ZCOUNT|ZRANK|PING|ECHO|DBSIZE|TIME|LASTSAVE|ROLE|MEMORY|OBJECT|SLOWLOG|LATENCY|CLUSTER|COMMAND|XRANGE|XREVRANGE|XLEN|XINFO|XPENDING|PUBSUB|DUMP|RANDOMKEY|LOLWUT|GETRANGE|BITCOUNT|PFCOUNT|GEOPOS|GEODIST|SRANDMEMBER)$/i;
export const redisCli: Handler = (c) => {
	const findSubIdx = findSub(c.lits, 0, { valued: "-h -p -s -a -u -n -r -i -d -D --user --pass --askpass --sni --cacert --cacertdir --cert --key --tls-ciphers --tls-ciphersuites --pattern --count --quoted-pattern --memkeys-samples --eval --functions-rdb --rdb --replica --pipe-timeout", flags: "--tls --insecure --raw --no-raw --csv --json --quoted-json --show-pushes --verbose --version --help -c -e -x -3 -2 --no-auth-warning --stat --latency --latency-history --latency-dist --lru-test --bigkeys --memkeys --hotkeys --scan --intrinsic-latency --cluster --pipe" });
	if (findSubIdx.problem) return findSubIdx.problem;
	if (hasExact(c.lits, "--eval")) return F("dynamic", "redis.eval", "`redis-cli --eval` runs a Lua script.", "Run plain commands.");
	if (hasExact(c.lits, "--pipe", "--rdb", "--functions-rdb")) return F("write", "redis.bulk", "This redis-cli mode writes bulk data or a dump file.", HINT.write);
	const sub = findSubIdx.sub;
	if (sub === null) {
		if (hasExact(c.lits, "--stat", "--latency", "--latency-history", "--latency-dist", "--bigkeys", "--memkeys", "--hotkeys", "--scan", "--version", "--help", "--intrinsic-latency")) return F("read", "redis.stats", "This redis-cli mode only reads.");
		return c.stdin.kind === "tty" ? F("unknown", "redis.interactive", "`redis-cli` without a command starts an interactive session.", "Pass the command as arguments.") : F("dynamic", "redis.piped", "redis-cli reads commands from input.", "Pass the command as arguments.");
	}
	const cmd = sub.toUpperCase();
	const next = (c.lits[findSubIdx.i + 1] ?? "").toUpperCase();
	if (/^(?:FLUSHALL|FLUSHDB|SHUTDOWN|DEBUG|SWAPDB|FAILOVER|REPLICAOF|SLAVEOF)$/.test(cmd) || (cmd === "CLUSTER" && /^(?:RESET|FORGET|FAILOVER|DELSLOTS|FLUSHSLOTS)$/.test(next)) || (cmd === "CONFIG" && next === "RESETSTAT")) return F("destructive", `redis.${cmd.toLowerCase()}`, `\`redis-cli ${sub}\` deletes data or changes the server's role.`, "Delete exact keys only, or ask the owner.");
	if (cmd === "CONFIG" && next === "GET" || cmd === "CLIENT" && /^(?:LIST|INFO|GETNAME|ID)$/.test(next) || cmd === "ACL" && /^(?:LIST|WHOAMI|USERS|CAT|LOG)$/.test(next) || cmd === "MODULE" && next === "LIST" || cmd === "FUNCTION" && next === "LIST" || cmd === "SCRIPT" && next === "EXISTS") return F("read", `redis.${cmd.toLowerCase()}`, `\`redis-cli ${sub} ${next}\` only reads.`);
	if (cmd === "EVAL" || cmd === "EVALSHA" || cmd === "FCALL") return F("dynamic", "redis.eval", "Redis scripts can change anything.", "Run plain commands.");
	if (REDIS_READ.test(cmd) && cmd !== "CLUSTER" && cmd !== "MEMORY" || cmd === "MEMORY" && /^(?:USAGE|STATS|DOCTOR)$/.test(next) || cmd === "CLUSTER" && /^(?:INFO|NODES|SLOTS|SHARDS|MYID|COUNTKEYS|KEYSLOT)$/.test(next) || cmd === "MONITOR") return F("read", `redis.${cmd.toLowerCase()}`, `\`redis-cli ${sub}\` only reads.`);
	return F("write", `redis.${cmd.toLowerCase()}`, `\`redis-cli ${sub}\` changes data or server settings.`, HINT.write);
};

export const mysqladmin: Handler = (c) => {
	const ops = operands(c.lits).filter((v) => v !== null && !/^(?:root|localhost)$/.test(v)) as string[];
	if (ops.some((v) => /^(?:shutdown|drop)$/.test(v))) return F("destructive", "cmd.mysqladmin.drop", "`mysqladmin shutdown/drop` stops the server or drops a database.", HINT.destructive);
	if (ops.length && ops.every((v) => /^(?:status|extended-status|ping|version|variables|processlist|proc)$/.test(v))) return F("read", "cmd.mysqladmin.status", "This mysqladmin command only reads server status.");
	return F("write", "cmd.mysqladmin", "This mysqladmin command changes server state.", HINT.write);
};

