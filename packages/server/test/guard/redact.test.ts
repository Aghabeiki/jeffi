import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { REDACTED, redactJson, redactText } from "../../src/guard/redact.ts";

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
