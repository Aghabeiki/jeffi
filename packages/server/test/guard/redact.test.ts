import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { REDACTED, redactJson, redactKeyShapes, redactText, work } from "../../src/guard/redact.ts";

const redact = (text: string) => ({ text: redactText(text), redacted: redactText(text) !== text });

const r = (s: string) => redact(s).text;

describe("command log redaction", () => {
  it("env assignments with TOKEN / KEY / SECRET / PASSWORD in the name", () => {
    assert.equal(r("GH_TOKEN=abc123 gh pr list"), `GH_TOKEN=${REDACTED} gh pr list`);
    assert.equal(r("export OPENAI_API_KEY='sk x y'; bun test"), `export OPENAI_API_KEY=${REDACTED}; bun test`);
    assert.equal(r('DB_PASSWORD="p@ss word" psql'), `DB_PASSWORD=${REDACTED} psql`);
    assert.equal(r("env AWS_SECRET_ACCESS_KEY=xyz aws s3 ls"), `env AWS_SECRET_ACCESS_KEY=${REDACTED} aws s3 ls`);
    assert.equal(r("mysql_passwd=hunter2 ./run"), `mysql_passwd=${REDACTED} ./run`);
    assert.equal(r("FOO=bar PORT=3000 bun dev"), "FOO=bar PORT=3000 bun dev"); // not secret-looking
  });
  it("scrubs glued credential names and qualified keys", () => {
    for (const name of ["PGPASSWORD", "RAILS_MASTER_KEY", "STRIPE_KEY", "LICENSE_KEY", "MYAPIKEY", "SECRETKEY"]) {
      assert.deepEqual(redact(`${name}=fake_value tool`), { text: `${name}=${REDACTED} tool`, redacted: true });
    }
  });
  it("keeps token counts but scrubs access, auth, and bearer tokens", () => {
    for (const count of ["maxTokens: 4096", '"max_tokens": 1024', "inputTokens = 7", "outputTokens: 8", "total_tokens: 15", "contextTokens = 16"]) {
      assert.deepEqual(redact(count), { text: count, redacted: false });
    }
    assert.equal(r("accessToken=fake_access"), `accessToken=${REDACTED}`);
    assert.equal(r("authToken=fake_auth"), `authToken=${REDACTED}`);
    assert.equal(r("Bearer fake_bearer"), `Bearer ${REDACTED}`);
  });
  it("Authorization / Bearer headers", () => {
    assert.equal(r("curl -H 'Authorization: Bearer abc.def.ghi' https://x"), `curl -H 'Authorization: Bearer ${REDACTED}' https://x`);
    assert.equal(r('curl -H "authorization: tok123" https://x'), `curl -H "authorization: ${REDACTED}" https://x`);
    assert.equal(r("http GET x Bearer eyJhbGciOiJIUzI1NiJ9"), `http GET x Bearer ${REDACTED}`);
  });
  it("URLs with user:pass@", () => {
    assert.equal(r("git clone https://alex:s3cret@github.com/x/y.git"), `git clone https://alex:${REDACTED}@github.com/x/y.git`);
    assert.equal(r("psql postgres://app:pw@localhost/db"), `psql postgres://app:${REDACTED}@localhost/db`);
    assert.equal(r("curl https://github.com/x"), "curl https://github.com/x");
  });
  it("--password and -p values where -p means password", () => {
    assert.equal(r("mysql -u root --password=hunter2 db"), `mysql -u root --password=${REDACTED} db`);
    assert.equal(r("tool --password hunter2"), `tool --password ${REDACTED}`);
    assert.equal(r("mysql -u root -phunter2 db"), `mysql -u root -p${REDACTED} db`);
    assert.equal(r("sshpass -p hunter2 ssh host"), `sshpass -p${REDACTED} ssh host`);
    assert.equal(r("redis-cli -a hunter2 ping"), `redis-cli -a ${REDACTED} ping`);
    assert.equal(r("mkdir -p out && docker run -p 8080:80 app"), "mkdir -p out && docker run -p 8080:80 app"); // -p is not a password here
  });
  it("known key prefixes", () => {
    const keys = ["ghp_" + "a".repeat(36), "github_pat_" + "B".repeat(40), "sk-" + "c".repeat(40), "sk-ant-api03-" + "d".repeat(40), "tskey-auth-" + "e".repeat(20), "xoxb-" + "1".repeat(20), "glpat-" + "f".repeat(20), "AKIA" + "G".repeat(16)];
    for (const k of keys) {
      const out = r(`echo ${k} | tool`);
      assert.ok(!out.includes(k), out);
      assert.ok(out.includes(REDACTED), out);
    }
  });
  it("reports whether anything was redacted", () => {
    assert.deepEqual(redact("ls -la"), { text: "ls -la", redacted: false });
    assert.equal(redact("X_TOKEN=1 ls").redacted, true);
  });
});

it("scrubs credentials in common command forms", () => {
  const cases: Array<[string, string]> = [
    ["curl -u user:fake_curl https://example.invalid", "fake_curl"],
    ['curl -H "X-Api-Key: fake_header" https://example.invalid', "fake_header"],
    ["docker login -p fake_docker registry.example.invalid", "fake_docker"],
    ['psql "password=fake_first host=x"', "fake_first"],
    ['psql "host=x password=\'fake middle\' port=5432"', "fake middle"],
    ["echo fake_sudo | sudo -k -S tool", "fake_sudo"],
    ["printf '%s\\n' 'fake printf' | sudo -S tool", "fake printf"],
    ["apiKey=fake_api", "fake_api"],
    ["accessToken: fake_access", "fake_access"],
    ['{"passphrase": "fake phrase", "ok": true}', "fake phrase"],
    ['{"accessToken": "fake_json"}', "fake_json"],
    ["passphrase='fake single'", "fake single"],
  ];
  for (const [input, secret] of cases) {
    const result = redact(input);
    assert.equal(result.redacted, true, input);
    assert.ok(result.text.includes(REDACTED), result.text);
    assert.ok(!result.text.includes(secret), result.text);
  }
  const benign = "git push -u origin && sort -u && curl https://example.invalid; mkdir -p out && docker run -p 8080:80 app && docker login --password-stdin; monkey=3 keyboard=open keyCode=1 requestKey=2 runKey=3 keyStatus=ok publicKey=demo";
  assert.deepEqual(redact(benign), { text: benign, redacted: false });
});

describe("ReDoS-safe quoted values stay at least as strict (rebase onto pi-advisor 0.18.1)", () => {
  it("a single-quoted value ending in a backslash cannot hide the next credential on the same line", () => {
    const out = r("PASSWORD='C:\\' TOKEN='REALSECRET456'");
    assert.ok(!out.includes("REALSECRET456"), out);
  });
  it("a scheme word that is itself the value is scrubbed", () => {
    const out = r("PASSWORD=token ; run");
    assert.ok(!/PASSWORD=token/.test(out), out);
  });
  it("an escaped quote does not end a single-quoted secret early", () => {
    assert.ok(!r("password='escaped \\' quote'").includes("quote"));
  });
});

// ── additions for the ops agent ──

describe("ops additions", () => {
  it("scrubs private key blocks of every flavour", () => {
    for (const kind of ["OPENSSH PRIVATE KEY", "RSA PRIVATE KEY", "EC PRIVATE KEY", "PRIVATE KEY", "ENCRYPTED PRIVATE KEY"]) {
      const text = `before\n-----BEGIN ${kind}-----\nMIIEsecretbody\n-----END ${kind}-----\nafter`;
      const out = redactText(text);
      assert.ok(!out.includes("MIIEsecretbody"), out);
      assert.ok(out.includes("before") && out.includes("after"), out);
    }
    const pgp = redactText("-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBGsecret\n-----END PGP PRIVATE KEY BLOCK-----");
    assert.ok(!pgp.includes("lQOYBGsecret"), pgp);
  });
  it("scrubs JWTs, Vault, npm, Google, Stripe tokens and Slack webhooks", () => {
    const secrets = [
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
      "hvs.CAESIJ1234567890abcdefghijklmnop",
      "npm_" + "a".repeat(36),
      "AIza" + "B".repeat(35),
      "sk_live_" + "c".repeat(24),
    ];
    for (const s of secrets) {
      const out = redactText(`value ${s} end`);
      assert.ok(!out.includes(s), out);
    }
    const hook = redactText("curl -X POST https://hooks.slack.com/services/T000/B000/XXXXYYYY");
    assert.ok(!hook.includes("XXXXYYYY"), hook);
  });
  it("redacts JSON by key name and by value, keeping structure", () => {
    const out = redactJson({ command: "PGPASSWORD=hunter2 psql", password: "p", apiKey: 42, nested: [{ token: "t0k" }, "Bearer abcdefgh"], ok: true, count: 3 });
    assert.deepEqual(out, { command: `PGPASSWORD=${REDACTED} psql`, password: REDACTED, apiKey: REDACTED, nested: [{ token: REDACTED }, `Bearer ${REDACTED}`], ok: true, count: 3 });
  });
  it("leaves ordinary ops output alone", () => {
    const text = "nginx.service - A high performance web server\n   Active: active (running) since Mon; 2h ago\nkey_buffer_size=16M max_tokens=4096";
    assert.equal(redactText(text), text);
  });
});

it("hides passwords by the short names, config lines and replies that carry them", () => {
  const cases = [
    "SMTP_PASS=fake_one", "MYSQL_PWD=fake_one", '"SMTP_PASS": "fake_one"', "SMTP_PASS: fake_one", "mailSmtpPass: fake_one",
    "WIFI_PSK=fake_one", '\tpsk="fake_one"', "MQTT_PW=fake_one", "dbpass=fake_one", "SSHPASS=fake_one", "REDISCLI_AUTH=fake_one",
    "TS_AUTHKEY=fake_one", "APP_KEY=fake_one", "PresharedKey = fake_one", "    client-key-data: fake_one", '"client-key-data": "fake_one"',
    "\toption key 'fake_one'", "\toption private_key fake_one", "+\toption key 'fake_one'", "\tlist password 'fake_one'",
    "wireless.@wifi-iface[0].key='fake_one'", "wireless.default_radio0.key='fake_one'", "requirepass\nfake_one", "requirepass\r\nfake_one\r\n",
    '1) "requirepass"\n2) "fake_one"', "requirepass fake_one", "masterauth fake_one",
  ];
  for (const input of cases) {
    const out = redactText(input);
    assert.ok(out.includes(REDACTED) && !out.includes("fake_one"), `${input} -> ${out}`);
  }
  assert.deepEqual(redactJson({ SMTP_PASS: "fake_one", MYSQL_PWD: "fake_one", PWD: "/home/x" }), { SMTP_PASS: REDACTED, MYSQL_PWD: REDACTED, PWD: "/home/x" });
});

it("keeps everyday words that look like those names", () => {
  const text = [
    "PWD=/home/x", "OLDPWD=/home/y", "OLD_PWD=/home/y", "a pass in prose, a bypass, passed, compass", "bypass: true", "compass=north", "passed: 12",
    "12 pass", "# pass 12", "tests_pass: 3", "first_pass=done", "proxy_pass: http://backend", "sshpass: command not found", "CWD=/srv",
    "option keyboard 'us'", "\toption encryption 'psk2'", "the option key is optional", "requirepass is not set", "requirepass\n\n",
  ].join("\n");
  assert.equal(redactText(text), text);
});

it("shows a plain number of tokens, as JSON and as text", () => {
  for (const name of ["aiTokensToday", "dailyAiTokens", "totalAiTokens", "tokensUsed", "tokens", "daily_ai_tokens"]) {
    assert.deepEqual(redactJson({ [name]: 200000 }), { [name]: 200000 });
    for (const text of [`"${name}":200000`, `{"${name}":200000,"a":1}`, `{"${name}": 0}`, `${name}=12`, `${name}: 12; next`, `echo "${name}=12"`, `[${name}=12]`]) {
      assert.equal(redactText(text), text);
    }
  }
  assert.deepEqual(redactJson([{ op: "replace", path: "/dailyAiTokens", value: 5 }]), [{ op: "replace", path: "/dailyAiTokens", value: 5 }]);
});

it("keeps hiding what only looks like a number of tokens", () => {
  for (const name of ["recovery_tokens", "backupTokens", "otp_tokens", "apiTokens", "APITokens", "auth_tokens", "authorization_tokens", "oauth_tokens", "accessTokens", "refresh_tokens", "bearer_tokens", "session_tokens", "secret_tokens", "reset_tokens", "login_tokens", "device_tokens", "secretsTokens", "password_tokens", "cookie_tokens", "token", "aiToken"]) {
    assert.deepEqual(redactJson({ [name]: 83920174 }), { [name]: REDACTED });
    assert.equal(redactText(`${name}: 83920174`), `${name}: ${REDACTED}`);
    assert.equal(redactText(`{"${name}":83920174}`), `{"${name}":${REDACTED}}`);
  }
  for (const value of ['"abc"', '"200000"', "123456789:AAHxyz", "12abc", "1234-5678", "abc", "token 12345", "[12,34]", '12"x']) {
    assert.ok(redactText(`tokens: ${value}`).includes(REDACTED), value);
  }
  assert.deepEqual(redactJson({ tokens: "200000", tokensUsed: "12" }), { tokens: REDACTED, tokensUsed: REDACTED });
  assert.deepEqual(redactJson([{ op: "replace", path: "/apiTokens", value: 5 }, { op: "add", path: "/tokens", value: "abc" }]), [{ op: "replace", path: "/apiTokens", value: REDACTED }, { op: "add", path: "/tokens", value: REDACTED }]);
});

it("hides the strings and numbers of a list under a credential name, in lists inside it too", () => {
  assert.deepEqual(redactJson({ secrets: ["a", 7, ["b", [8]], true, null], cookies: ["c"] }), { secrets: [REDACTED, REDACTED, [REDACTED, [REDACTED]], true, null], cookies: [REDACTED] });
  // An object in such a list keeps its own names' say.
  assert.deepEqual(redactJson({ secrets: ["a", { name: "kept", token: "t" }] }), { secrets: [REDACTED, { name: "kept", token: REDACTED }] });
  assert.deepEqual(redactJson({ tokens: [1, 2], apiTokens: [3], names: ["kept"] }), { tokens: [1, 2], apiTokens: [REDACTED], names: ["kept"] });
});

it("hides a bracketed list over several lines as text", () => {
  for (const list of [["zq1", "zq2"], ["zq1", ["zq2"]], ["zq]1", "zq2"], [1234567, "zq2"], ["zq1", { a: "zq2" }]]) {
    const text = redactText(JSON.stringify({ secrets: list, after: "kept" }, null, 2));
    assert.ok(!/zq|1234567/.test(text), text);
    assert.ok(text.includes(`"secrets": ${REDACTED},`) && text.includes('"after": "kept"'), text);
  }
  assert.equal(redactText("secrets: [zq1,\n  zq2]\nafter: kept"), `secrets: ${REDACTED}\nafter: kept`);
  assert.equal(redactText('auth: ["a]zq", "b"] done'), `auth: ${REDACTED} done`);
});

it("leaves a list of objects to their own names, and a list of token counts as it is", () => {
  const objects = JSON.stringify({ secrets: [{ name: "kept", other: ["also kept"] }] }, null, 2);
  assert.equal(redactText(objects), objects);
  const counts = JSON.stringify({ tokens: [12, 34.5, [6]], after: 1 }, null, 2);
  assert.equal(redactText(counts), counts);
  assert.ok(redactText(JSON.stringify({ apiTokens: [83920174] }, null, 2)).includes(REDACTED));
});

it("ends a list that is not closed before what is not indented under it", () => {
  const cases: [string, string][] = [
    ['secrets: [\n  "zq1",\n  "zq2"\nafter: kept', `secrets: ${REDACTED}\nafter: kept`],
    ["secrets: [ # it's long\n  zq1\n", `secrets: ${REDACTED}\n`],
    ['  secrets: [\n    "zq1",\n\n    kept', `  secrets: ${REDACTED}\n\n    kept`],
    ['{"cookies": ["sid=zq1", "theme=zq2\nstarted worker 7\n  eth0 up\n[ok] done', `{"cookies": ${REDACTED}\nstarted worker 7\n  eth0 up\n[ok] done`],
    ['-  "api_keys": [\n+    "zq1",\n@@ -40,3 +40,3 @@\n+  "port": 80,', `-  "api_keys": ${REDACTED}\n@@ -40,3 +40,3 @@\n+  "port": 80,`],
    ['secrets: [\n  ["zq1",\n    zq2\n  zq3\nkept', `secrets: ${REDACTED}\nkept`],
    // Closed, so the lines under it do not end it.
    ['secrets: [\nzq1,\n\n"zq2"\n] kept', `secrets: ${REDACTED} kept`],
  ];
  for (const [text, shown] of cases) assert.equal(redactText(text), shown, text);
});

it("reads a value of its own for a name that stands in the value before it", () => {
  for (const before of ["Wifi passwords:", "Wifi password:", "see credentials:", "the api_keys:", "psks:"]) {
    for (const name of ["api_key", "password"]) {
      const shown = redactText(JSON.stringify({ title: before, [name]: "hunter2xyz", list: ["kept"] }, null, 2));
      assert.ok(!shown.includes("hunter2xyz"), shown);
      assert.ok(shown.includes("kept"), shown);
    }
  }
  assert.ok(!redactText("credentials: password: hunter2xyz").includes("hunter2xyz"));
  // A pair whose open quote runs into the next assignment.
  assert.ok(!redactText('name: passwords\nvalue: "open,\nexport session="zq1 zq2" ok').includes("zq"));
  assert.ok(!redactText('login password="hunter-secret":22').includes("hunter"));
});

it("reads hostile texts no more than a few times their length", () => {
  const shapes = ['{"note": "key=[x"},\n', ':"key=[x"', "key: [", "key: [\n", "secrets: [{\n", '"cmd": "token=[a",\n', "eyJaaaaaaaa-", "<password><![CDATA[", "password: [a, ", "secrets: [\n  x,\n"];
  for (const shape of shapes) {
    const text = shape.repeat(Math.ceil(20_000 / shape.length));
    work.scanned = 0;
    redactText(text);
    assert.ok(work.scanned <= 6 * text.length, `${shape}: ${work.scanned} of ${text.length}`);
  }
  // The scans that replaced a pattern that looked again from every start.
  work.scanned = 0;
  redactText("eyJaaaaaaaa-".repeat(100));
  assert.ok(work.scanned > 0);
  work.scanned = 0;
  assert.equal(redactText(`<password><![CDATA[<password><![CDATA[zq1]]></password> eyJzdWIxMjM0.eyJzdWIxMjM0.abcdefgh12`), `<password>${REDACTED}</password> ${REDACTED}`);
  assert.ok(work.scanned > 0);
});

it("reads an unclosed quote and an unquoted value once: 16 times the text is not 256 times the work", () => {
  const fastest = (text: string) => Math.min(...[1, 2, 3].map(() => {
    const since = performance.now();
    redactText(text);
    return performance.now() - since;
  }));
  const repeated = (shape: string) => (length: number) => shape.repeat(Math.ceil(length / shape.length));
  const shapes = [
    ...['x curl a\\"b ', "\u2028value: x ", "\u2029value: ,x ", '\u2028value: x value: "'].map(repeated),
    (length: number) => `value: a${" ".repeat(length)}b`,
  ];
  for (const [i, shape] of shapes.entries()) {
    fastest(shape(2_000));
    const short = fastest(shape(2_000)), long = fastest(shape(32_000));
    assert.ok(long < 64 * short, `shape ${i}: ${short} ms, then ${long} ms`);
  }
});

it("hides a value whole across U+2028, and a value or command that begins inside one already read", () => {
  assert.equal(r("name: DB_PASSWORD\nvalue: zq1\u2028zq2"), `name: DB_PASSWORD\nvalue: ${REDACTED}`);
  assert.equal(r("value: zq1\u2028zq2\nname: DB_PASSWORD"), `value: ${REDACTED}\nname: DB_PASSWORD`);
  assert.equal(r('value: a\u2028value: "zq1\nzq2"\nname: password'), `value: a\u2028value: ${REDACTED}\nname: password`);
  assert.equal(r('curl "a\\" ; mysql -pzq1 \'b c\' -pzq2'), `curl "a\\" ; mysql -p${REDACTED} 'b c' -p${REDACTED}`);
});

it("reads no list where no `]` is left on the line and none goes on", () => {
  // The cut quote ends any scan that runs on, before it could record the list after it.
  const text = `${'{"note": "key=[a"}\n'.repeat(50)}x, "cut\n{"credentials": [1, 2]}`;
  assert.ok(redactText(text).endsWith('{"credentials": [1, 2]}'));
});

it("hides more when the work for lists is spent, never less", () => {
  const spent = `secrets: [zq1,\n${'"token=[a",\n'.repeat(50)}`;
  const shown = redactText(`${spent}tokens: [zq2]\ntokens: [7,\n 8]\n`);
  assert.ok(!shown.includes("zq") && !shown.includes("8]"), shown);
});

it("ends a one-line value in brackets at its first `]`, inner `[` and all", () => {
  assert.equal(redactText("--token [a[b[c]] next"), `--token ${REDACTED}] next`);
  assert.equal(redactText("key: [zq [ [ [ [ zq] next"), `key: ${REDACTED} next`);
});

it("keeps the server's own code readable where a list stands under such a name", () => {
  const code = 'const secrets = [\n  "weather_key",\n];';
  assert.equal(redactKeyShapes(code), code);
});

it("reads both numbers of a credential name alike", () => {
  for (const name of ["passwords", "passwds", "passphrases", "apiKeys", "api_keys", "private_keys", "PresharedKeys", "ssh_keys", "db_pwds", "credentials", "db_credential", "aws_credentials", "googleCredentials"]) {
    assert.deepEqual(redactJson({ [name]: ["zq1", ["zq2"]] }), { [name]: [REDACTED, [REDACTED]] }, name);
    assert.deepEqual(redactJson({ [name]: "zq1" }), { [name]: REDACTED }, name);
    for (const text of [`${name}: zq1`, `{"${name}":["zq1"]}`, JSON.stringify({ [name]: ["zq1", "zq2"] }, null, 2)]) {
      assert.ok(!redactText(text).includes("zq"), text);
    }
  }
  // An object under `credentials` is left to its own names, and what is not a text is shown.
  for (const item of [{ credentials: { username: "kept", note: ["kept"] } }, { credentials: [{ user: "kept" }] }, { name: "credentials", value: { user: "kept" } }, { credentials: true, credential: 2 }]) {
    assert.deepEqual(redactJson(item), item);
    const text = JSON.stringify(item, null, 2);
    assert.equal(redactText(text), text);
  }
  for (const text of ['{"credentials":[{"user":"kept"}]}', "credentials: []"]) assert.equal(redactText(text), text);
  assert.deepEqual(redactJson({ credentials: { password: "zq1" } }), { credentials: { password: REDACTED } });
  assert.deepEqual(redactJson([{ op: "add", path: "/credentials", value: ["zq1"] }, { op: "add", path: "/credentials/-", value: "zq2" }, { op: "add", path: "/credentials/user", value: "kept" }]),
    [{ op: "add", path: "/credentials", value: REDACTED }, { op: "add", path: "/credentials/-", value: REDACTED }, { op: "add", path: "/credentials/user", value: "kept" }]);
});

it("keeps the vault item a host call names as its `credential`", () => {
  const call = { host: "ops@10.0.0.5:22", command: "uptime", credential: "web-1 login" };
  assert.deepEqual(redactJson(call), call);
  for (const text of [JSON.stringify(call), JSON.stringify(call, null, 2), "Which credential: Jeffi tries its own key"]) assert.equal(redactText(text), text);
});

it("keeps `keys` alone and ordinary Home Assistant items readable", () => {
  const item = {
    keys: ["a", "b"], key_count: 2, passes: 3, credentials_path: "/config/c.json", credential_type: "none",
    views: [{ title: "Keys", cards: [{ type: "entities", entities: ["lock.front_door_keys", "sensor.passwords_changed"], keys: "1-4" }] }],
    automation: { alias: "Lost keys", trigger: [{ platform: "state", entity_id: "binary_sensor.keys" }] },
  };
  assert.deepEqual(redactJson(item), item);
  const text = JSON.stringify(item, null, 2);
  assert.equal(redactText(text), text);
});

it("keeps applet code and settings readable with those names", () => {
  const code = 'const credentials = ["weather_key"];\nconst apiKeys = { passwords: inputs.passwords };';
  assert.equal(redactKeyShapes(code), code);
});

it("counts tokens only for a name made of words that go with counts", () => {
  for (const name of ["read_tokens", "writeTokens", "request_tokens"]) {
    assert.deepEqual(redactJson({ [name]: 83920174 }), { [name]: REDACTED }, name);
    assert.equal(redactText(`${name}=83920174`), `${name}=${REDACTED}`);
  }
  assert.equal(redactText("TOKENS=12345678"), "TOKENS=12345678");
  for (const name of ["cacheReadTokens", "cache_write_tokens", "cached_read_tokens", "tokens", "maxCachedTokens", "cache_read_tokens", "reasoningTokens", "daily_ai_tokens", "estimated_tokens_per_run", "tokensLeft"]) {
    assert.deepEqual(redactJson({ [name]: 83920174 }), { [name]: 83920174 }, name);
  }
  for (const name of ["totp_tokens", "mfa_tokens", "verification_tokens", "pairing_tokens", "csrf_tokens", "sms_tokens", "invite_tokens"]) {
    assert.deepEqual(redactJson({ [name]: 83920174 }), { [name]: REDACTED }, name);
    assert.equal(redactText(`${name}=83920174`), `${name}=${REDACTED}`);
  }
});

it("hides what an edit writes at a path ending in /value, unless it is a number, a boolean or null", () => {
  const edit = (value: unknown) => (redactJson({ edits: [{ op: "replace", path: "/env/0/value", value }] }) as { edits: { value: unknown }[] }).edits[0]!.value;
  for (const value of ["zq", ["zq"], { current: "zq" }]) assert.equal(edit(value), REDACTED);
  for (const value of [7, false, null]) assert.equal(edit(value), value);
  assert.deepEqual(redactJson({ op: "add", path: "/env/0/Value", value: "zq" }), { op: "add", path: "/env/0/Value", value: REDACTED });
});
