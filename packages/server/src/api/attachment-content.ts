/**
 * What an uploaded file is, judged by its bytes and never by the name or type the sender gave: a PNG, JPEG or still
 * WebP picture (returned without EXIF, XMP and comments), or UTF-8 text.
 */
import { MAX_IMAGE_SIDE, MAX_TEXT_FILE_BYTES, UNSUPPORTED_FILE } from "@jeffi/shared/protocol";

export class AttachmentError extends Error {
	override name = "AttachmentError";
}

export type Inspected =
	| { kind: "image"; mimeType: "image/png" | "image/jpeg" | "image/webp"; bytes: Buffer; width: number; height: number }
	| { kind: "text"; mimeType: "text/plain"; bytes: Buffer };

type Picture = { bytes: Buffer; width: number; height: number };

const damaged = () => new AttachmentError("This picture is damaged.");

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_METADATA: ReadonlySet<string> = new Set(["eXIf", "tEXt", "zTXt", "iTXt", "tIME"]);

function png(data: Buffer): Picture {
	const kept: Buffer[] = [PNG_SIGNATURE];
	let at = PNG_SIGNATURE.length;
	let width = 0;
	let height = 0;
	while (at + 12 <= data.length) {
		const end = at + 12 + data.readUInt32BE(at);
		const type = data.toString("latin1", at + 4, at + 8);
		if (end > data.length) break;
		if (type === "IHDR") [width, height] = [data.readUInt32BE(at + 8), data.readUInt32BE(at + 12)];
		if (!PNG_METADATA.has(type)) kept.push(data.subarray(at, end));
		if (type === "IEND") return { bytes: Buffer.concat(kept), width, height };
		at = end;
	}
	throw damaged();
}

/** Segments kept: all but the application and comment ones (EXIF, XMP, maker notes); JFIF and Adobe's colour note stay. */
const jpegKeeps = (marker: number): boolean => marker === 0xe0 || marker === 0xee || !(marker >= 0xe1 && marker <= 0xef) && marker !== 0xfe;
const isFrame = (marker: number): boolean => marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);

/** Where the compressed data after a scan header ends: the next marker that is not stuffing or a restart. */
function scanEnd(data: Buffer, from: number): number {
	for (let at = data.indexOf(0xff, from); at >= 0 && at + 1 < data.length; at = data.indexOf(0xff, at + 1)) {
		const next = data[at + 1]!;
		if (next !== 0 && next !== 0xff && !(next >= 0xd0 && next <= 0xd7)) return at;
	}
	throw damaged();
}

/** Ends at the first end marker: whatever a camera appended after it (more pictures, with their own EXIF) is dropped. */
function jpeg(data: Buffer): Picture {
	const kept: Buffer[] = [data.subarray(0, 2)];
	let at = 2;
	let width = 0;
	let height = 0;
	while (at + 2 <= data.length) {
		if (data[at] !== 0xff) break;
		const marker = data[at + 1]!;
		if (marker === 0xff) {
			at++;
			continue;
		}
		if (marker === 0xd9) return { bytes: Buffer.concat([...kept, data.subarray(at, at + 2)]), width, height };
		if (at + 4 > data.length) break;
		let end = at + 2 + data.readUInt16BE(at + 2);
		if (end > data.length) break;
		if (isFrame(marker) && end >= at + 9) [height, width] = [data.readUInt16BE(at + 5), data.readUInt16BE(at + 7)];
		if (marker === 0xda) end = scanEnd(data, end);
		if (jpegKeeps(marker)) kept.push(data.subarray(at, end));
		at = end;
	}
	throw damaged();
}

const WEBP_METADATA: ReadonlySet<string> = new Set(["EXIF", "XMP "]);

function webpSize(type: string, body: Buffer): [number, number] | undefined {
	if (type === "VP8X" && body.length >= 10) return [body.readUIntLE(4, 3) + 1, body.readUIntLE(7, 3) + 1];
	if (type === "VP8 " && body.length >= 10) return [body.readUInt16LE(6) & 0x3fff, body.readUInt16LE(8) & 0x3fff];
	if (type === "VP8L" && body.length >= 5) {
		const bits = body.readUInt32LE(1);
		return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
	}
	return undefined;
}

function webp(data: Buffer): Picture {
	const kept: Buffer[] = [];
	let size: [number, number] | undefined;
	const end = Math.min(data.length, data.readUInt32LE(4) + 8);
	for (let at = 12; at + 8 <= end; ) {
		const type = data.toString("latin1", at, at + 4);
		const length = data.readUInt32LE(at + 4);
		const next = at + 8 + length + (length % 2);
		if (next > end) throw damaged();
		if (type === "ANIM" || type === "ANMF") throw new AttachmentError("Animated pictures are not supported.");
		if (!WEBP_METADATA.has(type)) {
			const chunk = Buffer.from(data.subarray(at, next));
			// The header's EXIF and XMP flags go with their chunks.
			if (type === "VP8X" && length >= 10) chunk[8] = chunk[8]! & ~0x0c;
			size ??= webpSize(type, chunk.subarray(8));
			kept.push(chunk);
		}
		at = next;
	}
	if (size === undefined) throw damaged();
	const body = Buffer.concat(kept);
	const head = Buffer.from(data.subarray(0, 12));
	head.writeUInt32LE(body.length + 4, 4);
	return { bytes: Buffer.concat([head, body]), width: size[0], height: size[1] };
}

const PICTURES = [
	{ mimeType: "image/png", read: png, is: (d: Buffer) => d.subarray(0, 8).equals(PNG_SIGNATURE) },
	{ mimeType: "image/jpeg", read: jpeg, is: (d: Buffer) => d[0] === 0xff && d[1] === 0xd8 && d[2] === 0xff },
	{ mimeType: "image/webp", read: webp, is: (d: Buffer) => d.length >= 12 && d.toString("latin1", 0, 4) === "RIFF" && d.toString("latin1", 8, 12) === "WEBP" },
] as const;

/** Bytes a text file does not hold: controls other than tab, newline, form feed, carriage return and ESC (coloured logs). */
const BINARY = /[\x00-\x08\x0b\x0e-\x1a\x1c-\x1f]/;

function text(data: Buffer): Inspected {
	let decoded: string | undefined;
	try {
		decoded = new TextDecoder("utf-8", { fatal: true }).decode(data);
	} catch {
		// Not UTF-8: refused below.
	}
	// A PDF can be plain ASCII and is still not a text file.
	if (decoded === undefined || decoded === "" || BINARY.test(decoded) || decoded.startsWith("%PDF-")) throw new AttachmentError(UNSUPPORTED_FILE);
	if (data.length > MAX_TEXT_FILE_BYTES) throw new AttachmentError(`A text file can be at most ${MAX_TEXT_FILE_BYTES / 1024} KB.`);
	return { kind: "text", mimeType: "text/plain", bytes: Buffer.from(decoded) };
}

export function inspectAttachment(data: Buffer): Inspected {
	const picture = PICTURES.find((p) => p.is(data));
	if (picture === undefined) return text(data);
	const { bytes, width, height } = picture.read(data);
	if (width < 1 || height < 1) throw damaged();
	if (width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE) throw new AttachmentError(`A picture can be at most ${MAX_IMAGE_SIDE} pixels on a side.`);
	return { kind: "image", mimeType: picture.mimeType, bytes, width, height };
}

/** A file's name as it is shown and told to the model: no folders, controls, direction overrides or markup characters. */
export function cleanName(name: string, redact: (text: string) => string): string {
	const base = name.split(/[\\/]/).at(-1) ?? "";
	const clean = base.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>"]/gu, "").trim();
	// By code points: half an emoji would be a name no download header can carry.
	return [...redact(clean)].slice(0, 120).join("") || "file";
}
