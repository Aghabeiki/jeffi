// Secret masking. Also covered: PGP private key blocks, JWTs and a
// few more token prefixes (Vault, npm, Google, Stripe, Slack webhooks), plus a JSON walker for audit records.
import type { Json } from "@jeffi/shared/protocol";

export const REDACTED = "[REDACTED]";

const CREDENTIAL_NAMES = /^(?:auth|authorization|bearer|cookies?|key|pass|session|sid)$/;
const CREDENTIAL_SUFFIX = /(?:pass(?:word|wd|phrase)|(?:access|api|private|secret)key)$/;
const KEY_QUALIFIERS = /^(?:access|api|encryption|license|master|private|signing|ssh|stripe)$/;
const TOKEN_COUNT_PREFIXES = /^(?:max|input|output|total|context)$/;

/** Recognize credential words and unambiguous glued suffixes, not every name containing `key`. */
export function isCredentialName(name: string): boolean {
  const parts = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .toLowerCase().split(/[\s._-]+/);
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
const AUTH_SCHEME = /\b(bearer)[ \t]+[^\s"'\[\];&|()<>]+|\b(token)[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi;
// Bound scheme matching: retries on a long non-URL token must not be quadratic.
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]{0,63}:\/\/)([^\s/:@]+):([^\s@/]+)@/gi;
const TOKEN_PREFIX = /\b(?:(gh[pousr]_)[A-Za-z0-9]{16,}|(github_pat_)[A-Za-z0-9_]{20,}|(glpat-)[A-Za-z0-9_-]{16,}|(sk-(?:ant-|proj-|live-|test-)?)[A-Za-z0-9_-]{16,}|(tskey-(?:auth-|api-|client-)?)[A-Za-z0-9_-]{8,}|(xox[abposr]-)[A-Za-z0-9-]{8,}|(AKIA|ASIA)[0-9A-Z]{16})/g;

// A short option is only a credential in these commands, and never inside another quoted argument.
const CREDENTIAL_COMMAND = new RegExp(String.raw`(^|[\s;&|(])(curl|mysql|mariadb|mysqldump|mysqladmin|sshpass|docker[ \t]+login|redis-cli)(?=[ \t])((?:${SHELL_QUOTED}|[^"';&|()\r\n])*)`, "g");
const shellOption = (head: string, gap = "") => new RegExp(String.raw`${SHELL_QUOTED}|(?<!\S)(${head})${gap}(${SHELL_VALUE})`, "g");
const CURL_USER = shellOption(String.raw`-u[ \t]*|--user(?:=|[ \t]+)`);
const PASSWORD_P = shellOption("-p", String.raw`[ \t]*`);
const REDIS_A = shellOption(String.raw`-a[ \t]+`);
const PASSWORD_FLAG = new RegExp(String.raw`(--(?:password|passwd|pass)(?:=|[ \t]+))${SHELL_VALUE}`, "gi");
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
  out = out.replace(PASSWORD_FLAG, (_match, flag) => flag + REDACTED);
  out = scrubUrlCredentials(out);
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
