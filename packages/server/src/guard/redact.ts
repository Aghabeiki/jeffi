// Secret masking. Also covered: PGP private key blocks, JWTs and a
// few more token prefixes (Vault, npm, Google, Stripe, Slack webhooks), plus a JSON walker for audit records.
import type { Json } from "@jeffi/shared/protocol";

export const REDACTED = "[REDACTED]";

const CREDENTIAL_NAMES = /^(?:auth|authorization|bearer|cookies?|key|pass|psks?|session|sid|rediscli auth|requirepass|masterauth)$/;
const CREDENTIAL_SUFFIX = /(?:pass(?:word|wd|phrase)|(?:access|api|auth|preshared|private|secret)key)s?$/;
const KEY_QUALIFIERS = /^(?:access|api|app|auth|client|encryption|license|master|preshared|private|signing|ssh|stripe)$/;
// `SMTP_PASS`, `MYSQL_PWD`, `WIFI_PSK`: short words that count only as the last part of a longer name.
const LAST_PART = /^(?:pass|pwds?|pw|psks?)$/;
// Before such a word it is not a password: a folder (`OLD_PWD`), a count of passes, a filter, nginx's `proxy_pass`.
const NOT_A_PASSWORD = /^(?:old|orig|init|first|second|final|single|one|two|multi|low|high|band|all|tests?|proxy)$/;
// The same words written without a separator. A list, so that `bypass`, `compass` and `OLDPWD` stay readable.
const GLUED_PASSWORD = /^(?:db|root|user|admin|smtp|mail|mysql|redis|pg|ftp|mqtt|wifi|ldap|sudo|rpc)(?:pass|pwd|pw)$/;
const TOKEN_COUNT_PREFIXES = /^(?:max|input|output|total|context)$/;

const nameWords = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
  .toLowerCase().split(/[\s._-]+/);

/** Recognize credential words and unambiguous glued suffixes, not every name containing `key`. */
export function isCredentialName(name: string): boolean {
  return namesCredential(name, false) || namesItsTextOnly(name);
}

/**
 * `credentials` as the last word of a name: a text, or a list of texts, under it is a secret. An object under it is a
 * group of settings, where the names inside decide. `credential` alone says which one is meant: the host tools take the
 * name of a vault item under it.
 */
export function namesItsTextOnly(name: string): boolean {
  const words = nameWords(name);
  return /^credentials?$/.test(words.at(-1)!) && words.join(" ") !== "credential" && !namesCredential(name, false);
}

/** `countable`: the word `tokens` alone does not make the name a credential. */
function namesCredential(name: string, countable: boolean): boolean {
  const parts = nameWords(name);
  // The variable `sshpass -e` reads; the lower-case word is the program.
  if (name === "SSHPASS") return true;
  if (parts.includes("snmp") && parts.includes("community")) return true;
  const last = parts.at(-1)!;
  if (GLUED_PASSWORD.test(last) || (LAST_PART.test(last) && parts.length > 1 && !NOT_A_PASSWORD.test(parts.at(-2)!))) return true;
  return CREDENTIAL_NAMES.test(parts.join(" ")) || parts.some((part, i) => {
    const previous = parts[i - 1] ?? "";
    return CREDENTIAL_SUFFIX.test(part) || part === "secret" || part === "secrets" ||
      (/^tokens?$/.test(part) && !(countable && part === "tokens") && !TOKEN_COUNT_PREFIXES.test(previous)) ||
      (/^keys?$/.test(part) && KEY_QUALIFIERS.test(previous));
  });
}

// The words that may stand beside `tokens` in the name of a count. Any other word makes it a credential (`recovery_tokens`).
const COUNT_WORDS: ReadonlySet<string> = new Set(("tokens ai daily total today used max min input output prompt completion cached cache reasoning thinking context limit budget " +
  "count remaining estimated average per day month run next left default keep recent part second").split(" "));
// These say what a count is of only beside a word for the cache: `write_tokens` alone is a key that may write.
const CACHE_WORDS = /^(?:read|write)$/;
// A count in text: digits alone, unquoted, up to a separator (or a quote that closes what holds them) or the end.
const COUNT_VALUE = /\d+(?=$|[\s,;&|)}\]<>]|["'](?:$|[\s,;&|)}\]<>]))/y;

// Unquoted, what is not a text.
const PLAIN_WORD = /(?:true|false|null|-?\d+(?:\.\d+)?)(?=$|[\s,;&|)}\]<>])/y;

/** For a credential name: whether only the word `tokens` makes it one, so a plain number under it is a count (`dailyAiTokens`). */
function namesTokenCount(name: string): boolean {
  const words = nameWords(name);
  const cache = words.includes("cache") || words.includes("cached");
  return !namesCredential(name, true) && words.every((word) => word === "" || COUNT_WORDS.has(word) || (cache && CACHE_WORDS.test(word)));
}

/** Whether a string or number is hidden for a name it stands under. */
export const hidesValue = (name: string, value: unknown) =>
  isCredentialName(name) && (namesItsTextOnly(name) ? typeof value === "string" : !(typeof value === "number" && namesTokenCount(name)));

const NAME = String.raw`[A-Za-z_][\w.-]*`;
const ASSIGNMENT = new RegExp(String.raw`(?<![\w.-])("${NAME}"|'${NAME}'|${NAME})([ \t]*[:=][ \t]*)`, "g");
// Both quote styles honour backslash escapes; every alternation branch starts with a distinct
// character class, so a failed match cannot backtrack quadratically (ReDoS-safe).
const QUOTED_VALUE = String.raw`"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'`;
const UNTERMINATED_VALUE = String.raw`"(?:\\[^\r\n]|[^"\\\r\n]|\\(?=\r?\n|\r|$))*(?=\r?\n|\r|$)|'(?:\\[^\r\n]|[^'\\\r\n]|\\(?=\r?\n|\r|$))*(?=\r?\n|\r|$)`;
const BRACKETED_VALUE = String.raw`\[[^\]\r\n]*\]`;
const assignmentValue = (unquoted: string) => new RegExp(String.raw`${QUOTED_VALUE}|${UNTERMINATED_VALUE}|${unquoted}`, "y");
const PLAIN_VALUE = String.raw`[^\s"'&,;|){}\]<>]+`;
const ASSIGNED_VALUE = assignmentValue(String.raw`${BRACKETED_VALUE}|${PLAIN_VALUE}`);
// Where no `]` is left on the line: looking for one from every `[` of a long line would be quadratic.
const UNBRACKETED_VALUE = assignmentValue(PLAIN_VALUE);
const SHELL_QUOTED = String.raw`"(?:[^"\\\r\n]|\\[^\r\n])*"|'[^'\r\n]*'`;
// A flag's value in brackets, with at most three more `[` inside: a pattern cannot know whether a `]` is left on the line.
const SHELL_BRACKETED = String.raw`\[(?:[^\[\]\r\n]*\[){0,3}[^\[\]\r\n]*\]`;
const SHELL_VALUE = String.raw`(?:${SHELL_QUOTED}|${SHELL_BRACKETED}|[^\s"';&|)\-][^\s"';&|)]*)`;
const PEM_MARKER = /-----(BEGIN|END)(?: ([A-Z0-9]+))? PRIVATE KEY-----/gi;

/** Nested or mismatched BEGIN/END types are ambiguous: scrub from the first BEGIN to the end of the text. */
function scrubPem(text: string): string {
  const stack: string[] = [];
  let out = "";
  let copied = 0;
  let blockStart = 0;
  for (const m of text.matchAll(PEM_MARKER)) {
    const type = (m[2] ?? "").toUpperCase();
    if (m[1]!.toUpperCase() === "BEGIN") {
      if (stack.length === 0) blockStart = m.index;
      stack.push(type);
    } else if (stack.length > 0) {
      if (stack.pop() !== type) return out + text.slice(copied, blockStart) + REDACTED;
      if (stack.length === 0) {
        out += text.slice(copied, blockStart) + REDACTED;
        copied = m.index + m[0].length;
      }
    }
  }
  return stack.length > 0 ? out + text.slice(copied, blockStart) + REDACTED : out + text.slice(copied);
}
const HEADER_SCHEME = /(?:bearer|basic|token|digest)[ \t]+/iy;
// The word after a scheme is the credential, except a next flag (`--token-type bearer --verbose`).
const AUTH_SCHEME = /\b(bearer)[ \t]+(?!--)[^\s"'\[\];&|()<>]+|\b(token)[ \t]+(?!--)[A-Za-z0-9._~+/=-]{8,}/gi;
// Bound scheme matching: retries on a long non-URL token must not be quadratic.
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]{0,63}:\/\/)([^\s/:@]*):([^\s@/]+)@/gi;
const TOKEN_PREFIX = /\b(?:(gh[pousr]_)[A-Za-z0-9]{16,}|(github_pat_)[A-Za-z0-9_]{20,}|(glpat-)[A-Za-z0-9_-]{16,}|(sk-(?:ant-|proj-|live-|test-)?)[A-Za-z0-9_-]{16,}|(tskey-(?:auth-|api-|client-)?)[A-Za-z0-9_-]{8,}|(xox[abposr]-)[A-Za-z0-9-]{8,}|(AKIA|ASIA)[0-9A-Z]{16})/g;

// A short option is a credential only in these commands, not inside a quoted argument. Their words end at `;&|()`.
const CREDENTIAL_COMMAND = /(^|[\s;&|(])(curl|mysql|mariadb|mysqldump|mysqladmin|sshpass|docker[ \t]+login|redis-cli)(?=[ \t])/g;
const COMMAND_ARGS = new RegExp(String.raw`(?:${SHELL_QUOTED}|[^"';&|()\r\n])*`, "y");
// Past an unclosed `"` every other one on its line is escaped, so unclosed too: none of them is read again.
const ARGS_PAST_UNCLOSED = /(?:'[^'\r\n]*'|[^"';&|()\r\n])*/y;
const shellOption = (head: string, gap = "") => new RegExp(String.raw`${SHELL_QUOTED}|(?<!\S)(${head})${gap}(${SHELL_VALUE})`, "g");
const CURL_USER = shellOption(String.raw`-u[ \t]*|--user(?:=|[ \t]+)`);
const PASSWORD_P = shellOption("-p", String.raw`[ \t]*`);
const REDIS_A = shellOption(String.raw`-a[ \t]+`);
// `--name=value` and `--name value`; the name says whether it is a credential. After a space, a word with a dash is the next flag.
const LONG_FLAG = new RegExp(String.raw`(?<![\w-])(--([A-Za-z][\w-]*)(?:=(?=[^\s;&|)])|[ \t]+(?=${SHELL_VALUE})))(?:${SHELL_QUOTED}|${SHELL_BRACKETED}|[^\s"';&|)]+)`, "g");
// Flags that take no value, so the word after them is not one.
const BARE_FLAG = /^no-|-stdin$/i;
// What a credential-named flag may take that is no secret, judged by the flag's name and the value's shape together.
// `sort --key 2,2n`: a field position. No key is that short.
const FIELD_POSITION = /^\d{1,3}(?:\.\d{1,3})?[bdfghiMnRrV]*(?:,\d{1,3}(?:\.\d{1,3})?[bdfghiMnRrV]*)?$/;
const COUNT_FLAG = /^(?:num|min|max)[_-]|[_-](?:count|limit|length|len|size|ttl|budget|timeout|days|seconds)$/i;
const COUNT = /^\d{1,9}[smhd]?$/;
// `--secret-name db-creds`: words only, since passwords mostly have digits or signs.
const LABEL_FLAG = /[_-](?:name|field|type)$/i;
const LABEL = /^[A-Za-z][A-Za-z_.-]{0,63}$/;
const FILE_FLAG = /[_-](?:file|path|dir)$/i;
const FILE_PATH = /^(?:~|\.{1,2})?\//;
// `--private-key /root/.ssh/id_rsa`. A base64 key may begin with `/`, so only well-known folders count here.
const KEY_FLAG = /(?:^|[_-])key$/i;
const KEY_PATH = /^(?:(?:~|\.{1,2})\/|\/(?:etc|run|var|home|root|opt|usr|srv|tmp|mnt|config|data|ssl|certs|share)\/)/;

function holdsNoSecret(flag: string, quoted: string): boolean {
  const value = quoted.replace(/^(["'])(.*)\1$/, "$2");
  return (flag === "key" && FIELD_POSITION.test(value)) ||
    (COUNT_FLAG.test(flag) && COUNT.test(value)) ||
    (LABEL_FLAG.test(flag) && LABEL.test(value)) ||
    (FILE_FLAG.test(flag) && FILE_PATH.test(value)) ||
    (KEY_FLAG.test(flag) && KEY_PATH.test(value));
}
const SUDO_STDIN = new RegExp(String.raw`(^|[\s;&|(])((?:echo[ \t]+(?:-n[ \t]+)?|printf[ \t]+${SHELL_VALUE}[ \t]+))${SHELL_VALUE}(?=[ \t]*\|[ \t]*sudo\b[^;&|\r\n]*?[ \t]-S(?=[ \t;&|\r\n]|$))`, "g");

/** A quoted value that itself contains a credential assignment is ambiguous: the quote may
 * have been opened by the first name and closed by the second, so what follows cannot be trusted. */
function swallowsAssignment(value: string): boolean {
  if (!/^["']/.test(value)) return false;
  for (const inner of value.slice(1).matchAll(ASSIGNMENT)) {
    if (isCredentialName(inner[1]!.replace(/^["']|["']$/g, ""))) return true;
  }
  return false;
}

const PLAIN_NUMBER = /-?\d+(?:\.\d+)?(?=\s*(?:[,\]]|$))/y;
/** The blanks a line begins with, and a diff's or a list's marker among them. */
const INDENT = /[ \t]*(?:[+-][ \t]*)?/y;
const BLANKS = /[ \t]*/y;
const BLANK_REST = /\r?(?:\n|$)/y;
/** Reading lists costs at most this much per character of a text; after that, a list takes all the rest of it. */
const LIST_WORK = 4;

/** Characters the hand-written scans of this module have read, so that a test can hold them to the length of a text. */
export const work = { scanned: 0 };

/** Where a bracketed list ends, and what it holds outside the objects in it. */
interface List { end: number; items: boolean; words: boolean }

/** A list being read. `cut` is where it ends if it is never closed. */
interface OpenList { at: number; list: boolean; indent: number; items: boolean; words: boolean; cut?: number }

/** The first `what` at or after a position, for positions that never go back. */
function finder(text: string, what: string): (from: number) => number {
  let found = -1;
  return (from) => {
    if (found < from && (found = text.indexOf(what, from)) < 0) found = text.length;
    return found;
  };
}

function listReader(text: string) {
  return {
    read: new Map<number, List>(),
    left: LIST_WORK * text.length,
    close: finder(text, "]"),
    comma: finder(text, ","),
    newline: finder(text, "\n"),
    lineEnd: finder(text, "\n"),
    lastClose: text.lastIndexOf("]"),
    lineStart: 0,
  };
}
type ListReader = ReturnType<typeof listReader>;

const matchLength = (pattern: RegExp, text: string, at: number): number => {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0].length ?? 0;
};

/** Past the quoted string that opens at `from`; `cut` when its line ends before it does. */
function quotedEnd(text: string, from: number): { end: number; cut: boolean } {
  for (let i = from + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === text[from]) return { end: i + 1, cut: false };
    else if (text[i] === "\n") return { end: i, cut: true };
  }
  return { end: text.length, cut: false };
}

/**
 * Reads the list that opens at `from` and records it and every list inside it, so that no text is read twice. A list that
 * is never closed ends before the first blank line or the first line indented no deeper than the one that opened it, and
 * at the end of a line that cuts a quoted item in it.
 */
function readLists(text: string, from: number, indent: number, reader: ListReader): void {
  const open: OpenList[] = [];
  // The open lists that have no such line yet, their indents never falling from first to last.
  const whole: OpenList[] = [];
  const close = (closed: number | undefined) => {
    const done = open.pop()!;
    if (!done.list) return;
    const ended = { end: closed ?? done.cut ?? text.length, items: done.items, words: done.words };
    reader.read.set(done.at, ended);
    const outer = open.at(-1);
    if (outer?.list) {
      outer.items ||= ended.items;
      outer.words ||= ended.words;
    }
  };
  const cutAt = (end: number, deeper: number) => {
    while (whole.length > 0 && whole.at(-1)!.indent >= deeper) whole.pop()!.cut = end;
  };
  let previous = "";
  let i = from;
  for (; i < text.length; i++) {
    const c = text[i]!;
    work.scanned++;
    if (--reader.left < 0) {
      for (const list of open) reader.read.set(list.at, { end: text.length, items: true, words: true });
      return;
    }
    if (c === "\n") {
      indent = matchLength(INDENT, text, i + 1);
      BLANK_REST.lastIndex = i + 1 + indent;
      cutAt(i, BLANK_REST.test(text) ? 0 : indent);
      // Past the last `]` nothing closes a list, so reading further changes nothing once all have their end.
      if (i > reader.lastClose && whole.length === 0) break;
    }
    if (/\s/.test(c)) continue;
    const top = open.at(-1);
    const starts = previous === "[" || previous === ",";
    if (top?.list && starts && !"[{],".includes(c)) {
      top.items = true;
      PLAIN_NUMBER.lastIndex = i;
      top.words ||= !PLAIN_NUMBER.test(text);
    }
    if (c === "[" || c === "{") {
      const entry: OpenList = { at: i, list: c === "[", indent, items: false, words: false };
      open.push(entry);
      if (entry.list) whole.push(entry);
    } else if (c === "]") {
      while (open.at(-1)?.list === false) close(undefined);
      if (whole.at(-1) === open.at(-1)) whole.pop();
      close(i + 1);
      if (open.length === 0) return;
    } else if (c === "}" && top?.list === false) close(undefined);
    else if ((c === '"' || c === "'") && (starts || previous === "{" || previous === ":")) {
      const quoted = quotedEnd(text, i);
      work.scanned += quoted.end - i;
      reader.left -= quoted.end - i;
      if (quoted.cut) {
        cutAt(quoted.end, 0);
        break;
      }
      i = quoted.end - 1;
    }
    previous = c;
  }
  while (open.length > 0) close(undefined);
}

/** Whether a `[` goes on past its line as a list does: an item, a comma or nothing follows it there. */
function goesOn(text: string, from: number, reader: ListReader): boolean {
  const next = from + 1 + matchLength(BLANKS, text, from + 1);
  return /^[\r\n"'#\d[{]/.test(text.charAt(next)) || reader.comma(next) < Math.min(reader.close(next), reader.newline(next));
}

/**
 * The list that is the value at `from`, if one is: all of it on one line, or over several. Over several lines, a list of
 * objects alone is left to their own names, and a list of numbers under the name of a count is a count.
 */
function listValue(text: string, from: number, name: string, reader: ListReader): { length: number; keep: boolean } | undefined {
  if (text[from] !== "[") return undefined;
  const newline = reader.newline(from);
  const open = goesOn(text, from, reader);
  if (!open && reader.close(from) >= newline) return undefined;
  if (!reader.read.has(from) && reader.left >= 0) {
    while (reader.lineEnd(reader.lineStart) < from) reader.lineStart = reader.lineEnd(reader.lineStart) + 1;
    readLists(text, from, matchLength(INDENT, text, reader.lineStart), reader);
  }
  const list = reader.read.get(from) ?? { end: text.length, items: true, words: true };
  const oneLine = text[list.end - 1] === "]" && list.end <= newline;
  if (!oneLine && !open) return undefined;
  const keep = namesItsTextOnly(name) ? !list.words : !oneLine && (!list.items || (!list.words && namesTokenCount(name)));
  return { length: list.end - from, keep };
}

function scrubAssignments(text: string): string {
  const reader = listReader(text);
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(ASSIGNMENT)) {
    const [head, name] = match;
    const key = name!.replace(/^["']|["']$/g, "");
    const start = match.index + head.length;
    // A name may stand in what was taken for the value before it (`"Wifi password:", "api_key": "x"`): its own value counts.
    if (start < cursor || !isCredentialName(key)) continue;
    PLAIN_WORD.lastIndex = start;
    if (PLAIN_WORD.test(text) && namesItsTextOnly(key)) continue;
    COUNT_VALUE.lastIndex = start;
    if (COUNT_VALUE.test(text) && namesTokenCount(key)) continue;
    const list = listValue(text, start, key, reader);
    if (list !== undefined) {
      if (list.keep) continue;
      out += text.slice(cursor, start) + REDACTED;
      cursor = start + list.length;
      continue;
    }
    const assignedValue = reader.close(start) < reader.newline(start) ? ASSIGNED_VALUE : UNBRACKETED_VALUE;
    HEADER_SCHEME.lastIndex = start;
    // A scheme word (Bearer, Basic, ...) never stands alone: the credential follows it, whatever the name.
    let scheme = HEADER_SCHEME.exec(text)?.[0] ?? "";
    assignedValue.lastIndex = start + scheme.length;
    let value = assignedValue.exec(text)?.[0];
    if (value === undefined && scheme) {
      // The scheme word was itself the value (`password=token ;`): scrub it rather than skip it.
      scheme = "";
      assignedValue.lastIndex = start;
      value = assignedValue.exec(text)?.[0];
    }
    if (value === undefined) continue;
    out += text.slice(cursor, start) + scheme + REDACTED;
    cursor = start + scheme.length + value.length;
    if (swallowsAssignment(value)) return out;
  }
  return out + text.slice(cursor);
}

// Forms without `:` or `=` after the name, each a whole line (a diff marker may lead it).
const LINE_VALUE = String.raw`'[^'\r\n]*'|"[^"\r\n]*"|[^\s'"]+`;
// OpenWrt's `option key 'x'`, also as `list`.
const UCI_OPTION = new RegExp(String.raw`^([+\- ]?[ \t]*(?:option|list)[ \t]+([\w-]+)[ \t]+)(?:${LINE_VALUE})(?=[ \t\r]*$)`, "gm");
// `uci show`: `wireless.@wifi-iface[0].key='x'`.
const UCI_SHOW = new RegExp(String.raw`^((?:wireless|network)\.[\w@\[\]-]+\.([\w-]+)=)(?:${LINE_VALUE})(?=[ \t\r]*$)`, "gm");
// redis.conf's `requirepass x`, and the reply of `redis-cli config get requirepass`: the name, then the value on its own line.
const REDIS_SETTING = new RegExp(String.raw`^([ \t]*(?:\d+\)[ \t]*)?"?(?:requirepass|masterauth)"?(?:[ \t]*\r?\n[ \t]*(?:\d+\)[ \t]*)?|[ \t]+))(?:${LINE_VALUE})(?=[ \t\r]*$)`, "gm");

// netrc: `machine h login u password x`, over one line or several. Without a login it must be a line of its own, so that
// a sentence about a machine's password stays readable.
const NETRC_PAIRS = String.raw`(?:\s+(?:login|account|port)\s+\S+)`;
const NETRC_LOGIN = new RegExp(String.raw`(\bmachine\s+\S+${NETRC_PAIRS}+\s+password\s+)(?:${LINE_VALUE})`, "g");
const NETRC_LINE = new RegExp(String.raw`^([+\- ]?[ \t]*(?:machine\s+\S+|default)${NETRC_PAIRS}*\s+password[ \t]+)(?:${LINE_VALUE})(?=[ \t\r]*$|[ \t]+(?:login|account|port|machine|macdef)\b)`, "gm");
const REDIS_CONFIG_SET = new RegExp(String.raw`(\bconfig[ \t]+set[ \t]+["']?(?:requirepass|masterauth)["']?[ \t]+)${SHELL_VALUE}`, "gi");
// `<password>x</password>`, with a namespace or attributes; and where such an element opens CDATA.
const XML_ELEMENT = /(<((?:[\w-]+:)?([\w.-]+))(?:\s[^<>]*)?>)([^<]+)(?=<\/\2\s*>)/g;
const XML_CDATA = /<((?:[\w-]+:)?([\w.-]+))(?:\s[^<>]*)?><!\[CDATA\[/g;
const CDATA_END = /\]\]>(?=<\/([\w.:-]+)\s*>)/g;

// PHP's `define('DB_PASSWORD', 'x')` and `'password' => 'x'`. Only a quoted value is a value; a call or a variable is code.
const PHP_VALUE = new RegExp(String.raw`((?:\bdefine\s*\(\s*(["'])([\w.-]+)\2\s*,|(["'])([\w.-]+)\4\s*=>)\s*)(?:${QUOTED_VALUE})`, "g");

// A setting written as two entries, `name: DB_PASSWORD` and `value: x`, as in Kubernetes and Compose files: in either
// order, as YAML or JSON. Each key opens a line or follows `{` or `,`, and a value ends before the next key, so that no
// line is read twice over.
const entry = (key: string, closing: string) => String.raw`(?:^|[{,])[+\- ]?[ \t]*(?:-[ \t]+)?(["']?)${key}${closing}[ \t]*:[ \t]*`;
// A run of blanks is one step: a value that could end at each of its blanks would read the rest of the run from each.
const UNQUOTED_ENTRY = String.raw`[^\s"'{}\[\]|>](?:[^\r\n,{} \t]|[ \t]+(?![ \t])|[,{}](?![ \t]*(?:[\w"'.-]+[ \t]*:|[,}\]]|\r?$)))*`;
// To the next entry of the same item: after a comma, or on the next line unless that begins a new list item.
const NEXT_ENTRY = String.raw`(?:[ \t]*,\s*|[ \t]*\r?\n(?![+\-]?[ \t]*-[ \t])[+\- ]?[ \t]*)`;
// Groups: the head, the key's quote, the name's quote, the name, the second key's quote.
const NAME_THEN_VALUE = new RegExp(String.raw`(${entry("name", String.raw`\2`)}(["']?)([\w.-]+)\3${NEXT_ENTRY}(["']?)value\5[ \t]*:[ \t]*)(?:${QUOTED_VALUE}|${UNQUOTED_ENTRY})`, "gim");
const VALUE_HEAD = new RegExp(String.raw`(${entry("value", String.raw`\2`)})`, "gim");
const NAME_AFTER = String.raw`(?=${NEXT_ENTRY}(["']?)name\1[ \t]*:[ \t]*(["']?)([\w.-]+)\2(?![\w.-]))`;
const VALUE_THEN_NAME = new RegExp(`(?:${QUOTED_VALUE}|${UNQUOTED_ENTRY})${NAME_AFTER}`, "imy");
const QUOTED_THEN_NAME = new RegExp(`(?:${QUOTED_VALUE})${NAME_AFTER}`, "imy");
const UNQUOTED_VALUE = new RegExp(UNQUOTED_ENTRY, "imy");
// The same pair as escaped JSON inside a string: the manifest `kubectl apply` keeps in an annotation.
// Groups: the head, the name.
const ESCAPED_NAME_VALUE = /(\\"name\\":\\"([\w.-]+)\\",\\"value\\":)\\"(?:[^"\\]|\\\\(?:\\["\\]|[^"\\]))*\\"/g;

/**
 * A pair's quoted value over several lines that holds a credential assignment was opened by one and closed by the other,
 * as in `scrubAssignments`: what follows cannot be trusted.
 */
function cutAtOpenPair(text: string): string {
  for (const { 0: pair, 1: head, 4: name, index } of text.matchAll(NAME_THEN_VALUE)) {
    const value = pair.slice(head!.length);
    if (value.includes("\n") && isCredentialName(name!) && swallowsAssignment(value)) return text.slice(0, index + head!.length) + REDACTED;
  }
  return text;
}

function scrubValueThenName(text: string): string {
  let out = "", copied = 0;
  // Where the last unquoted value without a name ends: none that begins in it, after U+2028 say, has one either.
  let unnamed = 0;
  for (const match of text.matchAll(VALUE_HEAD)) {
    if (match.index < copied) continue;
    const at = match.index + match[0].length;
    const pattern = at < unnamed ? QUOTED_THEN_NAME : VALUE_THEN_NAME;
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    if (found) {
      out += text.slice(copied, at) + (isCredentialName(found[3]!) ? REDACTED : found[0]);
      copied = at + found[0].length;
    } else if (at >= unnamed) unnamed = at + matchLength(UNQUOTED_VALUE, text, at);
  }
  return out + text.slice(copied);
}

function scrubNamedValues(text: string): string {
  return scrubValueThenName(cutAtOpenPair(text)
    .replace(PHP_VALUE, (match, head: string, _quote, defined: string | undefined, _second, key: string | undefined) => isCredentialName(defined ?? key!) ? head + REDACTED : match)
    .replace(NAME_THEN_VALUE, (match, head: string, _key, _quote, name: string) => isCredentialName(name) ? head + REDACTED : match))
    .replace(ESCAPED_NAME_VALUE, (match, head: string, name: string) => isCredentialName(name) ? head + REDACTED : match);
}

// A bare `<key>` names a setting (every plist is full of them), it does not hold one.
const xmlCredential = (name: string) => name.toLowerCase() !== "key" && isCredentialName(name);

/** CDATA in a credential element goes to the next `]]>` before that element's own end: all ends are read in one pass. */
function scrubCdata(text: string): string {
  const ends = new Map<string, { at: number[]; next: number }>();
  for (const { index, 1: tag } of text.matchAll(CDATA_END)) {
    const found = ends.get(tag!) ?? { at: [], next: 0 };
    found.at.push(index);
    ends.set(tag!, found);
  }
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(XML_CDATA)) {
    const content = match.index + match[0].length;
    const start = content - "<![CDATA[".length;
    const closing = ends.get(match[1]!);
    if (start < cursor || closing === undefined || !xmlCredential(match[2]!)) continue;
    while (closing.next < closing.at.length && closing.at[closing.next]! < content) {
      closing.next++;
      work.scanned++;
    }
    const end = closing.at[closing.next];
    if (end === undefined) continue;
    work.scanned++;
    out += text.slice(cursor, start) + REDACTED;
    cursor = end + "]]>".length;
  }
  return out + text.slice(cursor);
}

function scrubFileForms(text: string): string {
  return scrubCdata(text)
    .replace(NETRC_LOGIN, (_match, head: string) => head + REDACTED)
    .replace(NETRC_LINE, (_match, head: string) => head + REDACTED)
    .replace(REDIS_CONFIG_SET, (_match, head: string) => head + REDACTED)
    .replace(XML_ELEMENT, (match, open: string, _tag, name: string, value: string) => value.trim() !== "" && xmlCredential(name) ? open + REDACTED : match);
}

function scrubLineSettings(text: string): string {
  const named = (match: string, head: string, name: string) => isCredentialName(name) ? head + REDACTED : match;
  return text.replace(UCI_OPTION, named).replace(UCI_SHOW, named).replace(REDIS_SETTING, (_match, head: string) => head + REDACTED);
}

const scrubUrlCredentials = (text: string) => text.replace(URL_CREDENTIALS, (_match, scheme, user) => `${scheme}${user}:${REDACTED}@`);
const scrubTokenPrefixes = (text: string) =>
  text.replace(TOKEN_PREFIX, (_match, gh, pat, gl, sk, ts, xo, aws) => (gh ?? pat ?? gl ?? sk ?? ts ?? xo ?? aws) + REDACTED);

function scrubCommands(text: string): string {
  let out = "", copied = 0, unclosed = 0;
  for (const match of text.matchAll(CREDENTIAL_COMMAND)) {
    if (match.index < copied) continue;
    const start = match.index + match[0].length;
    const end = start + matchLength(start < unclosed ? ARGS_PAST_UNCLOSED : COMMAND_ARGS, text, start);
    if (text[end] === '"' && end >= unclosed) unclosed = end + text.slice(end).search(/[\r\n]|$/);
    const args = text.slice(start, end).replace(match[2] === "curl" ? CURL_USER : match[2] === "redis-cli" ? REDIS_A : PASSWORD_P, (found, head?: string) => head === undefined ? found : head + REDACTED);
    out += text.slice(copied, start) + args;
    copied = end;
  }
  return out + text.slice(copied);
}

/** Pure credential screening shared by command logs, diagnostics, and Advisor. */
function scrubCredentials(text: string): string {
  let out = scrubCommands(scrubPem(text));
  out = out.replace(SUDO_STDIN, (match, pre, command) => pre + command + REDACTED);
  out = out.replace(LONG_FLAG, (match, flag: string, name: string) =>
    isCredentialName(name) && !BARE_FLAG.test(name) && !holdsNoSecret(name, match.slice(flag.length)) ? flag + REDACTED : match);
  out = scrubUrlCredentials(out);
  out = scrubLineSettings(out);
  out = scrubFileForms(out);
  out = scrubNamedValues(out);
  out = scrubAssignments(out);
  out = out.replace(AUTH_SCHEME, (_match, bearer, token) => `${bearer ?? token} ${REDACTED}`);
  return scrubTokenPrefixes(out);
}

const PGP_PRIVATE = /-----BEGIN PGP PRIVATE KEY BLOCK-----[\s\S]*?(?:-----END PGP PRIVATE KEY BLOCK-----|$)/g;
// A JWT is three runs with dots between them, read run by run: a pattern over all three retried every `eyJ` to the end.
const DOTTED = /[\w.-]+/g;
const JWT_HEAD = /\beyJ[\w-]{8}/;
const JWT_BODY = /^eyJ[\w-]{8}/;
const EXTRA_TOKENS = /\b(?:(hvs\.|hvb\.|hvr\.)[A-Za-z0-9_-]{20,}|(npm_)[A-Za-z0-9]{30,}|(AIza)[0-9A-Za-z_-]{35}|((?:sk|rk|pk)_(?:live|test)_)[0-9A-Za-z]{16,}|(dop_v1_)[a-f0-9]{40,}|(glc_|glsa_)[A-Za-z0-9_=-]{20,})/g;
const SLACK_WEBHOOK = /(https:\/\/hooks\.slack\.com\/services\/)[A-Za-z0-9/]+/g;

function scrubJwt(text: string): string {
  return text.replace(DOTTED, (run) => {
    work.scanned += run.length;
    const parts = run.split(".");
    for (let i = 0; i + 2 < parts.length; i++) {
      const head = parts[i]!.search(JWT_HEAD);
      if (head < 0 || !JWT_BODY.test(parts[i + 1]!) || parts[i + 2]!.length < 8) continue;
      parts.splice(i, 3, parts[i]!.slice(0, head) + REDACTED);
    }
    return parts.join(".");
  });
}

/** Whether the text holds something that is a key by its own shape, whatever it is called: a token prefix, a JWT, a private key. */
export function holdsKey(text: string): boolean {
  return scrubJwt(text) !== text || [PEM_MARKER, PGP_PRIVATE, EXTRA_TOKENS, TOKEN_PREFIX, SLACK_WEBHOOK].some((pattern) => text.search(pattern) >= 0);
}

/** The token shapes that no earlier step covers: JWTs, more prefixes, Slack webhooks. */
function scrubMoreTokens(text: string): string {
  let out = scrubJwt(text);
  out = out.replace(EXTRA_TOKENS, (match, ...groups: unknown[]) => `${groups.slice(0, 6).find((g) => typeof g === "string") ?? ""}${REDACTED}`);
  return out.replace(SLACK_WEBHOOK, (_m, head: string) => `${head}${REDACTED}`);
}

/** Redact secrets from text bound for the model, the transcript, the UI or the audit log. */
export function redactText(text: string): string {
  return scrubMoreTokens(scrubCredentials(text.replace(PGP_PRIVATE, REDACTED)));
}

/**
 * Only what is a key by its own shape: private keys, URL credentials, token prefixes, JWTs. For code of the server's own
 * that the agent reads back (`codeText`), where a name such as `key` or `secrets` is code and not a credential.
 */
export function redactKeyShapes(text: string): string {
  return scrubMoreTokens(scrubTokenPrefixes(scrubUrlCredentials(scrubPem(text.replace(PGP_PRIVATE, REDACTED)))));
}

const codeTexts = new WeakMap<object, string>();

/**
 * A piece of a text that was redacted whole and then cut. Redacted again by names it would read what follows a cut as the
 * value of a name before it, and lose the notes about the cut; so, like `codeText`, only shapes are looked for again.
 */
export const redactedPiece = (text: string) => codeText(text);

/**
 * A tool's text item that is the server's own code: a built-in guide, an applet's settings and bodies. The mark is on the
 * object itself, so only the server's code can set it: nothing a tool output, an MCP server or the model says can claim it.
 */
export function codeText(text: string): { type: "text"; text: string } {
  const item = { type: "text" as const, text };
  codeTexts.set(item, text);
  return item;
}

/** Whether `item` came from `codeText` and still holds that text. */
export function isCodeText(item: { text: string }): boolean {
  return codeTexts.get(item) === item.text;
}

/**
 * Whether `value` is what a JSON Patch operation writes at a path through a credential name, or at one that ends in
 * `/value`: what that value is named by is not at hand, so only a number, a boolean or null is shown there.
 */
function isSecretPatchValue(op: object, key: string): boolean {
  const { op: verb, path, value } = op as { op?: unknown; path?: unknown; value?: unknown };
  if (key !== "value" || typeof verb !== "string" || typeof path !== "string" || !path.startsWith("/")) return false;
  if (path.toLowerCase().endsWith("/value") && value !== null && typeof value !== "number" && typeof value !== "boolean") return true;
  const parts = path.split("/").map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  return parts.some((part, i) => !namesItsTextOnly(part)
    ? hidesValue(part, value)
    // Its own text or list of texts: at the path itself, or at a position in the list.
    : parts.slice(i + 1).every((next) => next === "-" || /^\d+$/.test(next)) && [value].flat(Infinity).some((v) => typeof v === "string"));
}

// What begins a match that may go on over the next lines: a private key, an XML element or a PHP value of a credential.
const OPEN_KEY = /-----BEGIN[ A-Z0-9]*PRIVATE KEY/i;
const OPENED_NAME = /<(?:[\w-]+:)?([\w.-]+)|'([\w.-]+)'\s*(?:,|=>)/g;

/** A text that, as a part of a longer one, may hide more than its own line. */
function reachesOn(text: string): boolean {
  if (OPEN_KEY.test(text)) return true;
  for (const m of text.matchAll(OPENED_NAME)) if (isCredentialName(m[1] ?? m[2]!)) return true;
  // A credential assigned nothing, or the start of a quote or list: the value is taken from what follows.
  for (const m of text.matchAll(ASSIGNMENT)) {
    if (!isCredentialName(m[1]!.replace(/^["']|["']$/g, ""))) continue;
    const rest = text.slice(m.index + m[0].length).replace(/^(?:bearer|basic|token|digest)(?:[ \t]+|$)/i, "");
    if (rest === "" || /^['[]/.test(rest)) return true;
  }
  return false;
}

/**
 * Whether redacting a document as one text could hide something in it that the names above a value and the value's own
 * line do not: a text or key that reaches on, or a list under a credential name, which the text form takes whole.
 */
export function reachesPastLines(value: unknown): boolean {
  if (typeof value === "string") return reachesOn(value);
  if (Array.isArray(value)) return value.some(reachesPastLines);
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(([k, v]) => reachesOn(k) || (Array.isArray(v) && isCredentialName(k)) || reachesPastLines(v));
}

/**
 * Redact a JSON value: credential-named keys lose their whole value (and so does a patch operation's value for a
 * credential path), a list under such a name loses its strings and numbers (in lists inside it too, while an object's own
 * names decide; with `whole` they do not: all texts and numbers under such a name go), every string goes through `redact`
 * (default `redactText`; callers add the vault's mask), `undefined` members are dropped (stored documents hold strict
 * JSON), and anything deeper than 64 levels is replaced. `depth`, `listOf` and `hidden` are the walk's own.
 */
export function redactJson(value: unknown, redact: (text: string) => string = redactText, at: { whole?: boolean; depth?: number; listOf?: string | undefined; hidden?: boolean } = {}): Json {
  const { whole, depth = 0, listOf, hidden } = at;
  if (depth > 64) return REDACTED;
  if ((typeof value === "string" || typeof value === "number") && (hidden || (listOf !== undefined && hidesValue(listOf, value)))) return REDACTED;
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactJson(v, redact, { ...at, depth: depth + 1 }));
  if (value !== null && typeof value === "object") {
    // Not assigned one by one: a key called `__proto__` would set the object's prototype.
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) =>
      [k, (hidesValue(k, v) && v !== null && typeof v !== "object" && typeof v !== "boolean") || isSecretPatchValue(value, k) ? REDACTED : redactJson(v, redact, { whole, depth: depth + 1, listOf: Array.isArray(v) ? k : undefined, hidden: hidden || (whole && v !== null && typeof v === "object" && isCredentialName(k)) })]));
  }
  return typeof value === "number" || typeof value === "boolean" || value === null ? value : null;
}
