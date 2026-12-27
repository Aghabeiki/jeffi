/**
 * The `changes` of an approval card, whatever tool made them: redacted, nothing invisible, and bounded so that a card
 * stays a card. What is removed comes first. No call is asked about unless the card has a place for each of its changes
 * and shows something of each.
 */
import type { ApprovalChange } from "@jeffi/shared/protocol";

const ENTRIES_MAX = 50;
/** One side of one change. */
const SIDE_MAX = 16 * 1024;
/** Less of a longer side than this shows nothing of the change. */
const SIDE_MIN = 200;
/** All sides of a card together. */
const TOTAL_MAX = 64 * 1024;
const WHERE_MAX = 300;

/** The scripts that spell words with a zero-width joiner or non-joiner: the cursive ones and the Indic ones. */
const JOINING = ["Arabic", "Syriac", "Nko", "Mandaic", "Adlam", "Hanifi_Rohingya", "Mongolian", "Devanagari", "Bengali", "Gurmukhi", "Gujarati", "Oriya", "Tamil", "Telugu", "Kannada", "Malayalam", "Sinhala"];
/** U+200C or U+200D between two letters or marks of one such script (after UAX 31, A1 and A2); anywhere else it hides. */
const SPELLING_JOINER = JOINING.map((script) => {
	const letter = String.raw`(?=[\p{L}\p{M}])\p{Script_Extensions=${script}}`;
	return new RegExp(String.raw`(?<=${letter})[\u200C\u200D](?=${letter})`, "u");
});

/** What stays as it is although it shows nothing by itself: line breaks, tabs, and the marks ordinary emoji are made of. */
const KEPT = [
	/\r?\n|\t/u,
	...SPELLING_JOINER,
	// The joiner between two emoji, and the variation selector after an emoji, a keycap or a Han character.
	/(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}]\uFE0F?)\u200D(?=\p{Extended_Pictographic})/u,
	/(?<=\p{Extended_Pictographic})[\uFE0E\uFE0F]|(?<=[#*0-9])\uFE0F(?=\u20E3)|(?<=\p{Script=Han})[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u,
	// The flags of England, Scotland and Wales; no other run of tag characters, which can spell a hidden text.
	/\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}/u,
];
/** Controls, direction marks, zero-width and other characters that show nothing or reorder what does. */
const INVISIBLE = new RegExp(`(${KEPT.map((r) => r.source).join("|")})|[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}]`, "gu");
const visible = (text: string): string => text.replace(INVISIBLE, (found, kept?: string) => kept ?? `⟨U+${found.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`);

/** Whether a card would have to mark something in this text as invisible. */
export const holdsInvisible = (text: string): boolean => visible(text) !== text;

const isRemoval = ({ before, after }: ApprovalChange): boolean => before !== undefined && after === undefined;

const SIDES = ["before", "after"] as const;

/**
 * `changesCut` when something had to be shortened: the card says so. The short sides get their room first; `unfit` says
 * why a card must not be asked about: there are more changes than it has places, or a side gets no room.
 */
export function boundChanges(changes: readonly ApprovalChange[], redact: (text: string) => string): { changes: ApprovalChange[]; changesCut?: true; unfit?: string } {
	let left = TOTAL_MAX;
	let cut = false;
	let unfit = changes.length > ENTRIES_MAX ? `It makes more changes than fit on an approval card (${ENTRIES_MAX}), so nothing was done: make smaller edits. Replacing one part that was read whole counts as one change.` : undefined;
	const clip = (text: string, max: number): string => {
		if (text.length <= max) return text;
		cut = true;
		return `${text.slice(0, max)}…`;
	};
	const shown = (text: string) => visible(redact(text));
	const ordered = [...changes.filter(isRemoval), ...changes.filter((change) => !isRemoval(change))].slice(0, ENTRIES_MAX);
	const bounded = ordered.map(({ where, before, after, unchanged }) => ({
		where: clip(shown(where), WHERE_MAX),
		...(unchanged === undefined ? {} : { unchanged }),
		...(before === undefined ? {} : { before: shown(before) }),
		...(after === undefined ? {} : { after: shown(after) }),
	}));
	const sides = bounded.flatMap((entry) => SIDES.flatMap((side) => (entry[side] === undefined ? [] : [{ entry, side, text: entry[side]! }])));
	for (const { entry, side, text } of sides.sort((a, b) => a.text.length - b.text.length)) {
		const room = Math.min(text.length, SIDE_MAX, left);
		if (room < Math.min(text.length, SIDE_MIN)) unfit ??= "Not every change fits on an approval card, so nothing was done: make smaller edits.";
		entry[side] = clip(text, room);
		left -= room;
	}
	return { changes: bounded, ...(cut ? { changesCut: true as const } : {}), ...(unfit === undefined ? {} : { unfit }) };
}
