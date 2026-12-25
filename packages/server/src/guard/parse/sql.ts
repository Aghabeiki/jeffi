export type SqlClient = "psql" | "mysql" | "mariadb" | "sqlite3" | "duckdb";

type Token = { text: string; end?: number };
const MAX_SQL_LENGTH = 256 * 1024;
const MAX_SQL_DEPTH = 64;

/** Tokenize once; quoted text never contributes keywords or statement delimiters. */
function tokenize(sql: string, client: SqlClient): Token[] | undefined {
  if (sql.length > MAX_SQL_LENGTH) return undefined;
  const mysql = client === "mysql" || client === "mariadb";
  const postgres = client === "psql" || client === "duckdb";
  const tokens: Token[] = [];
  const groups: Token[] = [];
  const dollarTag = /\$(?:[a-zA-Z_\u0080-\uFFFF][a-zA-Z_\d\u0080-\uFFFF]*)?\$/y;
  const word = /[a-zA-Z_\d\u0080-\uFFFF][a-zA-Z_\d$\u0080-\uFFFF]*/y;
  for (let i = 0; i < sql.length;) {
    const c = sql[i]!;
    const next = sql[i + 1];
    if (/\s/.test(c)) { i++; continue; }
    if ((c === "-" && next === "-" && (!mysql || !sql[i + 2] || /[\s\x00-\x1f]/.test(sql[i + 2]!))) || (mysql && c === "#")) {
      while (i < sql.length && sql[i] !== "\n" && sql[i] !== "\r") i++;
      continue;
    }
    if (c === "/" && next === "*") {
      // MySQL executable comments are code, not comments.
      if (mysql && (sql[i + 2] === "!" || sql.slice(i + 2, i + 4).toUpperCase() === "M!")) return undefined;
      i += 2;
      let layers = 1;
      while (layers && i < sql.length) {
        if (sql[i] === "*" && sql[i + 1] === "/") { layers--; i += 2; }
        else if (postgres && sql[i] === "/" && sql[i + 1] === "*") { layers++; i += 2; }
        else i++;
      }
      if (layers) return undefined;
      continue;
    }
    if (postgres && c === "$") {
      dollarTag.lastIndex = i;
      const tag = dollarTag.exec(sql)?.[0];
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        if (end < 0) return undefined;
        tokens.push({ text: "<quoted>" });
        i = end + tag.length;
        continue;
      }
    }
    const escapedString = postgres && /^[eE]$/.test(c) && next === "'";
    if (escapedString || c === "'" || c === '"' || c === "`" || (c === "[" && client === "sqlite3")) {
      const quote = escapedString ? sql[++i] : c === "[" ? "]" : c;
      const backslashes = escapedString || (mysql && quote !== "`");
      i++;
      let closed = false;
      while (i < sql.length) {
        const current = sql[i++];
        if (backslashes && current === "\\") { i++; continue; }
        if (current !== quote) continue;
        if (quote !== "]" && sql[i] === quote) { i++; continue; }
        closed = true;
        break;
      }
      if (!closed) return undefined;
      tokens.push({ text: "<quoted>" });
      continue;
    }
    word.lastIndex = i;
    const spelling = word.exec(sql)?.[0];
    if (spelling) {
      tokens.push({ text: spelling.toUpperCase() });
      i += spelling.length;
      continue;
    }
    if (c === "\\" || c === "\0") return undefined; // client meta commands / malformed input
    const token: Token = { text: c };
    if (c === "(") {
      if (groups.length >= MAX_SQL_DEPTH) return undefined;
      groups.push(token);
    } else if (c === ")") {
      const open = groups.pop();
      if (!open) return undefined;
      open.end = tokens.length;
    }
    tokens.push(token);
    i++;
  }
  return groups.length ? undefined : tokens;
}

/** Every word that stands before `(`: the functions a query calls, and the keywords that take a list. A quoted name is `<quoted>`. */
export function calledNames(sql: string, client: SqlClient): string[] {
  const tokens = tokenize(sql, client) ?? [];
  return tokens.flatMap((token, i) => (tokens[i + 1]?.text === "(" && /^[<A-Z_\u0080-\uFFFF]/.test(token.text) && token.text !== "<" ? [token.text] : []));
}

/** Destructive operation, null for none, or undefined if the query could not be inspected. */
export function destructiveSql(sql: string, client: SqlClient = "psql"): string | null | undefined {
  if (client === "sqlite3" || client === "duckdb") {
    const input = sql.trim();
    if (/^\.(?:tables|schema|databases|indexes|version)\b[^\r\n;]*$/i.test(input)) return null;
    if (input.startsWith(".")) return undefined;
  }
  const tokens = tokenize(sql, client);
  if (!tokens) return undefined;
  const text = (i: number) => tokens[i]?.text;
  const after = (i: number) => (tokens[i]?.end ?? i) + 1;
  const inspect = (start: number, limit: number): string | null | undefined => {
    let i = start;
    if (text(i) === "EXPLAIN") {
      i++;
      let executes = false;
      if (text(i) === "(") {
        const end = tokens[i]!.end!;
        for (let option = i + 1; option < end; option = after(option)) {
          if (text(option) === "ANALYZE" || text(option) === "ANALYSE")
            executes = !["FALSE", "OFF", "0"].includes(text(option + 1) ?? "");
        }
        i = end + 1;
      } else {
        while (["ANALYZE", "ANALYSE", "VERBOSE"].includes(text(i) ?? "")) {
          if (text(i) !== "VERBOSE") executes = true;
          i++;
        }
        if (executes && text(i) === "FORMAT" && text(i + 1) === "=") i += 3;
      }
      if (!executes) return null;
      if (i >= limit) return undefined;
    }
    if (text(i) === "WITH") {
      i++;
      if (text(i) === "RECURSIVE") i++;
      for (;;) {
        if (!/^(?:[A-Z_\u0080-\uFFFF][\w$\u0080-\uFFFF]*|<quoted>)$/.test(text(i) ?? "")) return undefined;
        i++; // CTE name
        if (text(i) === "(") i = after(i); // optional column names
        if (text(i++) !== "AS") return undefined;
        if (text(i) === "NOT" && text(i + 1) === "MATERIALIZED") i += 2;
        else if (text(i) === "MATERIALIZED") i++;
        if (text(i) !== "(" || after(i) > limit) return undefined;
        const nested = inspect(i + 1, tokens[i]!.end!);
        if (nested !== null) return nested;
        i = after(i);
        if (i >= limit || text(i) === "SEARCH" || text(i) === "CYCLE") return undefined;
        if (text(i) !== ",") break;
        i++;
      }
    }
    const verb = text(i);
    if (verb === "DROP" || verb === "TRUNCATE") return verb;
    if (verb === "ALTER" && text(i + 1) === "TABLE") {
      for (let j = i + 2; j < limit; j = after(j)) if (text(j) === "DROP") return "ALTER TABLE … DROP";
    }
    if (verb === "DELETE" || verb === "UPDATE") {
      for (let j = i + 1; j < limit && text(j) !== "RETURNING"; j = after(j))
        if (text(j) === "WHERE") return null;
      return `${verb} without WHERE`;
    }
    if (verb === "DELIMITER" || verb === "SOURCE" || verb === ".") return undefined;
    return null;
  };
  for (let start = 0; start < tokens.length;) {
    let end = start;
    while (end < tokens.length && text(end) !== ";") end = after(end);
    const hit = inspect(start, end);
    if (hit !== null) return hit;
    start = end + 1;
  }
  return null;
}
