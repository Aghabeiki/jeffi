/** Smallest real pictures for the attachment tests, each carrying metadata that must not survive an upload. */
import { crc32, deflateSync } from "node:zlib";

export const SECRET_PLACE = "GPS-52.3702N-4.8952E";

const pngChunk = (type: string, data: Buffer) => {
	const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
	const out = Buffer.alloc(body.length + 8);
	out.writeUInt32BE(data.length, 0);
	body.copy(out, 4);
	out.writeUInt32BE(crc32(body), body.length + 4);
	return out;
};

export function png(width = 2, height = 2): Buffer {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 2, 0, 0, 0], 8);
	const pixels = deflateSync(Buffer.alloc((width * 3 + 1) * height));
	return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), pngChunk("IHDR", header), pngChunk("eXIf", Buffer.from(SECRET_PLACE)), pngChunk("tEXt", Buffer.from(`Comment\0${SECRET_PLACE}`)), pngChunk("IDAT", pixels), pngChunk("IEND", Buffer.alloc(0)), Buffer.from(SECRET_PLACE)]);
}

const segment = (marker: number, data: Buffer) => {
	const head = Buffer.from([0xff, marker, 0, 0]);
	head.writeUInt16BE(data.length + 2, 2);
	return Buffer.concat([head, data]);
};

/** Headers and two scans, as a progressive JPEG has them; enough for the reader, not for a decoder. */
export function jpeg(width = 3, height = 2): Buffer {
	const frame = Buffer.from([8, 0, 0, 0, 0, 1, 1, 0x11, 0]);
	frame.writeUInt16BE(height, 1);
	frame.writeUInt16BE(width, 3);
	const scan = Buffer.concat([segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.from([0x12, 0xff, 0x00, 0xff, 0xd3, 0x34])]);
	return Buffer.concat([
		Buffer.from([0xff, 0xd8]),
		segment(0xe0, Buffer.from("JFIF\0")),
		segment(0xe1, Buffer.from(`Exif\0\0${SECRET_PLACE}`)),
		segment(0xfe, Buffer.from(SECRET_PLACE)),
		segment(0xc2, frame),
		scan,
		segment(0xc4, Buffer.from([0, 0xff, 0xd9])),
		scan,
		Buffer.from([0xff, 0xd9]),
		// A camera's second picture after the end.
		Buffer.from([0xff, 0xd8]),
		segment(0xe1, Buffer.from(SECRET_PLACE)),
		Buffer.from([0xff, 0xd9]),
	]);
}

const riffChunk = (type: string, data: Buffer) => {
	const head = Buffer.alloc(8);
	head.write(type, "latin1");
	head.writeUInt32LE(data.length, 4);
	return Buffer.concat([head, data, Buffer.alloc(data.length % 2)]);
};

export function webp(width = 5, height = 4, extra: Buffer[] = []): Buffer {
	const header = Buffer.alloc(10);
	header[0] = 0x0c; // EXIF and XMP present
	header.writeUIntLE(width - 1, 4, 3);
	header.writeUIntLE(height - 1, 7, 3);
	const body = Buffer.concat([Buffer.from("WEBP"), riffChunk("VP8X", header), riffChunk("VP8 ", Buffer.alloc(11)), riffChunk("EXIF", Buffer.from(SECRET_PLACE)), riffChunk("XMP ", Buffer.from(SECRET_PLACE)), ...extra]);
	const head = Buffer.alloc(8);
	head.write("RIFF", "latin1");
	head.writeUInt32LE(body.length, 4);
	return Buffer.concat([head, body]);
}

export const animation = () => webp(5, 4, [riffChunk("ANMF", Buffer.alloc(16))]);
