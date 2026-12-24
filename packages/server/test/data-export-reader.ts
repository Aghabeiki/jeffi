/** A reader of the data export file, written from its description (src/store/data-export.ts). The app has none. */
import { createDecipheriv } from "node:crypto";
import { gunzipSync } from "node:zlib";

export interface ExportContents {
	header: { format: string; version: number; app: string; created: string; iv: string };
	files: Map<string, Buffer>;
}

export function readExportFile(file: Buffer, code: string): ExportContents {
	const end = file.indexOf("\n") + 1;
	const header = JSON.parse(file.subarray(0, end).toString("utf8")) as ExportContents["header"];
	const decipher = createDecipheriv("aes-256-gcm", Buffer.from(code, "base64url"), Buffer.from(header.iv, "base64"));
	decipher.setAAD(file.subarray(0, end));
	decipher.setAuthTag(file.subarray(-16));
	const plain = gunzipSync(Buffer.concat([decipher.update(file.subarray(end, -16)), decipher.final()]));
	const files = new Map<string, Buffer>();
	let at = 0;
	for (;;) {
		const length = plain.readUInt32BE(at);
		at += 4;
		if (length === 0) break;
		const { path, size } = JSON.parse(plain.subarray(at, at + length).toString("utf8")) as { path: string; size: number };
		at += length;
		if (files.has(path) || at + size > plain.length) throw new Error(`bad record ${path}`);
		files.set(path, plain.subarray(at, at + size));
		at += size;
	}
	if (at !== plain.length) throw new Error("bytes after the end record");
	return { header, files };
}
