/**
 * What a half-opened runtime must close again, last opened first. `AgentRuntime.open` adds a closer right after each
 * thing it opens; when a later step throws, `unwind` runs them in reverse and never lets one failure skip the rest.
 */
export class Closers {
	readonly #stack: (() => unknown)[] = [];

	/** Register a closer; it may be async. Returns `value` so it can wrap the opening expression. */
	add<T>(value: T, close: (value: T) => unknown): T {
		this.#stack.push(() => close(value));
		return value;
	}

	/** Run every closer, last added first. */
	async unwind(): Promise<void> {
		for (const close of this.#stack.splice(0).reverse()) {
			try {
				await close();
			} catch {
				/* closing is best effort: the original error is what the caller sees */
			}
		}
	}
}
