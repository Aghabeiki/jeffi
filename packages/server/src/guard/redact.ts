// Secret masking. Also covered: PGP private key blocks, JWTs and a
// few more token prefixes (Vault, npm, Google, Stripe, Slack webhooks), plus a JSON walker for audit records.
import type { Json } from "@jeffi/shared/protocol";

export const REDACTED = "[REDACTED]";

const CREDENTIAL_NAMES = /^(?:auth|authorization|bearer|cookies?|key|pass|psk|session|sid|rediscli auth|requirepass|masterauth)$/;
const CREDENTIAL_SUFFIX = /(?:pass(?:word|wd|phrase)|(?:access|api|auth|preshared|private|secret)key)$/;
const KEY_QUALIFIERS = /^(?:access|api|app|auth|client|encryption|license|master|preshared|private|signing|ssh|stripe)$/;
// `SMTP_PASS`, `MYSQL_PWD`, `WIFI_PSK`: short words that count only as the last part of a longer name.
const LAST_PART = /^(?:pass|pwd|pw|psk)$/;
// Before such a word it is not a password: a folder (`OLD_PWD`), a count of passes, a filter, nginx's `proxy_pass`.
const NOT_A_PASSWORD = /^(?:old|orig|init|first|second|final|single|one|two|multi|low|high|band|all|tests?|proxy)$/;
// The same words written without a separator. A list, so that `bypass`, `compass` and `OLDPWD` stay readable.
const GLUED_PASSWORD = /^(?:db|root|user|admin|smtp|mail|mysql|redis|pg|ftp|mqtt|wifi|ldap|sudo|rpc)(?:pass|pwd|pw)$/;
const TOKEN_COUNT_PREFIXES = /^(?:max|input|output|total|context)$/;

/** Recognize credential words and unambiguous glued suffixes, not every name containing `key`. */
export function isCredentialName(name: string): boolean {
  const parts = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .toLowerCase().split(/[\s._-]+/);
  // The variable `sshpass -e` reads; the lower-case word is the program.
  if (name === "SSHPASS") return true;
  if (parts.includes("snmp") && parts.includes("community")) return true;
  const last = parts.at(-1)!;
  if (GLUED_PASSWORD.test(last) || (LAST_PART.test(last) && parts.length > 1 && !NOT_A_PASSWORD.test(parts.at(-2)!))) return true;
  return CREDENTIAL_NAMES.test(parts.join(" ")) || parts.some((part, i) => {
    const previous = parts[i - 1] ?? "";
    return CREDENTIAL_SUFFIX.test(part) || part === "secret" || part === "secrets" ||
      (/^tokens?$/.test(part) && !TOKEN_COUNT_PREFIXES.test(previous)) ||
      (part === "key" && KEY_QUALIFIERS.test(previous));
  });
}

const NAME = String.raw`[A-Za-z_][\w.-]*`;
const ASSIGNMENT = new RegExp(String.raw`(?<![\w.-])("${NAME}"|'${NAME}'|${NAME})([ \t]*[:=][ \t]*)`, "g");
// Both quote styles honour backslash escapes; every alternation branch starts with a distinct
// character class, so a failed match cannot backtrack quadratically (ReDoS-safe).
const QUOTED_VALUE = String.raw`"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'`;
const UNTERMINATED_VALUE = String.raw`"(?:\\[^\r\n]|[^"\\\r\n]|\\(?=\r?\n|\r|$))*(?=\r?\n|\r|$)|'(?:\\[^\r\n]|[^'\\\r\n]|\\(?=\r?\n|\r|$))*(?=\r?\n|\r|$)`;
const BRACKETED_VALUE = String.raw`\[[^\]\r\n]*\]`;
const assignmentValue = (unquoted: string) => new RegExp(String.raw`${QUOTED_VALUE}|${UNTERMINATED_VALUE}|${unquoted}`, "y");
const ASSIGNED_VALUE = assignmentValue(String.raw`${BRACKETED_VALUE}|[^\s"'&,;|){}\]<>]+`);
const SHELL_QUOTED = String.raw`"(?:[^"\\\r\n]|\\[^\r\n])*"|'[^'\r\n]*'`;
const SHELL_VALUE = String.raw`(?:${SHELL_QUOTED}|${BRACKETED_VALUE}|[^\s"';&|)\-][^\s"';&|)]*)`;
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

// A short option is only a credential in these commands, and never inside another quoted argument.
const CREDENTIAL_COMMAND = new RegExp(String.raw`(^|[\s;&|(])(curl|mysql|mariadb|mysqldump|mysqladmin|sshpass|docker[ \t]+login|redis-cli)(?=[ \t])((?:${SHELL_QUOTED}|[^"';&|()\r\n])*)`, "g");
const shellOption = (head: string, gap = "") => new RegExp(String.raw`${SHELL_QUOTED}|(?<!\S)(${head})${gap}(${SHELL_VALUE})`, "g");
const CURL_USER = shellOption(String.raw`-u[ \t]*|--user(?:=|[ \t]+)`);
const PASSWORD_P = shellOption("-p", String.raw`[ \t]*`);
const REDIS_A = shellOption(String.raw`-a[ \t]+`);
// `--name=value` and `--name value`; the name says whether it is a credential. After a space, a word with a dash is the next flag.
const LONG_FLAG = new RegExp(String.raw`(?<![\w-])(--([A-Za-z][\w-]*)(?:=(?=[^\s;&|)])|[ \t]+(?=${SHELL_VALUE})))(?:${SHELL_QUOTED}|${BRACKETED_VALUE}|[^\s"';&|)]+)`, "g");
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

function scrubAssignments(text: string): string {
  const assignedValue = ASSIGNED_VALUE;
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(ASSIGNMENT)) {
    const [head, name] = match;
    const key = name!.replace(/^["']|["']$/g, "");
    if (match.index < cursor || !isCredentialName(key)) continue;
    const start = match.index + head.length;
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
    out += text.slice(cursor, match.index) + head + scheme + REDACTED;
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
// `<password>x</password>`, with a namespace, attributes or CDATA.
const XML_ELEMENT = /(<((?:[\w-]+:)?([\w.-]+))(?:\s[^<>]*)?>)(<!\[CDATA\[[\s\S]*?\]\]>|[^<]+)(?=<\/\2\s*>)/g;

// PHP's `define('DB_PASSWORD', 'x')` and `'password' => 'x'`. Only a quoted value is a value; a call or a variable is code.
const PHP_VALUE = new RegExp(String.raw`((?:\bdefine\s*\(\s*(["'])([\w.-]+)\2\s*,|(["'])([\w.-]+)\4\s*=>)\s*)(?:${QUOTED_VALUE})`, "g");

// A setting written as two entries, `name: DB_PASSWORD` and `value: x`, as in Kubernetes and Compose files: in either
// order, as YAML or JSON. Each key opens a line or follows `{` or `,`, and a value ends before the next key, so that no
// line is read twice over.
const entry = (key: string, closing: string) => String.raw`(?:^|[{,])[+\- ]?[ \t]*(?:-[ \t]+)?(["']?)${key}${closing}[ \t]*:[ \t]*`;
const UNQUOTED_ENTRY = String.raw`[^\s"'{}\[\]|>](?:[^\r\n,{}]|[,{}](?![ \t]*(?:[\w"'.-]+[ \t]*:|[,}\]]|\r?$)))*`;
// To the next entry of the same item: after a comma, or on the next line unless that begins a new list item.
const NEXT_ENTRY = String.raw`(?:[ \t]*,\s*|[ \t]*\r?\n(?![+\-]?[ \t]*-[ \t])[+\- ]?[ \t]*)`;
// Groups: the head, the key's quote, the name's quote, the name, the second key's quote.
const NAME_THEN_VALUE = new RegExp(String.raw`(${entry("name", String.raw`\2`)}(["']?)([\w.-]+)\3${NEXT_ENTRY}(["']?)value\5[ \t]*:[ \t]*)(?:${QUOTED_VALUE}|${UNQUOTED_ENTRY})`, "gim");
// Groups: the head, the key's quote, the second key's quote, the name's quote, the name.
const VALUE_THEN_NAME = new RegExp(String.raw`(${entry("value", String.raw`\2`)})(?:${QUOTED_VALUE}|${UNQUOTED_ENTRY})(?=${NEXT_ENTRY}(["']?)name\3[ \t]*:[ \t]*(["']?)([\w.-]+)\4(?![\w.-]))`, "gim");
// The same pair as escaped JSON inside a string: the manifest `kubectl apply` keeps in an annotation.
// Groups: the head, the name.
const ESCAPED_NAME_VALUE = /(\\"name\\":\\"([\w.-]+)\\",\\"value\\":)\\"(?:[^"\\]|\\\\(?:\\["\\]|[^"\\]))*\\"/g;

function scrubNamedValues(text: string): string {
  return text
    .replace(PHP_VALUE, (match, head: string, _quote, defined: string | undefined, _second, key: string | undefined) => isCredentialName(defined ?? key!) ? head + REDACTED : match)
    .replace(NAME_THEN_VALUE, (match, head: string, _key, _quote, name: string) => isCredentialName(name) ? head + REDACTED : match)
    .replace(VALUE_THEN_NAME, (match, head: string, _key, _second, _quote, name: string) => isCredentialName(name) ? head + REDACTED : match)
    .replace(ESCAPED_NAME_VALUE, (match, head: string, name: string) => isCredentialName(name) ? head + REDACTED : match);
}

function scrubFileForms(text: string): string {
  return text
    .replace(NETRC_LOGIN, (_match, head: string) => head + REDACTED)
    .replace(NETRC_LINE, (_match, head: string) => head + REDACTED)
    .replace(REDIS_CONFIG_SET, (_match, head: string) => head + REDACTED)
    // A bare `<key>` names a setting (every plist is full of them), it does not hold one.
    .replace(XML_ELEMENT, (match, open: string, _tag, name: string, value: string) => name.toLowerCase() !== "key" && value.trim() !== "" && isCredentialName(name) ? open + REDACTED : match);
}

function scrubLineSettings(text: string): string {
  const named = (match: string, head: string, name: string) => isCredentialName(name) ? head + REDACTED : match;
  return text.replace(UCI_OPTION, named).replace(UCI_SHOW, named).replace(REDIS_SETTING, (_match, head: string) => head + REDACTED);
}

const scrubUrlCredentials = (text: string) => text.replace(URL_CREDENTIALS, (_match, scheme, user) => `${scheme}${user}:${REDACTED}@`);
const scrubTokenPrefixes = (text: string) =>
  text.replace(TOKEN_PREFIX, (_match, gh, pat, gl, sk, ts, xo, aws) => (gh ?? pat ?? gl ?? sk ?? ts ?? xo ?? aws) + REDACTED);

/** Pure credential screening shared by command logs, diagnostics, and Advisor. */
function scrubCredentials(text: string): string {
  let out = scrubPem(text);
  out = out.replace(CREDENTIAL_COMMAND, (_match, pre: string, command: string, args: string) => {
    const option = command === "curl" ? CURL_USER : command === "redis-cli" ? REDIS_A : PASSWORD_P;
    return pre + command + args.replace(option, (match, head) => head === undefined ? match : head + REDACTED);
  });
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
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const EXTRA_TOKENS = /\b(?:(hvs\.|hvb\.|hvr\.)[A-Za-z0-9_-]{20,}|(npm_)[A-Za-z0-9]{30,}|(AIza)[0-9A-Za-z_-]{35}|((?:sk|rk|pk)_(?:live|test)_)[0-9A-Za-z]{16,}|(dop_v1_)[a-f0-9]{40,}|(glc_|glsa_)[A-Za-z0-9_=-]{20,})/g;
const SLACK_WEBHOOK = /(https:\/\/hooks\.slack\.com\/services\/)[A-Za-z0-9/]+/g;

/** Whether the text holds something that is a key by its own shape, whatever it is called: a token prefix, a JWT, a private key. */
export function holdsKey(text: string): boolean {
  return [PEM_MARKER, PGP_PRIVATE, JWT, EXTRA_TOKENS, TOKEN_PREFIX, SLACK_WEBHOOK].some((pattern) => text.search(pattern) >= 0);
}

/** The token shapes that no earlier step covers: JWTs, more prefixes, Slack webhooks. */
function scrubMoreTokens(text: string): string {
  let out = text.replace(JWT, REDACTED);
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
 * Redact a JSON value: credential-named keys lose their whole value, every string goes through `redact` (default
 * `redactText`; callers add the vault's mask), `undefined` members are dropped (stored documents hold strict JSON), and
 * anything deeper than 64 levels is replaced.
 */
export function redactJson(value: unknown, redact: (text: string) => string = redactText, depth = 0): Json {
  if (depth > 64) return REDACTED;
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactJson(v, redact, depth + 1));
  if (value !== null && typeof value === "object") {
    const out: { [key: string]: Json } = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = isCredentialName(k) && v !== null && typeof v !== "object" && typeof v !== "boolean" ? REDACTED : redactJson(v, redact, depth + 1);
    }
    return out;
  }
  return typeof value === "number" || typeof value === "boolean" || value === null ? value : null;
}
