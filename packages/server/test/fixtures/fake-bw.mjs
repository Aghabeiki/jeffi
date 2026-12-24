#!/usr/bin/env node
// A stand-in for the Bitwarden CLI, for tests only. Never talks to Bitwarden.
//
// State lives in $BITWARDENCLI_APPDATA_DIR/fake-bw.json (absent: a logged-out, empty vault):
//   { "loggedIn": true, "password": "...", "folders": [{id, name}], "items": [bw item JSON...],
//     "apiKey": {"clientId", "clientSecret"}, "email": "...", "serverUrl": "..." }
// Every invocation appends {argv, env} to $BITWARDENCLI_APPDATA_DIR/fake-bw-runs.jsonl (so tests can prove the
// password never reached argv or the environment), and every request {method, url, body} to fake-bw-requests.jsonl.
// BW_CLIENTSECRET is never written there: the record says only whether it was set and whether it matched.
//
// Supported: `bw --version`, `bw status` (with userEmail and serverUrl), `bw config server <url>` (refused while logged
// in, like the real CLI), `bw login --apikey` (BW_CLIENTID / BW_CLIENTSECRET from the environment, checked against
// `apiKey`), `bw login <email> --passwordfile <f> [--method n] [--code c]` (below), `bw logout`, and `bw --nointeraction serve --hostname unix://<path>` speaking the subset
// of the `bw serve` REST API the server uses (shapes as the real CLI: {success, data} envelopes, 400 {success:false}):
//   GET /status, POST /unlock {password}, POST /lock, POST /sync, GET /list/object/folders,
//   GET /list/object/items?folderid=, GET|PUT /object/item/:id, POST /object/item
//
// Email + master password login, like bw 2026.11.1's login.command.ts: the password from --passwordfile's first line
// (or --passwordenv / the positional argument), checked against `email` + `password`. Then, from the state:
//   "captcha": true      → fails "Captcha required." ;  "rateLimited": true → "Rate limit exceeded. Try again later."
//   "twoFactor": [0,1,3] → the account's two-step providers, "codes": {"0": "...", "1": "...", "3": "..."}. --method
//                          picks one (a single provider is used whatever --method says; several and none picked: the
//                          "Two-step login method:" list prompt, or "Login failed. No provider selected." without
//                          interaction). Email (1) "sends" the code (counted in `emailsSent`). The code comes from
//                          --code, else the "? Two-step login code: " prompt on stdin (echoed to stderr like inquirer),
//                          else (--nointeraction) "Code is required."; a wrong one: "Two-step token is invalid. Try again."
//   "newDevice": true    → (no two-step) the "New device verification required. Enter OTP sent to login email:" prompt,
//                          checked against "deviceOtp"; after one success the device is known ("knownDevice").
// On success stdout gets a session key (FAKE_LOGIN_SESSION) that the server must never keep. Every password login appends
// {passwordFile, fileMode, dirMode, fileExisted, passwordMatches, method, prompts, codeMatches} to fake-bw-logins.jsonl
// (once with phase "read" right after reading the password, again on exit)
// (never the password or a code).
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const dir = process.env.BITWARDENCLI_APPDATA_DIR;
if (!dir) {
	process.stderr.write("fake-bw: BITWARDENCLI_APPDATA_DIR is required\n");
	process.exit(2);
}
const stateFile = join(dir, "fake-bw.json");
const EMPTY = { loggedIn: false, password: "", folders: [], items: [] };
const load = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { ...EMPTY });
const save = (s) => writeFileSync(stateFile, JSON.stringify(s, null, 2));
const state0 = load();
{
	const { BW_CLIENTSECRET, ...env } = process.env;
	const secret = BW_CLIENTSECRET === undefined ? {} : { BW_CLIENTSECRET_SET: true, BW_CLIENTSECRET_MATCHES: BW_CLIENTSECRET === state0.apiKey?.clientSecret };
	appendFileSync(join(dir, "fake-bw-runs.jsonl"), `${JSON.stringify({ argv: process.argv.slice(2), env, ...secret })}\n`);
}

const args = process.argv.slice(2).filter((a) => a !== "--nointeraction");
const FAKE_LOGIN_SESSION = "FAKE-LOGIN-SESSION-KEY-must-not-be-kept-7f3a";

if (args[0] === "--version") {
	process.stdout.write("2026.11.1\n");
	process.exit(0);
}
if (args[0] === "status") {
	process.stdout.write(JSON.stringify({ serverUrl: state0.serverUrl ?? null, lastSync: null, userEmail: state0.loggedIn ? (state0.email ?? "owner@example.test") : undefined, status: state0.loggedIn ? "locked" : "unauthenticated" }));
	process.exit(0);
}
if (args[0] === "config" && args[1] === "server") {
	if (state0.loggedIn) {
		process.stderr.write("Logout required before server config update.\n");
		process.exit(1);
	}
	save({ ...state0, serverUrl: args[2] });
	process.stdout.write(`Saved setting \`config\`.\n`);
	process.exit(0);
}
if (args[0] === "login" && args[1] === "--apikey") {
	if (state0.loggedIn) {
		process.stderr.write(`You are already logged in as ${state0.email ?? "owner@example.test"}.\n`);
		process.exit(1);
	}
	const id = process.env.BW_CLIENTID;
	const secret = process.env.BW_CLIENTSECRET;
	if (!state0.apiKey || id !== state0.apiKey.clientId || secret !== state0.apiKey.clientSecret) {
		// Like real servers, the error may echo what it got (the server must never surface it).
		process.stderr.write(`client_id or client_secret is incorrect: ${id} ${secret}\n`);
		process.stdout.write(`invalid_client ${id} ${secret}\n`);
		process.exit(1);
	}
	save({ ...state0, loggedIn: true });
	process.stdout.write("You are logged in!\n");
	process.exit(0);
}
if (args[0] === "login" && !args.includes("--apikey")) {
	await passwordLogin();
}
if (args[0] === "logout") {
	if (!state0.loggedIn) {
		process.stderr.write("You are not logged in.\n");
		process.exit(1);
	}
	save({ ...state0, loggedIn: false });
	process.stdout.write("You have logged out.\n");
	process.exit(0);
}

async function passwordLogin() {
	const { statSync, readFileSync: read } = await import("node:fs");
	const { dirname } = await import("node:path");
	const { createInterface } = await import("node:readline");
	const canInteract = !process.argv.includes("--nointeraction");
	const opt = (name) => {
		const i = args.indexOf(name);
		return i === -1 ? undefined : args[i + 1];
	};
	const positional = [];
	for (let i = 1; i < args.length; i++) {
		if (args[i].startsWith("--")) {
			if (["--passwordfile", "--passwordenv", "--method", "--code"].includes(args[i])) i++;
			continue;
		}
		positional.push(args[i]);
	}
	const [email, positionalPassword] = positional;
	const record = { method: opt("--method") ?? null, prompts: [] };
	const done = (code, err, out) => {
		appendFileSync(join(dir, "fake-bw-logins.jsonl"), `${JSON.stringify(record)}\n`);
		if (err) process.stderr.write(`\u001b[91m${err}\u001b[39m\n`);
		if (out) process.stdout.write(out);
		process.exit(code);
	};
	if (state0.loggedIn) done(1, `You are already logged in as ${state0.email ?? "owner@example.test"}.`);
	if (!email || !email.includes("@")) done(1, "Email address is invalid.");
	let password = positionalPassword;
	const file = opt("--passwordfile");
	if (file) {
		record.passwordFile = file;
		try {
			record.fileMode = (statSync(file).mode & 0o777).toString(8);
			record.dirMode = (statSync(dirname(file)).mode & 0o777).toString(8);
			password = read(file, "utf8").split(/\r?\n/)[0];
			record.fileExisted = true;
		} catch {
			record.fileExisted = false;
		}
	} else if (opt("--passwordenv")) password = process.env[opt("--passwordenv")];
	record.passwordMatches = password === state0.password;
	// Written now too, so a bw killed at a prompt still leaves the record (the final one follows on exit).
	appendFileSync(join(dir, "fake-bw-logins.jsonl"), `${JSON.stringify({ ...record, phase: "read" })}\n`);
	if (!password) done(1, "Master password is required.");
	if (state0.captcha) done(1, "Captcha required. Please verify that you are human.");
	if (state0.rateLimited) done(1, "Rate limit exceeded. Try again later.");
	if (email !== state0.email || password !== state0.password) done(1, `Invalid master password. Confirm your email is correct and your account was created on bitwarden.com. (${email})`);

	// bw's prompts on a pipe: the message on stderr, the answer read from stdin and echoed back (like inquirer).
	const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
	const ask = async (message) => {
		record.prompts.push(message);
		if (!canInteract) return undefined;
		process.stderr.write(`? ${message} \u001b[17D\u001b[17C`);
		const next = await lines.next();
		if (next.done) return undefined;
		process.stderr.write(`\u001b[2K\u001b[G? ${message} ${next.value}\n`);
		return next.value.trim();
	};
	const state = load();
	const providers = state.twoFactor ?? [];
	if (providers.length > 0) {
		const method = opt("--method") === undefined ? undefined : Number(opt("--method"));
		let selected = providers.includes(method) ? method : providers.length === 1 ? providers[0] : undefined;
		if (selected === undefined) {
			if (!canInteract) done(1, "Login failed. No provider selected.");
			await ask("Two-step login method: (Use arrow keys)");
			done(1, "Login failed.");
		}
		let code = opt("--code");
		if (code === undefined && selected === 1) save({ ...load(), emailsSent: (load().emailsSent ?? 0) + 1 });
		code ??= await ask("Two-step login code:");
		if (!code) done(1, "Code is required.");
		record.codeMatches = code === state.codes?.[String(selected)];
		if (!record.codeMatches) done(1, "Two-step token is invalid. Try again.");
	} else if (state.newDevice && !state.knownDevice) {
		const otp = await ask("New device verification required. Enter OTP sent to login email:");
		if (!otp) done(1, "Code is required.");
		record.codeMatches = otp === state.deviceOtp;
		if (!record.codeMatches) done(1, "Invalid new device OTP. Try again.");
		save({ ...load(), knownDevice: true });
	}
	save({ ...load(), loggedIn: true, email });
	done(0, undefined, `You are logged in!\n\nTo unlock your vault, set your session key to the \`BW_SESSION\` environment variable. ex:\n$ export BW_SESSION="${FAKE_LOGIN_SESSION}"\n`);
}

if (args[0] !== "serve") {
	process.stderr.write(`fake-bw: unsupported command ${args.join(" ")}\n`);
	process.exit(2);
}
if (!state0.loggedIn) {
	process.stderr.write("You are not logged in.\n");
	process.exit(1);
}
const hostname = args[args.indexOf("--hostname") + 1] ?? "";
if (!hostname.startsWith("unix://")) {
	process.stderr.write("fake-bw: only unix sockets\n");
	process.exit(2);
}
const socket = hostname.slice("unix://".length);
let unlocked = false;
const delayMs = Number(state0.delayMs ?? 0);

const server = createServer(async (req, res) => {
	const chunks = [];
	for await (const c of req) chunks.push(c);
	let body;
	try {
		body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
	} catch {
		body = undefined;
	}
	appendFileSync(join(dir, "fake-bw-requests.jsonl"), `${JSON.stringify({ method: req.method, url: req.url, body })}\n`);
	if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
	const ok = (data) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ success: true, data }));
	};
	// Like the real bw: failures may echo request data (the server must never surface it).
	const fail = (message) => {
		res.writeHead(400, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ success: false, message: `${message} ${JSON.stringify(body ?? null)}` }));
	};
	if (req.headers.origin) return fail("origin not allowed");
	const url = new URL(req.url, "http://localhost");
	const state = load();
	if (url.pathname === "/status") return ok({ object: "template", template: { status: unlocked ? "unlocked" : "locked", userEmail: state.email ?? "owner@example.test" } });
	if (url.pathname === "/unlock" && req.method === "POST") {
		if (body?.password !== state.password) return fail("Invalid master password.");
		unlocked = true;
		return ok({ object: "message", title: "Your vault is now unlocked!", raw: "fake-session-key-not-for-use" });
	}
	if (url.pathname === "/lock" && req.method === "POST") {
		unlocked = false;
		return ok({ object: "message", title: "Your vault is locked." });
	}
	if (!unlocked) return fail("Vault is locked.");
	if (url.pathname === "/sync" && req.method === "POST") return state.failSync ? fail("Sync failed: network down.") : ok({ object: "message", title: "Syncing complete." });
	if (url.pathname === "/list/object/folders") return ok({ object: "list", data: state.folders.map((f) => ({ object: "folder", ...f })) });
	if (url.pathname === "/list/object/items") {
		const folderId = url.searchParams.get("folderid");
		return ok({ object: "list", data: state.items.filter((i) => folderId === null || i.folderId === folderId) });
	}
	const one = /^\/object\/item\/([^/]+)$/.exec(url.pathname);
	if (one && req.method === "GET") {
		const item = state.items.find((i) => i.id === decodeURIComponent(one[1]));
		return item ? ok(item) : fail("Not found.");
	}
	if (one && req.method === "PUT") {
		const at = state.items.findIndex((i) => i.id === decodeURIComponent(one[1]));
		if (at < 0) return fail("Not found.");
		if (state.failPuts > 0) {
			// A write refused like a sync conflict: the first `failPuts` PUTs fail.
			save({ ...state, failPuts: state.failPuts - 1 });
			return fail("The item was changed elsewhere.");
		}
		state.items[at] = body;
		save(state);
		return ok(body);
	}
	if (url.pathname === "/object/item" && req.method === "POST") {
		if (typeof body?.name !== "string") return fail("bad item");
		const item = { object: "item", ...body, id: randomUUID() };
		state.items.push(item);
		save(state);
		return ok(item);
	}
	return fail("Not found.");
});
server.listen(socket);
const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
