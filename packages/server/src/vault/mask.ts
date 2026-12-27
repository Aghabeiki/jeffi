/**
 * Keeping vault values out of every sink. `SecretMask` holds the exact values the server injected into remote commands (in
 * memory only, never persisted); `maskingGuard()` wraps the Guard so every `redact()` — model-visible tool results, the
 * transcript mapping, live output, approvals, the audit log — masks them as `***` before the guard's own patterns run.
 * `maskVaultArguments()` hides the values the model itself passed to `vault_add`.
 */
import type { Json } from "@jeffi/shared/protocol";
import type { Guard } from "../guard/types.ts";

/** Values shorter than this are not masked (they would mask ordinary words); the tool says so. */
export const MIN_MASK_LENGTH = 4;
export const MASK = "***";
/** Daemon-known literals (`setKnown`) are masked from this length on. */
const MIN_KNOWN_LENGTH = 8;

export class SecretMask {
	readonly #permanent = new Set<string>();
	readonly #leased = new Map<string, number>();
	/** Daemon-wide literals (model API keys, OAuth tokens): replaced as a set whenever they change. */
	#known = new Set<string>();
	#sorted: string[] = [];

	/** Remember values to mask for good; short values are not masked: callers report them themselves. */
	add(values: Iterable<string>): void {
		for (const value of values) for (const v of variants(value)) if (v.length >= MIN_MASK_LENGTH) this.#permanent.add(v);
		this.#rebuild();
	}

	/**
	 * Replace the whole set of literals the daemon knows (called whenever keys or tokens change). Shorter values are
	 * not registered: placeholders like "not-needed" would mask ordinary words.
	 */
	setKnown(values: Iterable<string>): void {
		const next = new Set<string>();
		for (const value of values) {
			const trimmed = value.trim();
			if (trimmed.length < MIN_KNOWN_LENGTH) continue;
			for (const v of variants(trimmed)) next.add(v);
		}
		this.#known = next;
		this.#rebuild();
	}

	#rebuild(): void {
		const all = new Set<string>([...this.#permanent, ...this.#leased.keys(), ...this.#known]);
		// Longest first, so a value containing another is masked whole.
		this.#sorted = [...all].sort((a, b) => b.length - a.length);
	}

	/**
	 * Mask values only until the returned release is called (a passkey's private key lives in the browser for one
	 * sign-in, not for the daemon's lifetime). Two overlapping leases of one value keep it until both are released; a
	 * value also `add`ed permanently stays.
	 */
	lease(values: Iterable<string>): () => void {
		const mine = [...values].flatMap(variants).filter((v) => v.length >= MIN_MASK_LENGTH);
		for (const v of mine) this.#leased.set(v, (this.#leased.get(v) ?? 0) + 1);
		this.#rebuild();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			for (const v of mine) {
				const left = (this.#leased.get(v) ?? 1) - 1;
				if (left > 0) this.#leased.set(v, left);
				else this.#leased.delete(v);
			}
			this.#rebuild();
		};
	}

	get size(): number {
		return this.#sorted.length;
	}

	apply(text: string): string {
		if (this.#sorted.length === 0 || text.length === 0) return text;
		let out = text;
		for (const value of this.#sorted) if (out.includes(value)) out = out.split(value).join(MASK);
		return out;
	}

	/** `apply` for a text that was cut: a value the cut went through is masked as far as it got. */
	applyCut(text: string): string {
		const out = this.apply(text);
		let from = out.length;
		for (const value of this.#sorted) {
			const head = value.slice(0, MIN_MASK_LENGTH);
			for (let at = out.indexOf(head, Math.max(0, out.length - value.length + 1)); at >= 0 && at < from; at = out.indexOf(head, at + 1)) {
				if (value.startsWith(out.slice(at))) from = at;
			}
		}
		return from < out.length ? out.slice(0, from) + MASK : out;
	}

	/**
	 * Mask every string leaf (and object key) of a JSON-like value; the structure never goes through JSON text. What is
	 * nested deeper than 64 levels is masked whole.
	 */
	applyDeep<T>(value: T, depth = 0): T {
		if (this.#sorted.length === 0) return value;
		if (depth > 64) return MASK as T;
		if (typeof value === "string") return this.apply(value) as T;
		if (Array.isArray(value)) return value.map((v) => this.applyDeep(v, depth + 1)) as T;
		if (value !== null && typeof value === "object") {
			// Not assigned one by one: a key called `__proto__` would set the object's prototype.
			return Object.fromEntries(Object.entries(value).map(([k, v]) => [this.apply(k), this.applyDeep(v, depth + 1)])) as T;
		}
		return value;
	}

	clear(): void {
		this.#permanent.clear();
		this.#leased.clear();
		this.#known.clear();
		this.#sorted = [];
	}
}

/** A value and its common transport forms (each line of a multi-line value, trimmed). */
function variants(value: string): string[] {
	const out = [value, value.trim()];
	// As a JSON string body (`"` and `\` escaped): a value that went through JSON.stringify (a snapshot, an eval result).
	const json = JSON.stringify(value).slice(1, -1);
	if (json !== value) out.push(json);
	if (value.includes("\n")) for (const line of value.split(/\r?\n/)) if (line.trim().length >= 8) out.push(line.trim());
	return out;
}

export function maskingGuard(guard: Guard, mask: SecretMask): Guard {
	return {
		evaluate: (input) => guard.evaluate(input),
		redact: (text) => guard.redact(mask.apply(text)),
		redactCode: (text) => guard.redactCode(mask.apply(text)),
		audit: (record) => guard.audit(mask.applyDeep(record)),
		...(guard.settings === undefined ? {} : { settings: () => guard.settings!() }),
		...(guard.settled === undefined ? {} : { settled: () => guard.settled!() }),
		...(guard.close === undefined ? {} : { close: () => guard.close!() }),
	};
}

/** vault_add carries values the model wrote: every `fields` value becomes `***` wherever the arguments are shown. */
export function maskVaultArguments(tool: string, args: Json): Json {
	if (tool !== "vault_add" || args === null || typeof args !== "object" || Array.isArray(args)) return args;
	const fields = args.fields;
	if (fields === null || typeof fields !== "object" || Array.isArray(fields)) return args;
	const masked: { [key: string]: Json } = {};
	for (const key of Object.keys(fields)) masked[key] = MASK;
	return { ...args, fields: masked };
}
