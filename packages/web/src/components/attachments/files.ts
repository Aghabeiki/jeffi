import type { Attachment } from "@jeffi/shared/protocol";

export function fileSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** "photo.jpg, notes.txt" for a place that only names what a message carries. */
export const fileNames = (attachments: readonly Attachment[] | undefined): string => (attachments ?? []).map((a) => a.name).join(", ");
