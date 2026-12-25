/**
 * Fork (a full copy of a chat) and rewind (a copy up to just before one of its typed messages). The copy is independent:
 * changing or deleting either chat never touches the other.
 */
import type { UploadedAttachment } from "./attachments-protocol.ts";

export type ForkClientFrame =
	| { type: "conversation_fork"; reqId?: string; conversationId: string }
	/** `entryId`: the id of a person's message item. */
	| { type: "conversation_rewind"; reqId?: string; conversationId: string; entryId: string };

export interface ForkAckDataByFrame {
	conversation_fork: { conversationId: string };
	/** `text` and `attachments`: the message rewound to, for the new chat's input (it is not sent). */
	conversation_rewind: { conversationId: string; text: string; attachments?: UploadedAttachment[] };
}
