/** The files waiting in the composer, per chat. Checking and uploading (upload.ts) is loaded with the first file. */
import { MAX_ATTACHMENTS, type UploadedAttachment } from "@jeffi/shared/protocol";
import { useCallback, useEffect, useRef, useState } from "react";

export interface Chip {
	key: number;
	conversationId: string;
	name: string;
	size: number;
	isImage: boolean;
	/** A picture to show in the chip. */
	preview?: string;
	uploaded?: UploadedAttachment;
	error?: string;
}

/** A file the server already holds for a chat (a rewound message's). */
export type Restored = UploadedAttachment & { preview?: string };

/** Every file shown goes with the message: while one cannot, it is not sent. None is left behind without a word. */
export const holdsSend = (chips: readonly Chip[], sees: boolean): boolean => chips.some((c) => !c.uploaded || c.error !== undefined || (c.isImage && !sees));

/** The files a paste brings. Copied text often carries a picture of itself along: then the text is what was meant. */
export const pastedFiles = (data: { files: Iterable<File>; types: readonly string[] }): File[] => (data.types.includes("text/plain") ? [] : [...data.files]);

const release = (chip: Chip) => chip.preview?.startsWith("blob:") && URL.revokeObjectURL(chip.preview);

export function useAttachments(conversationId: string | undefined, toast: (text: string, level: "error") => void) {
	const [all, setAll] = useState<Chip[]>([]);
	const latest = useRef(all);
	latest.current = all;
	const nextKey = useRef(0);
	useEffect(() => () => latest.current.forEach(release), []);
	const chips = all.filter((c) => c.conversationId === conversationId);

	const patch = (key: number, change: Partial<Chip>) => setAll((list) => list.map((c) => (c.key === key ? { ...c, ...change } : c)));

	const add = useCallback(
		(files: Iterable<File>) => {
			if (conversationId === undefined) return;
			let room = MAX_ATTACHMENTS - latest.current.filter((c) => c.conversationId === conversationId).length;
			for (const file of files) {
				if (room-- <= 0) return toast(`A message can have at most ${MAX_ATTACHMENTS} files.`, "error");
				const key = ++nextKey.current;
				const chip: Chip = { key, conversationId, name: file.name || "pasted file", size: file.size, isImage: file.type.startsWith("image/") && file.type !== "image/svg+xml" };
				// Counted at once, so two quick picks share the limit.
				latest.current = [...latest.current, chip];
				setAll((list) => [...list, chip]);
				void (async () => {
					try {
						const { prepare, upload, discard } = await import("./upload.ts");
						const body = await prepare(file);
						const uploaded = await upload(conversationId, chip.name, body);
						if (!latest.current.some((c) => c.key === key)) return discard(uploaded.id);
						patch(key, { uploaded, size: uploaded.size, isImage: uploaded.kind === "image", ...(uploaded.kind === "image" ? { preview: URL.createObjectURL(body) } : {}) });
					} catch (error) {
						patch(key, { error: (error as Error).message });
					}
				})();
			}
		},
		[conversationId, toast],
	);

	const restore = useCallback((forChat: string, files: readonly Restored[]) => {
		const restored = files.map(({ preview, ...uploaded }): Chip => ({ key: ++nextKey.current, conversationId: forChat, name: uploaded.name, size: uploaded.size, isImage: uploaded.kind === "image", uploaded, ...(preview === undefined ? {} : { preview }) }));
		setAll((list) => [...list, ...restored]);
	}, []);

	const remove = useCallback((key: number) => {
		const chip = latest.current.find((c) => c.key === key);
		if (chip === undefined) return;
		release(chip);
		latest.current = latest.current.filter((c) => c !== chip);
		setAll((list) => list.filter((c) => c.key !== key));
		const id = chip.uploaded?.id;
		if (id !== undefined) void import("./upload.ts").then(({ discard }) => discard(id));
	}, []);

	/** The message was sent: its files leave the composer. */
	const sent = useCallback(() => {
		latest.current.filter((c) => c.conversationId === conversationId).forEach(release);
		setAll((list) => list.filter((c) => c.conversationId !== conversationId));
	}, [conversationId]);

	return { chips, add, restore, remove, sent };
}
