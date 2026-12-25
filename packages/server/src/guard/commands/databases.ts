import { wordText } from "../parse/ast.ts";
import { literalArg, optionTable, parseOptions } from "../parse/argv.ts";
import { calledNames, destructiveSql, type SqlClient } from "../parse/sql.ts";
import { type Finding } from "../paths.ts";
import type { Handler } from "./spec.ts";
import { F, HINT, findSub, hasExact, isListed, operandsOf, readWith } from "./spec.ts";
import { HANDLER_READS, READ_VERBS, SQL_CALLS } from "./tables.ts";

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
const READ_SQL = /^\s*(?:SELECT|SHOW|EXPLAIN|DESCRIBE|DESC|VALUES|TABLE|WITH|\\(?:d[a-zA-Z+]*|l\+?|z|conninfo|timing|x|q)(?:\s+[\w.*]+)?\s*$|\\echo(?:\s+[\w ]+)?\s*$|\.tables|\.schema|\.databases|\.indexes|\.version|PRAGMA\s+(?:table_info|table_xinfo|index_list|index_info|foreign_key_list)\s*\(\s*\w+\s*\)\s*$|PRAGMA\s+(?:database_list|table_list|journal_mode|user_version|schema_version|page_count|page_size|freelist_count|integrity_check|quick_check|foreign_key_check|compile_options|encoding)\s*$|STATUS|HELP|USE|SET\s+(?:SESSION\s+)?(?:search_path|statement_timeout|lock_timeout|TRANSACTION\s+READ\s+ONLY|application_name)|BEGIN\s+(?:TRANSACTION\s+)?READ\s+ONLY|COMMIT|ROLLBACK)(?!\w)/i;
/** Tables and statements that hold passwords or their hashes. */
const SECRET_SQL = /\b(?:pg_shadow|pg_authid|pg_user_mappings?|pg_subscription|pg_file_settings|primary_conninfo|slave_master_info|SHOW\s+(?:ALL|CREATE\s+USER|GRANTS)|USE\s+[`"]?mysql)\b|\bmysql[`"]?\s*\.\s*[`"]?user\b/i;
/** A line a client reads as its own command, not as SQL. */
const CLIENT_LINE = /\n\s*(?:\.|\\|(?:system|source|pager|tee|edit|connect|delimiter|nopager|notee)\b)/i;
const WRITE_DANGER = /\b(?:INTO\s+OUTFILE|INTO\s+DUMPFILE|COPY\b[\s\S]*\b(?:TO|FROM)\s+PROGRAM|fsdir|zipfile|pg_read_file|pg_ls_dir|pg_read_binary_file|lo_import|lo_export|LOAD_FILE|LOAD\s+DATA|nextval|setval|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|set_config|dblink|ATTACH|\\!|\\o|\\w|\\copy|\\i|\\ir|\\g\s*\|)/i;

function classifySql(sql: string, client: SqlClient, label: string): Finding {
	// `\G` ends a statement in the MySQL client.
	const text = client === "mysql" || client === "mariadb" ? sql.replace(/\\G(?=\s*(?:;|$))/g, ";") : sql;
	if (SECRET_SQL.test(text)) return F("unknown", "sql.secret-read", `\`${label}\` reads passwords or password hashes.`, "Select other tables, or ask the owner.");
	const hit = destructiveSql(text, client);
	if (hit === undefined && !/^\s*\\[a-z?]/i.test(text)) return F("unknown", "sql.unparsed", `The SQL given to \`${label}\` could not be inspected.`, "Send plain SQL without client meta-commands.");
	if (hit) return F("destructive", "sql.destructive", `\`${label}\` runs \`${hit}\`, which deletes data or schema.`, "Read with SELECT, or change rows with an exact WHERE clause; ask the owner for drops and full-table deletes.");
	if (WRITE_DANGER.test(text)) return F("write", "sql.side-effect", `The SQL given to \`${label}\` reads or writes server files, runs programs or changes server state.`, HINT.write);
	const statements = text.split(";").map((s) => s.trim()).filter(Boolean);
	if (statements.length && !CLIENT_LINE.test(text) && !(text.includes("\\") && text.includes("`")) && statements.every((s) => READ_SQL.test(s) && !/\b(?:INTO|INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|LOCK|VACUUM|REINDEX|CLUSTER|CALL|DO|REFRESH|COPY)\b/i.test(s.replace(/'(?:[^']|'')*'/g, "''")))) {
		const unknownCall = calledNames(text, client).find((name) => !SQL_CALLS.has(name));
		if (unknownCall) return F("write", "sql.function", `The SQL given to \`${label}\` calls \`${unknownCall.toLowerCase()}\`, which is not a function the guard knows as harmless.`, "Select the columns, or use `count`, `sum`, `min` or `max`.");
		return F("read", "sql.read", `\`${label}\` only runs read queries.`);
	}
	return F("write", "sql.write", `\`${label}\` changes data or schema.`, HINT.write);
}

export const sqlClient = (client: SqlClient): Handler => (c) => {
	const options = client === "psql" ? PSQL_OPTIONS : client === "sqlite3" || client === "duckdb" ? SQLITE_OPTIONS : MYSQL_OPTIONS;
	const parsed = parseOptions(c.words, options, { prefixes: client === "psql", dynamicOperands: true, dynamicAttached: true });
	const label = c.name;
	if (parsed.kind === "uncertain") return F("unknown", "bash.unknown-option", `Cannot read the \`${label}\` options at \`${wordText(parsed.word)}\`.`, "Use standard client options.");
	if (client === "psql" && (parsed.flags.has("list") || parsed.flags.has("l"))) return F("read", "sql.list", "`psql -l` only lists databases.");
	// Only alone: `sqlite3 db --cmd '…' --version` runs the command first.
	if (c.lits.length === 1 && (parsed.flags.has("version") || parsed.flags.has("help"))) return F("read", "sql.version", `\`${label}\` only prints version or help.`);
	const commands = [...(parsed.values.get(client === "psql" ? "command" : client === "mysql" || client === "mariadb" ? "execute" : "cmd") ?? [])];
	if (client === "sqlite3" || client === "duckdb") commands.push(...parsed.operands.slice(1));
	const findings: Finding[] = [];
	const database = literalArg(parsed.values.get("database")?.at(-1) ?? parsed.values.get("D")?.at(-1) ?? parsed.operands[0]);
	if ((client === "mysql" || client === "mariadb") && database === "mysql") return F("unknown", "sql.secret-read", `The \`mysql\` database holds password hashes.`, "Name an application database.");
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

export const redisCli: Handler = (c) => {
	const findSubIdx = findSub(c.lits, 0, { valued: "-h -p -s -a -u -n -r -i -d -D --user --pass --askpass --sni --cacert --cacertdir --cert --key --tls-ciphers --tls-ciphersuites --pattern --count --quoted-pattern --memkeys-samples --eval --functions-rdb --rdb --replica --pipe-timeout", flags: "--tls --insecure --raw --no-raw --csv --json --quoted-json --show-pushes --verbose --version --help -c -e -x -3 -2 --no-auth-warning --stat --latency --latency-history --latency-dist --lru-test --bigkeys --memkeys --hotkeys --scan --intrinsic-latency --cluster --pipe" });
	if (findSubIdx.problem) return findSubIdx.problem;
	if (hasExact(c.lits, "--eval")) return F("dynamic", "redis.eval", "`redis-cli --eval` runs a Lua script.", "Run plain commands.");
	if (hasExact(c.lits, "--pipe", "--rdb", "--functions-rdb", "--cluster", "--replica", "--lru-test")) return F("write", "redis.bulk", "This redis-cli mode writes data, a file or the cluster.", HINT.write);
	// The options before the command are redis-cli's; what follows belongs to the command.
	const own = (result: Finding) => readWith(c.words.slice(0, findSubIdx.i), HANDLER_READS["redis-cli"], c.name, result);
	const sub = findSubIdx.sub;
	if (sub === null) {
		if (hasExact(c.lits, "--stat", "--latency", "--latency-history", "--latency-dist", "--bigkeys", "--memkeys", "--hotkeys", "--scan", "--version", "--help", "--intrinsic-latency")) return own(F("read", "redis.stats", "This redis-cli mode only reads."));
		return c.stdin.kind === "tty" ? F("unknown", "redis.interactive", "`redis-cli` without a command starts an interactive session.", "Pass the command as arguments.") : F("dynamic", "redis.piped", "redis-cli reads commands from input.", "Pass the command as arguments.");
	}
	const cmd = sub.toUpperCase();
	const next = (c.lits[findSubIdx.i + 1] ?? "").toUpperCase();
	if (/^(?:FLUSHALL|FLUSHDB|SHUTDOWN|DEBUG|SWAPDB|FAILOVER|REPLICAOF|SLAVEOF)$/.test(cmd) || (cmd === "CLUSTER" && /^(?:RESET|FORGET|FAILOVER|DELSLOTS|FLUSHSLOTS)$/.test(next))) return F("destructive", `redis.${cmd.toLowerCase()}`, `\`redis-cli ${sub}\` deletes data or changes the server's role.`, "Delete exact keys only, or ask the owner.");
	if (cmd === "EVAL" || cmd === "EVALSHA" || cmd === "FCALL") return F("dynamic", "redis.eval", "Redis scripts can change anything.", "Run plain commands.");
	// One plain name: a second one, or a pattern, can match `requirepass`.
	const names = c.lits.slice(findSubIdx.i + 2);
	if (cmd === "CONFIG" && next === "GET" && (names.length !== 1 || /pass|auth|[*?[]/i.test(names[0] ?? "*"))) return F("unknown", "redis.secret-read", "`CONFIG GET` can print the server's passwords.", "Name one setting, such as `CONFIG GET maxmemory`.");
	if (cmd === "ACL" && (next === "LIST" || next === "GETUSER")) return F("unknown", "redis.secret-read", `\`ACL ${next}\` prints password hashes.`, "Use `ACL USERS`.");
	const words = c.lits.slice(findSubIdx.i).map((v, i) => (i < 2 ? (v?.toUpperCase() ?? null) : v));
	if (isListed(READ_VERBS["redis-cli"], words)) return own(F("read", `redis.${cmd.toLowerCase()}`, `\`redis-cli ${sub}\` only reads.`));
	return F("write", `redis.${cmd.toLowerCase()}`, `\`redis-cli ${sub}\` changes data or server settings.`, HINT.write);
};

export const mysqladmin: Handler = (c) => {
	const ops = operandsOf(c.words, HANDLER_READS.mysqladmin!);
	if (ops.some((v) => v === "shutdown" || v === "drop")) return F("destructive", "cmd.mysqladmin.drop", "`mysqladmin shutdown/drop` stops the server or drops a database.", HINT.destructive);
	if (ops.length && ops.every((v) => isListed(READ_VERBS.mysqladmin, [v]))) return F("read", "cmd.mysqladmin.status", "This mysqladmin command only reads server status.");
	return F("write", "cmd.mysqladmin", "This mysqladmin command changes server state.", HINT.write);
};
