/** The files of a sent message. Each picture has its box before it is loaded, and loads only near the screen. */
import { type Attachment, attachmentPath } from "@jeffi/shared/protocol";
import { useState } from "react";
import { createPortal } from "react-dom";
import { appPath } from "../../lib/base-url.ts";
import { FullView } from "../Lightbox.tsx";
import { fileSize } from "./files.ts";

const BOX = { width: 240, height: 180 };

/** The size a picture is shown at: inside `BOX`, never enlarged, and large enough to tap. */
export function shownSize({ width = BOX.width, height = BOX.height }: Attachment): { width: number; height: number } {
	const scale = Math.min(1, BOX.width / width, BOX.height / height);
	return { width: Math.max(44, Math.round(width * scale)), height: Math.max(44, Math.round(height * scale)) };
}

export function SentFiles({ conversationId, itemId, attachments }: { conversationId: string; itemId: string; attachments: readonly Attachment[] }) {
	const [open, setOpen] = useState<{ src: string; name: string } | null>(null);
	return (
		<ul className="sent-files" aria-label="Attached files">
			{attachments.map((a, i) => {
				const src = appPath(attachmentPath(conversationId, itemId, i));
				return (
					<li key={i}>
						{a.kind === "image" ? (
							<button type="button" className="sent-picture" style={shownSize(a)} aria-label={`Open picture ${a.name}`} onClick={() => setOpen({ src, name: a.name })}>
								<img src={src} alt={a.name} {...shownSize(a)} loading="lazy" decoding="async" />
							</button>
						) : (
							<a className="sent-file" href={src} download={a.name}>
								<span aria-hidden="true">≡</span>
								<span className="attach-name">{a.name}</span>
								<span className="dim small">{fileSize(a.size)}</span>
							</a>
						)}
					</li>
				);
			})}
			{open &&
				createPortal(
					<FullView title={open.name} save={{ url: open.src, name: open.name }} closeBeside onClose={() => setOpen(null)}>
						<img className="view-picture" src={open.src} alt={open.name} />
					</FullView>,
					document.body,
				)}
		</ul>
	);
}
