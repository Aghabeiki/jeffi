/** The `push_*` client frames (the browser's push subscription), answered by the NotifyService. */
import type { ClientFrame, Json, PushInfoAckData } from "@jeffi/shared/protocol";
import type { NotifyService } from "./index.ts";

type PushFrame = Extract<ClientFrame, { type: "push_info" | "push_subscribe" | "push_unsubscribe" }>;

export function isPushFrame(frame: ClientFrame): frame is PushFrame {
	return frame.type === "push_info" || frame.type === "push_subscribe" || frame.type === "push_unsubscribe";
}

export function handlePushFrame(notify: NotifyService | undefined, frame: PushFrame): Json | undefined {
	if (notify === undefined) throw new Error("not ready");
	switch (frame.type) {
		case "push_info": {
			const data: PushInfoAckData = { publicKey: notify.push.vapid.publicKey, subscriptions: notify.push.subscriptions.length };
			return data as unknown as Json;
		}
		case "push_subscribe":
			notify.push.subscribe(frame.subscription);
			return undefined;
		case "push_unsubscribe":
			notify.push.unsubscribe(String(frame.endpoint));
			return undefined;
	}
}
