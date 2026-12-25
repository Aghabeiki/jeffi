/** Attached files on a running server: upload, send, read back, and everything that happens to the message that holds them. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { attachmentPath, type ServerFrame, type UploadedAttachment, type UserItem } from "@jeffi/shared/protocol";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app.ts";
import { applyPendingImport, DataImport } from "../src/store/data-import.ts";
import { exportOf, install, send } from "./data-import-rig.ts";
import { realGuard } from "./brain-helpers.ts";
import { jpeg, png, SECRET_PLACE } from "./attachment-helpers.ts";
import { auditFilesText } from "./secret-leaks.ts";
import { answer, boot, type Faux, fauxModels, removeDir, sessionCookie, TestClient, tempDir, waitFor } from "./helpers.ts";

let app: App | undefined;
const dirs: string[] = [];
const clients: TestClient[] = [];

async function stop() {
	for (const client of clients.splice(0)) client.close();
	await app?.close();
	app = undefined;
}
afterEach(async () => {
	await stop();
	for (const dir of dirs.splice(0)) await removeDir(dir);
});

const newDir = async () => {
	const dir = await tempDir("jeffi-attach-");
	dirs.push(dir);
	return dir;
};

const logsText = (dir: string) => {
	const logs = join(dir, "logs");
	return existsSync(logs) ? readdirSync(logs).map((n) => readFileSync(join(logs, n), "utf8")).join("") : "";
};

/** What the model was last asked, as JSON. */
let asked = "";
const answering = (faux: Faux, times = 20) =>
	faux.faux.setResponses(
		Array.from({ length: times }, () => (context: { messages: unknown }) => {
			asked = JSON.stringify(context.messages);
			return answer("Seen.");
		}),
	);

async function start(dir: string, faux = fauxModels()) {
	answering(faux);
	app = await boot({ dataDir: dir, guard: realGuard(dir), faux });
	const cookie = await sessionCookie(app.url);
	const client = await TestClient.connect(app.url, cookie);
	clients.push(client);
	await client.next((f) => f.type === "hello");
	return { client, cookie, url: app.url };
}
type Session = Awaited<ReturnType<typeof start>>;

type Request = Parameters<TestClient["request"]>[0];
async function ok<T = Record<string, string>>(client: TestClient, frame: Request): Promise<T> {
	const ack = await client.request(frame);
	if (!ack.ok) throw new Error(ack.error);
	return ack.data as T;
}
const refusal = async (client: TestClient, frame: Request) => {
	const ack = await client.request(frame);
	return ack.ok ? "" : ack.error;
};
const newChat = async (client: TestClient) => (await ok(client, { type: "new_conversation" })).conversationId!;

const uploadRaw = (s: { url: string; cookie: string }, chat: string, name: string, body: Buffer | string, origin = s.url) =>
	fetch(`${s.url}/api/attachments?conversationId=${chat}&name=${encodeURIComponent(name)}`, { method: "POST", headers: { cookie: s.cookie, Origin: origin }, body: new Uint8Array(Buffer.from(body)) });
async function upload(s: { url: string; cookie: string }, chat: string, name: string, body: Buffer | string): Promise<UploadedAttachment> {
	const res = await uploadRaw(s, chat, name, body);
	if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
	return (await res.json()) as UploadedAttachment;
}

const userItems = async (client: TestClient, chat: string): Promise<UserItem[]> => {
	const from = client.frames.length;
	await ok(client, { type: "unsubscribe", conversationId: chat } as Request).catch(() => undefined);
	await ok(client, { type: "subscribe", conversationId: chat } as Request);
	const snapshot = await client.next<Extract<ServerFrame, { type: "snapshot" }>>((f) => f.type === "snapshot" && f.conversationId === chat, 10_000, from);
	return snapshot.items.filter((i): i is UserItem => i.type === "user");
};

const idle = (chat: string) => waitFor(async () => (await app!.runtime.listConversations()).find((c) => c.id === chat)?.status === "idle", 20_000, "idle");

/** Send a message and wait for the answer to it. */
async function say(s: Session, chat: string, text: string, files: UploadedAttachment[] = []) {
	asked = "";
	await ok(s.client, { type: "submit", conversationId: chat, text, requestId: `r-${Math.random()}`, ...(files.length === 0 ? {} : { attachments: files.map((f) => f.id) }) });
	await waitFor(() => asked !== "", 20_000, "model request");
	await idle(chat);
}

const PICTURE = png(40, 30);
const NOTES = "shopping: oat milk\nwifi: on the fridge";
async function sendBoth(s: Session, chat: string, text = "what is on these?") {
	const files = [await upload(s, chat, "photo.png", PICTURE), await upload(s, chat, "notes.txt", NOTES)];
	await say(s, chat, text, files);
	return files;
}

const read = (s: { url: string; cookie: string }, chat: string, item: string, index: number) => fetch(`${s.url}${attachmentPath(chat, item, index)}`, { headers: { cookie: s.cookie } });
/** Every byte of every database file. */
const databases = (dir: string) => Buffer.concat(readdirSync(dir).filter((n) => n.startsWith("agent.sqlite")).map((n) => readFileSync(join(dir, n))));

describe("a message with files", () => {
	it("reaches the model as a picture and as fenced text, and the transcript names them without their content", async () => {
		const s = await start(await newDir());
		const chat = await newChat(s.client);
		await sendBoth(s, chat);
		expect(asked).toContain('"type":"image"');
		expect(asked).toContain('<untrusted source=\\"attachment\\" name=\\"notes.txt\\">\\nshopping: oat milk');
		expect(asked).not.toContain(SECRET_PLACE);
		const [item] = await userItems(s.client, chat);
		expect(item!.text).toBe("what is on these?");
		expect(item!.attachments).toEqual([
			{ kind: "image", name: "photo.png", size: expect.any(Number), width: 40, height: 30 },
			{ kind: "text", name: "notes.txt", size: Buffer.byteLength(NOTES) },
		]);
		expect(JSON.stringify(s.client.frames)).not.toContain("oat milk");
	});

	it("may have only files; the chat is then named by their kind and never by a file's name", async () => {
		const s = await start(await newDir());
		const chat = await newChat(s.client);
		await say(s, chat, "", [await upload(s, chat, "passport-scan.jpg", jpeg())]);
		expect((await userItems(s.client, chat))[0]).toMatchObject({ text: "", attachments: [{ name: "passport-scan.jpg" }] });
		expect((await app!.runtime.listConversations()).find((c) => c.id === chat)!.title).toBe("Picture");
		expect(await refusal(s.client, { type: "submit", conversationId: chat, text: " ", requestId: "empty" })).toBe("text is empty");
	});

	it("is served back only as a picture or a plain-text download", async () => {
		const s = await start(await newDir());
		const chat = await newChat(s.client);
		const page = "<html><script>alert(1)</script></html>";
		await say(s, chat, "a page", [await upload(s, chat, "page.html", page), await upload(s, chat, "p.png", PICTURE)]);
		const [item] = await userItems(s.client, chat);
		const html = await read(s, chat, item!.id, 0);
		expect(html.headers.get("content-type")).toBe("text/plain; charset=utf-8");
		expect(html.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''page.html");
		expect(html.headers.get("x-content-type-options")).toBe("nosniff");
		expect(html.headers.get("content-security-policy")).toContain("sandbox");
		expect(await html.text()).toBe(page);
		const picture = await read(s, chat, item!.id, 1);
		expect(picture.headers.get("content-type")).toBe("image/png");
		expect(Buffer.from(await picture.arrayBuffer()).includes(SECRET_PLACE)).toBe(false);
		const again = await fetch(`${s.url}${attachmentPath(chat, item!.id, 1)}`, { headers: { cookie: s.cookie, "If-None-Match": picture.headers.get("etag")! } });
		expect(again.status).toBe(304);
		expect((await read(s, chat, item!.id, 2)).status).toBe(404);
		expect((await read(s, chat, "999999", 0)).status).toBe(404);
	});

	it("is one person's and one chat's: nobody else can upload there, use an upload or read a file", async () => {
		const s = await start(await newDir());
		const chat = await newChat(s.client);
		const other = app!.runtime.auth.upsertHaUser({ haUserId: "ha-robin", username: "robin", displayName: "Robin", isHaAdmin: false });
		const robin = { url: s.url, cookie: `jeffi_session=${app!.runtime.auth.createSession(other.userId).id}` };
		const robinClient = await TestClient.connect(s.url, robin.cookie);
		clients.push(robinClient);
		await robinClient.next((f) => f.type === "hello");

		expect((await uploadRaw({ url: s.url, cookie: "" }, chat, "a.txt", "a")).status).toBe(401);
		expect((await uploadRaw(s, chat, "a.txt", "a", "https://evil.example")).status).toBe(403);
		expect((await uploadRaw(robin, chat, "a.txt", "a")).status).toBe(404);
		expect((await uploadRaw(s, "424242", "a.txt", "a")).status).toBe(404);
		expect((await uploadRaw(s, chat, "a.zip", "PK\x03\x04\x00")).status).toBe(400);
		expect((await uploadRaw(s, chat, "big.txt", Buffer.alloc(4_000_000, "a"))).status).toBe(413);

		const mine = await upload(s, chat, "mine.txt", "mine");
		const robins = await newChat(robinClient);
		expect(await refusal(robinClient, { type: "submit", conversationId: robins, text: "x", requestId: "steal", attachments: [mine.id] })).toMatch(/no longer on the server/);
		expect((await fetch(`${s.url}/api/attachments/${mine.id}`, { method: "DELETE", headers: { cookie: robin.cookie, Origin: s.url } })).status).toBe(200);
		await say(s, chat, "still mine", [mine]);
		const [item] = await userItems(s.client, chat);
		expect((await read(robin, chat, item!.id, 0)).status).toBe(404);

		// A household chat is read by members; a member's own files work like anyone's.
		await say({ ...robin, client: robinClient }, robins, "my list", [await upload(robin, robins, "list.txt", "eggs")]);
		const [theirs] = await userItems(robinClient, robins);
		expect((await read(robin, robins, theirs!.id, 0)).status).toBe(200);
	});

	it("answers a re-sent submit with the same submission", async () => {
		const s = await start(await newDir());
		const chat = await newChat(s.client);
		const file = await upload(s, chat, "a.txt", "a");
		const frame = { type: "submit" as const, conversationId: chat, text: "once", requestId: "same", attachments: [file.id] };
		const first = await ok(s.client, frame);
		await idle(chat);
		expect(await ok(s.client, frame)).toEqual(first);
		expect(await userItems(s.client, chat)).toHaveLength(1);
		const twice = { ...frame, requestId: "parallel", attachments: [(await upload(s, chat, "b.txt", "b")).id] };
		const [one, two] = await Promise.all([ok(s.client, twice), ok(s.client, twice)]);
		expect(one).toEqual(two);
		await idle(chat);
		expect(await userItems(s.client, chat)).toHaveLength(2);
	});

	it("answers a submit that is sent again after a restart, when its files have left the waiting room", async () => {
		const dir = await newDir();
		let s = await start(dir);
		const chat = await newChat(s.client);
		const frame = { type: "submit" as const, conversationId: chat, text: "once", requestId: "again", attachments: [(await upload(s, chat, "a.txt", "a")).id] };
		const first = await ok(s.client, frame);
		await idle(chat);
		await stop();
		s = await start(dir);
		expect(await ok(s.client, frame)).toEqual(first);
		expect(await userItems(s.client, chat)).toHaveLength(1);
	});

	it("rewinds to a message with five files again and again, while many uploads wait", async () => {
		const s = await start(await newDir());
		const chat = await newChat(s.client);
		const files = [];
		for (let i = 0; i < 5; i++) files.push(await upload(s, chat, `${i}.txt`, String(i)));
		await say(s, chat, "five", files);
		const [item] = await userItems(s.client, chat);
		const before = (await app!.runtime.listConversations()).length;
		for (let i = 0; i < 3; i++) {
			const back = await ok<{ attachments: UploadedAttachment[] }>(s.client, { type: "conversation_rewind", conversationId: chat, entryId: item!.id });
			expect(back.attachments).toHaveLength(5);
		}
		expect(await app!.runtime.listConversations()).toHaveLength(before + 3);
		expect((await uploadRaw(s, chat, "one-more.txt", "x")).status).toBe(200);
	});

	it("never loses a picture to a model that cannot see it: the send is refused and says why", async () => {
		const faux = fauxModels();
		const blind = fauxProvider({ models: [{ id: "faux-1", name: "Blind", input: ["text"] }] });
		const models = createModels();
		models.setProvider(blind.provider);
		const s = await start(await newDir(), { faux: blind, setup: { ...faux.setup, models } });
		const chat = await newChat(s.client);
		const file = await upload(s, chat, "p.png", PICTURE);
		expect(await refusal(s.client, { type: "submit", conversationId: chat, text: "look", requestId: "b1", attachments: [file.id] })).toBe("Blind cannot see pictures. Remove the picture or pick another model.");
		expect(await userItems(s.client, chat)).toHaveLength(0);
		await say(s, chat, "text files are fine", [await upload(s, chat, "a.txt", "a")]);
	});
});

describe("the files stay with their message", () => {
	it("while it is queued, and leave with it when it is withdrawn", async () => {
		const dir = await newDir();
		const faux = fauxModels();
		const s = await start(dir, faux);
		const chat = await newChat(s.client);
		let release!: () => void;
		const held = new Promise<void>((done) => (release = done));
		faux.faux.setResponses([async () => (await held, answer("first")), ...Array.from({ length: 3 }, () => (c: { messages: unknown }) => ((asked = JSON.stringify(c.messages)), answer("next")))]);
		await ok(s.client, { type: "submit", conversationId: chat, text: "go", requestId: "go" });
		const queue = async () => {
			const from = s.client.frames.length;
			await ok(s.client, { type: "subscribe", conversationId: chat } as Request);
			return (await s.client.next<Extract<ServerFrame, { type: "snapshot" }>>((f) => f.type === "snapshot" && f.conversationId === chat, 10_000, from)).live.queue;
		};
		const file = await upload(s, chat, "queued.txt", "QUEUED-BODY");
		await ok(s.client, { type: "submit", conversationId: chat, text: "", requestId: "q1", attachments: [file.id] });
		const drop = await upload(s, chat, "dropped.txt", "DROPPED-BODY");
		await ok(s.client, { type: "submit", conversationId: chat, text: "never mind", requestId: "q2", attachments: [drop.id] });
		const waiting = await queue();
		expect(waiting.map((q) => [q.text, q.attachments?.map((a) => a.name)])).toEqual([
			["", ["queued.txt"]],
			["never mind", ["dropped.txt"]],
		]);
		await ok(s.client, { type: "withdraw", conversationId: chat, queuedId: waiting[1]!.id });
		release();
		await waitFor(() => asked.includes("QUEUED-BODY"), 20_000, "follow-up");
		await idle(chat);
		expect(asked).not.toContain("DROPPED-BODY");
		expect((await userItems(s.client, chat)).map((i) => i.attachments?.[0]?.name)).toEqual([undefined, "queued.txt"]);
		await stop();
		expect(databases(dir).includes("DROPPED-BODY")).toBe(false);
	});

	it("in a fork, after a rewind (waiting with its text) and after a restart", async () => {
		const dir = await newDir();
		let s = await start(dir);
		const chat = await newChat(s.client);
		await sendBoth(s, chat, "first");
		const [item] = await userItems(s.client, chat);

		const copy = (await ok(s.client, { type: "conversation_fork", conversationId: chat })).conversationId!;
		const [copied] = await userItems(s.client, copy);
		expect(copied!.attachments).toEqual(item!.attachments);
		expect(await (await read(s, copy, copied!.id, 1)).text()).toBe(NOTES);

		const back = await ok<{ conversationId: string; text: string; attachments: UploadedAttachment[] }>(s.client, { type: "conversation_rewind", conversationId: chat, entryId: item!.id });
		expect(back.text).toBe("first");
		expect(back.attachments.map((a) => a.name)).toEqual(["photo.png", "notes.txt"]);
		await say(s, back.conversationId, back.text, back.attachments);
		expect(asked).toContain("shopping: oat milk");
		expect(asked).toContain('"type":"image"');

		await stop();
		s = await start(dir);
		const [after] = await userItems(s.client, chat);
		expect(await (await read(s, chat, after!.id, 1)).text()).toBe(NOTES);
		await say(s, chat, "and now?");
		expect(asked).toContain("shopping: oat milk");
	});

	it("through compaction: the summary request carries no picture bytes and the file stays readable", async () => {
		const faux = fauxModels();
		const s = await start(await newDir(), faux);
		const chat = await newChat(s.client);
		await sendBoth(s, chat, "keep this");
		for (let i = 0; i < 3; i++) await say(s, chat, `filler ${i} ${"word ".repeat(9000)}`);
		const [item] = await userItems(s.client, chat);
		asked = "";
		await ok(s.client, { type: "compact", conversationId: chat });
		await waitFor(() => asked !== "", 20_000, "summary request");
		await idle(chat);
		expect(asked).toContain("keep this");
		expect(asked).not.toContain(PICTURE.subarray(0, 8).toString("base64").slice(0, 10));
		expect((await read(s, chat, item!.id, 0)).status).toBe(200);
	});

	it("into an export and out of an import", async () => {
		const from = await newDir();
		let s = await start(from);
		const chat = await newChat(s.client);
		await sendBoth(s, chat);
		const [item] = await userItems(s.client, chat);
		await stop();
		const file = await exportOf(from);
		const to = await newDir();
		await install(to, "new-admin");
		await send(new DataImport({ dataDir: to }), file);
		expect(applyPendingImport(to)).toBe(true);
		// The source's admin signs in: the test's cookie cache is per address.
		s = await start(to);
		expect(await (await read(s, chat, item!.id, 1)).text()).toBe(NOTES);
		expect((await read(s, chat, item!.id, 0)).status).toBe(200);
	});

	it("and are removed for real with the chat", async () => {
		const dir = await newDir();
		const s = await start(dir);
		const chat = await newChat(s.client);
		await sendBoth(s, chat);
		const [item] = await userItems(s.client, chat);
		const served = Buffer.from(await (await read(s, chat, item!.id, 0)).arrayBuffer());
		const base64 = served.toString("base64").slice(0, 40);
		expect(databases(dir).includes("oat milk")).toBe(true);
		expect(databases(dir).includes(base64)).toBe(true);
		await ok(s.client, { type: "conversation_delete", conversationId: chat });
		expect((await read(s, chat, item!.id, 0)).status).toBe(404);
		expect(databases(dir).includes("oat milk")).toBe(false);
		expect(databases(dir).includes(base64)).toBe(false);
		// Neither a file's content nor its name is in the audit log or the diagnostic logs.
		await stop();
		const written = `${await auditFilesText(dir)}${logsText(dir)}`;
		expect(written).toContain("owner deleted chat");
		expect(written).not.toMatch(/oat milk|notes\.txt|photo\.png/);
	});
});
