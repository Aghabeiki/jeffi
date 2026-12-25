/** One redaction owner (guard/redact.ts): the approval card, the chat history and the live prompts all go through it. */
import type { Json } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { CallIndex, entryToItem } from "../src/api/mapping.ts";
import { LivePrompts } from "../src/approvals/live.ts";
import { REDACTED, redactJson, redactText } from "../src/guard/redact.ts";
import type { Guard } from "../src/guard/types.ts";

const guard = { redact: (t: string) => t.replace("vault-secret", REDACTED) } as unknown as Guard;

describe("redactJson", () => {
	it("blanks credential-named keys, masks every string with the given function, drops undefined and caps the depth", () => {
		const out = redactJson({ password: "x", nested: { apiKey: "y", note: "has vault-secret" }, list: [{ token: "z" }], skip: undefined, n: 1 }, guard.redact);
		expect(out).toEqual({ password: REDACTED, nested: { apiKey: REDACTED, note: `has ${REDACTED}` }, list: [{ token: REDACTED }], n: 1 });
		let deep: Json = "leaf";
		for (let i = 0; i < 80; i++) deep = [deep];
		expect(JSON.stringify(redactJson(deep))).toContain(REDACTED);
	});
});

describe("tool calls shown to people", () => {
	it("a call with password \"x\" never shows x in the chat history", () => {
		const entry = { id: 5, kind: "pi.assistant", data: {}, model: [{ role: "assistant", model: "m", stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "http_request", arguments: { url: "https://a.example", password: "x" } }] }] };
		const item = entryToItem(entry as never, new CallIndex(), guard);
		expect(JSON.stringify(item)).not.toContain('"x"');
		expect(item).toMatchObject({ type: "assistant", toolCalls: [{ arguments: { password: REDACTED } }] });
	});

	it("an MCP result that needs a sign-in keeps authRequired for the chat's Sign in button", () => {
		const result = (mcp: Json) => ({ id: 6, kind: "pi.tool-result", data: {}, model: [{ role: "toolResult", toolCallId: "c2", toolName: "mcp__linear__list", isError: true, timestamp: 1, content: [{ type: "text", text: "sign in" }], details: { info: { mcp } } }] });
		const signedOut = entryToItem(result({ server: "linear", tool: "list", authRequired: true }) as never, new CallIndex(), guard);
		expect(signedOut).toMatchObject({ info: { mcp: { server: "linear", tool: "list", authRequired: true } } });
		const plain = entryToItem(result({ server: "linear", tool: "list" }) as never, new CallIndex(), guard);
		expect(plain).toMatchObject({ info: { mcp: { server: "linear", tool: "list" } } });
		expect(JSON.stringify(plain)).not.toContain("authRequired");
	});

	it("a live approval card redacts its arguments, verdict and the answer's note", async () => {
		const audit: { note?: string }[] = [];
		const live = new LivePrompts({ now: () => 1, ttlMs: () => 1000, redact: guard.redact, audit: (r) => audit.push(r as { note?: string }) });
		const pending = live.ask({ conversationId: "1", tool: "t", summary: "s", arguments: { password: "x", url: "u vault-secret" }, verdict: { action: "ask", class: "write", rule: "r", reason: "why vault-secret" } });
		const [card] = live.list();
		expect(JSON.stringify(card)).not.toMatch(/"x"|vault-secret/);
		live.answer(card!.id, "deny", "because vault-secret", undefined);
		await pending;
		expect(JSON.stringify(audit)).not.toContain("vault-secret");
	});
});

describe("password forms without a name and `=`", () => {
	it.each([
		["run --token=abc123 now", "run --token=[REDACTED] now"],
		["run --api-key=-abc123", "run --api-key=[REDACTED]"],
		["run --token abc123 now", "run --token [REDACTED] now"],
		["run --api-key 'abc 123' -v", "run --api-key [REDACTED] -v"],
		["run --client-secret abc123", "run --client-secret [REDACTED]"],
		["machine a.example login me password abc123", "machine a.example login me password [REDACTED]"],
		["machine a.example\n  login me\n  password abc123\n", "machine a.example\n  login me\n  password [REDACTED]\n"],
		["machine a.example password abc123", "machine a.example password [REDACTED]"],
		["default login me password abc123", "default login me password [REDACTED]"],
		['echo "machine a.example login me password abc123" > f', 'echo "machine a.example login me password [REDACTED]" > f'],
		["<password>abc 123</password>", "<password>[REDACTED]</password>"],
		['<x:apiKey type="a">abc123</x:apiKey>', '<x:apiKey type="a">[REDACTED]</x:apiKey>'],
		["<secret><![CDATA[a<b]]></secret>", "<secret>[REDACTED]</secret>"],
		["redis-cli config set requirepass abc123", "redis-cli config set requirepass [REDACTED]"],
		["redis-cli -h a CONFIG SET masterauth 'abc 123'", "redis-cli -h a CONFIG SET masterauth [REDACTED]"],
		["snmp_community=abc123", "snmp_community=[REDACTED]"],
	])("hides %j", (text, hidden) => {
		expect(redactText(text)).toBe(hidden);
	});

	it.each([
		"password is wrong", "password reset", "The password reset mail for the machine was sent.", "the machine password reset failed",
		"password_file is read with --password-stdin registry.example", "mysql --no-password db", "git log --max-tokens 100",
		"run --api-key --verbose", "<key>CFBundleName</key>", "<password></password>", "<name>abc</name>", "community: home", "config set password in the app",
	])("keeps %j", (text) => {
		expect(redactText(text)).toBe(text);
	});

	it.each([
		"sort --key 2 f", "sort -t, --key=2,2n f", "du -a | sort --key '1.3,1.5r'", "run --token-count 5", "run --token-limit=100 --token-ttl 3600s",
		"run --password-min-length=8", "run --secret-name db-creds --token-type bearer --password-field login", "run --password-file /run/secrets/pw",
		"run --token-file=./token --secret-dir ~/s", "etcdctl --key /etc/pki/client.key get /", "ssh-tool --private-key ~/.ssh/id_ed25519",
		"curl --key-file k.pem --ssl-key /srv/a.key",
	])("keeps what a flag of this name takes that is no secret: %j", (text) => {
		expect(redactText(text)).toBe(text);
	});

	it.each([
		["cli --key SECRET123", "cli --key [REDACTED]"],
		["cli --key=hunter2", "cli --key=[REDACTED]"],
		["cli --key 12345678", "cli --key [REDACTED]"],
		["sort --key 2 && cli --key primary", "sort --key 2 && cli --key [REDACTED]"],
		["cli --password 12", "cli --password [REDACTED]"],
		["cli --token 999999999", "cli --token [REDACTED]"],
		["run --token-count abc123", "run --token-count [REDACTED]"],
		["run --secret-name hunter2", "run --secret-name [REDACTED]"],
		["run --secret-id abc", "run --secret-id [REDACTED]"],
		["run --password-file hunter2", "run --password-file [REDACTED]"],
		["run --password /etc/x", "run --password [REDACTED]"],
		["run --secret-access-key /aB3+x/yZ9", "run --secret-access-key [REDACTED]"],
	])("still hides %j", (text, hidden) => {
		expect(redactText(text)).toBe(hidden);
	});

	it("keeps a password policy hidden as before", () => {
		expect(redactText("password_policy: strong")).toBe("password_policy: [REDACTED]");
	});
});

describe("settings written without `name=value`", () => {
	it.each([
		["REDIS_URL=redis://:hunter2@redis:6379/0", "REDIS_URL=redis://:[REDACTED]@redis:6379/0"],
		["amqp://:hunter2@mq/", "amqp://:[REDACTED]@mq/"],
		["define('DB_PASSWORD', 'hunter2');", "define('DB_PASSWORD', [REDACTED]);"],
		['define( "AUTH_KEY","a b\\"c" );', 'define( "AUTH_KEY",[REDACTED] );'],
		["'password' => 'hunter2',", "'password' => [REDACTED],"],
		['["api_key"=>"hunter2"]', '["api_key"=>[REDACTED]]'],
		["    - name: DB_PASSWORD\n      value: hunter2\n", "    - name: DB_PASSWORD\n      value: [REDACTED]\n"],
		["- name: 'DB_PASSWORD'\r\n  value: \"hunter 2\"", "- name: 'DB_PASSWORD'\r\n  value: [REDACTED]"],
		["- value: hun,ter 2\n  name: API_TOKEN\n", "- value: [REDACTED]\n  name: API_TOKEN\n"],
		['{"name":"DB_PASSWORD","value":"hunter2"}', '{"name":"DB_PASSWORD","value":[REDACTED]}'],
		// An annotation holding a manifest: the value has a quote and a backslash of its own.
		[JSON.stringify({ applied: JSON.stringify([{ name: "DB_PASSWORD", value: 'hun"ter\\2' }, { name: "TZ", value: "UTC" }]) }), JSON.stringify({ applied: JSON.stringify([{ name: "DB_PASSWORD", value: "x" }, { name: "TZ", value: "UTC" }]) }).replace('\\"x\\"', "[REDACTED]")],
		['{\n  "value": "hunter2",\n  "name": "DB_PASSWORD"\n}', '{\n  "value": [REDACTED],\n  "name": "DB_PASSWORD"\n}'],
		["env: [{name: DB_PASSWORD, value: hunter2}, {name: TZ, value: UTC}]", "env: [{name: DB_PASSWORD, value: [REDACTED]}, {name: TZ, value: UTC}]"],
		["{value: hunter2, name: DB_PASSWORD}", "{value: [REDACTED], name: DB_PASSWORD}"],
	])("hides the password in %j", (text, hidden) => {
		expect(redactText(text)).toBe(hidden);
	});

	it.each([
		"https://example.com:8443/a@b and redis://redis:6379/0",
		"- name: TZ\n  value: Europe/Paris\n- name: LOG_LEVEL\n  value: info",
		"- name: TZ\n  value: UTC\n- name: DB_PASSWORD\n  valueFrom:\n    secretKeyRef:\n      name: db\n",
		"- value: UTC\n  name: TZ\n- value: info\n  name: LOG_LEVEL",
		"name: Kitchen light\nvalue: on",
		"define('DB_HOST', 'localhost'); define('DB_PASSWORD', getenv('DB')); 'user' => 'admin'",
		"The name: value pairs set the password policy.",
	])("leaves %j readable", (text) => {
		expect(redactText(text)).toBe(text);
	});

	it.each([
		"name:a,value:",
		",name:DB_PASSWORD,value:x",
		"{value:a{value:a",
		"\n- name: DB_PASSWORD\n",
		",value:x,",
		"value: ,{ ",
		'\\"name\\":\\"a\\",\\"value\\":\\"',
		" \t",
		"define('a',",
		"'a'=>",
		"'a",
	])("reads 100,000 characters of %j without delay", (piece) => {
		const text = piece.repeat(Math.ceil(100_000 / piece.length));
		const started = performance.now();
		redactText(text);
		expect(performance.now() - started).toBeLessThan(400);
	});
});
