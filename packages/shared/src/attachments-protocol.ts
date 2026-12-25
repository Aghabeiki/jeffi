/**
 * Files attached to a chat message. The browser uploads each one first (`POST ATTACHMENTS_PATH?conversationId=&name=`,
 * raw bytes) and names the returned ids in `submit.attachments`. Sent files are part of the message they came with and
 * are read back by `attachmentPath`.
 */
export const MAX_ATTACHMENTS = 5;
/** A photo the browser accepts, before it shrinks it. */
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
/** The longest side the browser shrinks a photo to. */
export const PHOTO_SIDE = 1568;
/** What the server accepts of a picture: its bytes and its longest side. */
export const MAX_IMAGE_BYTES = 3_500_000;
export const MAX_IMAGE_SIDE = 2048;
export const MAX_TEXT_FILE_BYTES = 256 * 1024;
/** All text files of one message together. */
export const MAX_TEXT_TOTAL_BYTES = 512 * 1024;
export const UNSUPPORTED_FILE = "Only photos (PNG, JPEG, WebP, GIF) and text files can be attached. PDF, office files and archives are not supported yet.";

export type Attachment = {
	kind: "image" | "text";
	name: string;
	size: number;
	/** Pictures only. */
	width?: number;
	height?: number;
};

/** An uploaded file waiting to be sent. */
export type UploadedAttachment = Attachment & {
	id: string;
};

export const ATTACHMENTS_PATH = "/api/attachments";

/** The file at `index` of the message `itemId`. */
export const attachmentPath = (conversationId: string, itemId: string, index: number): `/${string}` => `${ATTACHMENTS_PATH}/${conversationId}/${itemId}/${index}`;
