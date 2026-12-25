/**
 * Loaded when a first file is picked: check it, shrink a photo (which also leaves its EXIF data behind, location
 * included) and upload it. The server checks everything again.
 */
import { ATTACHMENTS_PATH, MAX_PHOTO_BYTES, MAX_TEXT_FILE_BYTES, PHOTO_SIDE, type UploadedAttachment, UNSUPPORTED_FILE } from "@jeffi/shared/protocol";
import { appPath } from "../../lib/base-url.ts";

const PHOTO = /^image\/(png|jpeg|webp|gif)$/;
/** Refused before any upload, so a large one is not told it is a text file that is too large. */
const NOT_TEXT = /\.(pdf|docx?|xlsx?|pptx?|odt|ods|odp|zip|gz|tgz|tar|7z|rar|heic|heif|bmp|tiff?|mp[34]|mov)$/i;
/** A screenshot larger than this as PNG goes as JPEG. */
const PNG_KEEP_BYTES = 1_500_000;
const JPEG_QUALITY = 0.85;

/** The size a photo is sent at: its longest side at most `PHOTO_SIDE`, never enlarged. */
export function shrunkSize(width: number, height: number): { width: number; height: number } {
	const scale = Math.min(1, PHOTO_SIDE / Math.max(width, height));
	return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

const encode = (canvas: HTMLCanvasElement, type: string) => new Promise<Blob | null>((done) => canvas.toBlob(done, type, JPEG_QUALITY));

/** A PNG or JPEG of the photo's first frame, upright and at most `PHOTO_SIDE` wide or high. */
async function shrink(file: File): Promise<Blob> {
	if (file.size > MAX_PHOTO_BYTES) throw new Error(`A photo can be at most ${MAX_PHOTO_BYTES / 1024 / 1024} MB.`);
	const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => {
		throw new Error("This picture can't be read.");
	});
	const canvas = document.createElement("canvas");
	Object.assign(canvas, shrunkSize(bitmap.width, bitmap.height));
	const draw = canvas.getContext("2d")!;
	draw.imageSmoothingQuality = "high";
	draw.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
	bitmap.close();
	let blob = file.type === "image/jpeg" ? null : await encode(canvas, "image/png");
	if (blob === null || blob.size > PNG_KEEP_BYTES) {
		// JPEG has no transparency: what was see-through becomes white, not black.
		draw.globalCompositeOperation = "destination-over";
		draw.fillStyle = "#fff";
		draw.fillRect(0, 0, canvas.width, canvas.height);
		blob = await encode(canvas, "image/jpeg");
	}
	if (blob === null) throw new Error("This picture can't be read.");
	return blob;
}

/** The bytes to upload for a picked file. */
export async function prepare(file: File): Promise<Blob> {
	if (PHOTO.test(file.type)) return shrink(file);
	if (NOT_TEXT.test(file.name) || file.type === "application/pdf") throw new Error(UNSUPPORTED_FILE);
	if (file.size > MAX_TEXT_FILE_BYTES) throw new Error(`A text file can be at most ${MAX_TEXT_FILE_BYTES / 1024} KB.`);
	return file;
}

export async function upload(conversationId: string, name: string, body: Blob): Promise<UploadedAttachment> {
	const query = new URLSearchParams({ conversationId, name });
	const response = await fetch(appPath(`${ATTACHMENTS_PATH}?${query.toString()}` as `/${string}`), { method: "POST", body }).catch(() => {
		throw new Error("Could not upload. Check the connection and add the file again.");
	});
	const answer = (await response.json().catch(() => ({}))) as UploadedAttachment & { error?: string };
	if (!response.ok) throw new Error(answer.error ?? `Could not upload (${response.status}).`);
	return answer;
}

export function discard(id: string): void {
	// Nothing to do on failure: the server drops unsent files by itself.
	void fetch(appPath(`${ATTACHMENTS_PATH}/${id}`), { method: "DELETE" }).catch(() => undefined);
}
