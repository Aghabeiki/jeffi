/**
 * The mock's home without servers (`?seed=home`): chats about the house, and the `front door` scenario, an approval for a
 * lock. Its verdict is the guard's own text for a lock (server guard.ts).
 */
import type { GuardVerdict, Item } from "@jeffi/shared/protocol";
import type { Scenario } from "./scenario.ts";
import { emptyMockLive, MOCK_MODEL, type MockConversation, nextId, seedConversations } from "./world.ts";

const LOCK: GuardVerdict = {
	action: "ask",
	class: "destructive",
	rule: "tool.ha_control.destructive",
	reason: "`ha_control` touches a lock, an alarm, a garage, door or gate cover, or deletes configuration (destructive on no host, so the strictest tier, interactive: ask).",
};
const LOOK: GuardVerdict = { action: "allow", class: "read", rule: "tool.ha_entities.read", reason: "`ha_entities` only reads." };

const fenced = (kind: string, body: string) => `<untrusted source="home-assistant:${kind}">\n${body}\n</untrusted>`;

export const frontDoor: Scenario = {
	name: "frontdoor",
	keywords: ["front door", "cleaner"],
	prompt: "unlock the front door for the cleaner",
	description: "a lock: asked about on every call",
	async run(x) {
		await x.say("I'll check the front door first.");
		const look = await x.call("ha_entities", { query: "front door", domain: "lock" });
		x.commit();
		await x.tool(look, {
			output: `1 entities match.\n${fenced("entities", "Areas: Hallway [hallway] (1)\nlock.front_door | Front door | locked | Hallway [hallway]")}`,
			verdict: LOOK,
			info: { ha: { kind: "entities", pills: [{ entityId: "lock.front_door", name: "Front door", state: "locked", domain: "lock", areaName: "Hallway" }] } },
		});
		await x.say("The front door is locked. I'll unlock it now. A lock is always asked about, so please confirm.");
		const unlock = await x.call("ha_control", { domain: "lock", service: "unlock", entity_id: "lock.front_door" });
		x.commit();
		const decision = await x.approval(unlock, LOCK, 30 * 60_000, undefined, undefined, undefined, undefined, { line: "Unlock Front door (Hallway)", always: "security" });
		if (decision !== "allow_once") {
			await x.say("Understood: the front door stays locked.");
			x.commit();
			return;
		}
		await x.tool(unlock, {
			output: `Called lock.unlock on lock.front_door. 1 of 1 entities reported a new state.\n${fenced("control", "lock.front_door | Front door | locked -> unlocked")}`,
			verdict: LOCK,
			info: { ha: { kind: "control", pills: [{ entityId: "lock.front_door", name: "Front door", state: "unlocked", domain: "lock", areaName: "Hallway" }] } },
			approval: { decision, at: Date.now() },
		});
		await x.say("The front door is unlocked. Tell me when the cleaner has left and I'll lock it again.");
		x.commit();
	},
};

export function seedHome(now: number): MockConversation[] {
	const t = (minAgo: number) => now - minAgo * 60_000;
	const chat = (id: string, title: string, minAgo: number, ask: string, answer: string): MockConversation => {
		const items: Item[] = [
			{ type: "user", id: nextId(), at: t(minAgo), text: ask, source: "owner" },
			{ type: "assistant", id: nextId(), at: t(minAgo), text: answer, toolCalls: [], model: MOCK_MODEL },
		];
		return { summary: { id, kind: "chat", title, status: "idle", updatedAt: t(minAgo) }, items, live: emptyMockLive() };
	};
	return [
		chat("main", "Home", 8, "is anything still open before I leave?", "All windows are closed and the back door is locked. Two lights are still on: the **kitchen** and the **reading lamp**."),
		...seedConversations(now).filter((c) => c.summary.id === "chat-family"),
		chat("chat-heating", "Heating in the mornings", 60 * 20, "start the heating half an hour before we get up", "Done: on weekdays the heating now starts at 06:00."),
		chat("chat-holiday", "Lights while we are away", 60 * 49, "make it look like someone is home next week", "I made an automation that switches the living room lights on and off in the evening. It is off until you turn it on."),
	];
}
