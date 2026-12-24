/** Small installs for the data import tests: a source with data, an empty target, and a writer of the file format. */
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { AuthStore } from "../src/auth/store.ts";
import { DataExport } from "../src/store/data-export.ts";
import type { DataImport, Uploader } from "../src/store/data-import.ts";

export const PASSWORD = "source-password-123456";
export const HOST_ROW = "INSERT INTO hosts (name, address, tier, source, created_at, updated_at) VALUES ('web-1', 'web.invalid', 'lab', 'owner-ui', 1, 1)";

export function put(dir: string, path: string, content: string | Buffer): void {
	mkdirSync(dirname(join(dir, path)), { recursive: true });
	writeFileSync(join(dir, path), content);
}

export function sql(dir: string, name: string, statement: string): void {
	const db = new DatabaseSync(join(dir, name));
	try {
		db.exec(statement);
	} finally {
		db.close();
	}
}

export function all(dir: string, name: string, query: string): Record<string, unknown>[] {
	const db = new DatabaseSync(join(dir, name), { readOnly: true });
	try {
		return db.prepare(query).all().map((row) => ({ ...row }));
	} finally {
		db.close();
	}
}

/** An install as after its first start: both databases, one admin with a password and a session. */
export async function install(dir: string, username: string): Promise<void> {
	const auth = new AuthStore(dir);
	try {
		const admin = await auth.setup(username, PASSWORD);
		auth.createSession(admin.userId);
	} finally {
		auth.close();
	}
	const durable = await openNodeSqliteDatabase(join(dir, "agent.sqlite"));
	await SqliteStorage.open(durable);
	await durable.close?.();
}

/** The records of the file format (src/store/data-export.ts), sealed with a new code. */
export function seal(records: [string, string | Buffer][], header: Record<string, unknown> = {}): { bytes: Buffer; code: string } {
	const parts: Buffer[] = [];
	for (const [path, content] of records) {
		const body = Buffer.from(content);
		const head = Buffer.from(JSON.stringify({ path, size: body.length }));
		const length = Buffer.alloc(4);
		length.writeUInt32BE(head.length);
		parts.push(length, head, body);
	}
	parts.push(Buffer.alloc(4));
	const key = randomBytes(32);
	const iv = randomBytes(12);
	const first = Buffer.from(`${JSON.stringify({ format: "jeffi-data", version: 1, app: "x", created: "x", iv: iv.toString("base64"), ...header })}\n`);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	cipher.setAAD(first);
	const sealed = Buffer.concat([cipher.update(gzipSync(Buffer.concat(parts))), cipher.final()]);
	return { bytes: Buffer.concat([first, sealed, cipher.getAuthTag()]), code: key.toString("base64url") };
}

export async function exportOf(dir: string): Promise<{ bytes: Buffer; code: string }> {
	const data = new DataExport({ dataDir: dir, appVersion: "1.0.0" });
	const { code } = await data.build();
	const bytes = readFileSync(data.ready()!.path);
	return { bytes, code };
}

export async function upload(data: DataImport, bytes: Buffer, parts = 1): Promise<string> {
	const size = Math.ceil(bytes.length / parts);
	let at = await data.append(bytes.subarray(0, size), 0);
	while (at.received < bytes.length) at = await data.append(bytes.subarray(at.received, at.received + size), at.received, at.id);
	return at.id;
}

export async function send(data: DataImport, file: { bytes: Buffer; code: string }, uploader: Uploader = {}): Promise<void> {
	await data.finish(await upload(data, file.bytes), file.code, uploader);
}

/** Every file below `dir` with its content, without `skip`. */
export function tree(dir: string, skip: RegExp = /(?!)/): Record<string, string> {
	const out: Record<string, string> = {};
	for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
		const path = relative(dir, join(entry.parentPath, entry.name));
		if (!skip.test(path) && statSync(join(dir, path)).isFile()) out[path] = readFileSync(join(dir, path), "base64");
	}
	return out;
}
