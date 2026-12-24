/** Up/down-arrow prompt history, shell-style: the unsent draft is kept while browsing. */
export class InputHistory {
	private entries: string[];
	private index: number;
	private draft = "";
	private readonly limit: number;

	constructor(entries: string[] = [], limit = 100) {
		this.limit = limit;
		this.entries = entries.slice(-limit);
		this.index = this.entries.length;
	}

	get all(): readonly string[] {
		return this.entries;
	}

	/** Record a sent message (consecutive duplicates collapse) and stop browsing. */
	push(text: string): void {
		const t = text.trim();
		if (t && this.entries[this.entries.length - 1] !== t) {
			this.entries.push(t);
			if (this.entries.length > this.limit) this.entries.shift();
		}
		this.index = this.entries.length;
		this.draft = "";
	}

	/** Older entry, or null at the start. `current` is saved as the draft when browsing begins. */
	prev(current: string): string | null {
		if (this.index === 0) return null;
		if (this.index === this.entries.length) this.draft = current;
		this.index--;
		return this.entries[this.index] ?? null;
	}

	/** Newer entry; past the newest, the saved draft. Null when not browsing. */
	next(): string | null {
		if (this.index >= this.entries.length) return null;
		this.index++;
		return this.index === this.entries.length ? this.draft : (this.entries[this.index] ?? null);
	}

	reset(): void {
		this.index = this.entries.length;
		this.draft = "";
	}
}
