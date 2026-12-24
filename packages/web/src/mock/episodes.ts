/** Mock of a primary timeline's episodes: the `?mock&scenario=episodes` seed and what `fold` does (the server's EpisodeService, in memory). */
import type { EpisodeCategory, EpisodeFoldItem, EpisodeLandmark, FoldAckData, Item, UserItem } from "@jeffi/shared/protocol";
import { MOCK_MODEL } from "./world.ts";

const DAY = 86_400_000;

const MILESTONES: [EpisodeCategory, string, string][] = [
	["diagnosis", "Traced Zigbee dropouts to a 2.4 GHz Wi-Fi channel clash", "Hallway sensors dropped every evening. The coordinator sat on Zigbee channel 15 while the new mesh router picked Wi-Fi channel 6; moving Zigbee to channel 25 stopped the dropouts."],
	["change", "Hallway motion lights now follow one adaptive brightness automation", "Replaced three motion automations with one: 30% after 22:00, 80% in the day, off after 2 minutes without motion. Undo restores the three originals."],
	["setup", "Added the garage door sensor and a left-open phone alert", "Paired a contact sensor on the garage door; both phones get a notification when it stays open for 10 minutes after sunset."],
	["decision", "Heating schedules stay in Home Assistant, not on the thermostat", "Schedules live in HA (one place, presence-aware); the thermostat keeps a flat 17 °C fallback for when HA is down."],
];

function foldItem(
	ep: Pick<EpisodeLandmark, "category" | "hint" | "firstEntryId" | "lastEntryId"> & { summary?: string; episodeId?: string },
	id: string,
	at: number,
	kept: boolean,
): EpisodeFoldItem {
	return {
		type: "episode",
		id,
		at,
		kept,
		category: ep.category,
		hint: ep.hint,
		firstEntryId: ep.firstEntryId,
		lastEntryId: ep.lastEntryId,
		...(ep.summary ? { summary: ep.summary } : {}),
		...(ep.episodeId ? { episodeId: ep.episodeId } : {}),
	};
}

/**
 * Main as a 46-day primary timeline with numeric entry ids: four kept episodes, each closed by its divider and followed
 * by a routine stretch with a faint routine fold, then today's session. Only the newest episode is in the first
 * snapshot page (120 items), so jumping to the others loads a window around them.
 */
export function seedEpisodeTimeline(now: number, total = 460): { items: Item[]; episodes: EpisodeLandmark[] } {
	const atOf = (k: number) => now - Math.round(((total - k) / total) * 46 * DAY);
	const episodes = MILESTONES.map(([category, hint, summary], i): EpisodeLandmark => ({
		id: `ep-${i + 1}`,
		at: atOf(i * 100 + 80),
		category,
		hint,
		summary,
		subjects: [],
		firstEntryId: i * 100 + 1,
		lastEntryId: i * 100 + 80,
	}));
	const items: Item[] = [];
	for (let k = 1; k <= total; k++) {
		const ep = episodes[Math.floor((k - 1) / 100)];
		const step = (k - 1) % 100;
		const id = String(k);
		const at = atOf(k);
		if (ep && step === 80) items.push(foldItem({ ...ep, episodeId: ep.id }, id, at, true));
		else if (ep && step === 99) items.push(foldItem({ category: "routine", hint: "Routine check-ins", firstEntryId: k - 18, lastEntryId: k - 1 }, id, at, false));
		else if (k % 2 === 1) {
			items.push({
				type: "user",
				id,
				at,
				source: "owner",
				text: ep && step < 80 ? `${ep.hint}: what next? (#${k})` : `Anything unusual overnight? (#${k})`,
			});
		} else {
			items.push({
				type: "assistant",
				id,
				at,
				toolCalls: [],
				model: MOCK_MODEL,
				text:
					ep && step < 80
						? `Checked the ${ep.category} step for “${ep.hint.toLowerCase()}”: done, nothing else changed.`
						: "All quiet: no unavailable entities, automations ran on schedule.",
			});
		}
	}
	return { items, episodes };
}

/** `fold` on a primary chat: seals everything since the last fold into a kept episode, or says there is nothing to fold yet. */
export function foldConversation(items: readonly Item[], now: number): { ack: FoldAckData; item?: EpisodeFoldItem; episode?: EpisodeLandmark } {
	const since = items.slice(items.findLastIndex((i) => i.type === "episode") + 1);
	const ask = since.findLast((i): i is UserItem => i.type === "user");
	if (since.length < 4 || !ask) return { ack: { folded: false, reason: "Nothing to fold yet: too little since the last episode." } };
	const base = items.length - since.length;
	const first = Number(since[0]!.id) || base + 1;
	const last = Number(since[since.length - 1]!.id) || items.length;
	const hint = ask.text.length > 72 ? `${ask.text.slice(0, 71)}…` : ask.text;
	const episode: EpisodeLandmark = {
		id: `ep-${now}`,
		at: now,
		category: "change",
		hint,
		summary: `Sealed ${since.length} entries. Last ask: ${ask.text}`,
		subjects: [],
		firstEntryId: first,
		lastEntryId: last,
	};
	return { ack: { folded: true, kept: true, episodeId: episode.id, hint }, item: foldItem({ ...episode, episodeId: episode.id }, String(last + 1), now, true), episode };
}
