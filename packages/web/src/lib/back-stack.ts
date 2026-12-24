/**
 * Browser history synchronization for stacked UI layers (mobile swipe-back / hardware Back button).
 *
 * Opening an in-app layer (a non-root conversation, mobile drawer, Settings menu, Settings section, sub-view editor,
 * modal dialog, fullscreen live view, or tour) pushes one synthetic same-URL history entry. Swiping Back pops only the
 * topmost layer instead of closing the PWA / WebView; closing a layer via an in-app button (`✕`, `←`, Escape, backdrop)
 * rewinds the synthetic history entries automatically so no phantom Back steps remain.
 */

export interface HistoryLike {
	readonly state: unknown;
	pushState(data: unknown, unused: string, url?: string | URL | null): void;
	replaceState(data: unknown, unused: string, url?: string | URL | null): void;
	go(delta?: number): void;
}

interface Layer {
	id: number;
	priority: number;
	order: number;
	onBack: () => void;
}

interface BackStateTag {
	__jeffiSession: string;
	__jeffiBack: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export class BackStack {
	private readonly history: HistoryLike;
	private readonly schedule: (fn: () => void) => void;
	private readonly session: string;
	private readonly layers = new Map<number, Layer>();
	private nextId = 1;
	private nextOrder = 1;
	private pushed = 0;
	private ignoringPops = 0;
	private flushQueued = false;

	constructor(options: { history: HistoryLike; schedule?: (fn: () => void) => void; session?: string }) {
		this.history = options.history;
		this.schedule = options.schedule ?? ((fn) => queueMicrotask(fn));
		this.session = options.session ?? Math.random().toString(36).slice(2, 10);
		this.stampBase();
	}

	private stampBase(): void {
		try {
			const base = isRecord(this.history.state) ? this.history.state : {};
			const tag: BackStateTag = { __jeffiSession: this.session, __jeffiBack: this.pushed };
			this.history.replaceState({ ...base, ...tag }, "");
		} catch {
			/* sandboxed history */
		}
	}

	private sorted(): Layer[] {
		return [...this.layers.values()].sort((a, b) => a.priority - b.priority || a.order - b.order);
	}

	get depth(): number {
		return this.layers.size;
	}

	get pushedDepth(): number {
		return this.pushed;
	}

	register(priority: number, onBack: () => void): { update: (fn: () => void) => void; dispose: () => void } {
		const id = this.nextId++;
		const layer: Layer = { id, priority, order: this.nextOrder++, onBack };
		this.layers.set(id, layer);
		this.queueFlush();
		return {
			update: (fn) => {
				const cur = this.layers.get(id);
				if (cur) cur.onBack = fn;
			},
			dispose: () => {
				if (this.layers.delete(id)) this.queueFlush();
			},
		};
	}

	private queueFlush(): void {
		if (this.flushQueued) return;
		this.flushQueued = true;
		this.schedule(() => {
			this.flushQueued = false;
			this.flush();
		});
	}

	flush(): void {
		const want = this.layers.size;
		if (want > this.pushed) {
			while (this.pushed < want) {
				this.pushed++;
				try {
					const base = isRecord(this.history.state) ? this.history.state : {};
					this.history.pushState({ ...base, __jeffiSession: this.session, __jeffiBack: this.pushed }, "");
				} catch {
					/* sandboxed history */
				}
			}
		} else if (want < this.pushed) {
			const delta = want - this.pushed;
			this.pushed = want;
			this.ignoringPops++;
			try {
				this.history.go(delta);
			} catch {
				this.ignoringPops = Math.max(0, this.ignoringPops - 1);
			}
		}
	}

	handlePopState(state: unknown): void {
		if (this.ignoringPops > 0) {
			this.ignoringPops--;
			return;
		}
		const ordered = this.sorted();
		const sameSession = isRecord(state) && state.__jeffiSession === this.session && typeof state.__jeffiBack === "number";
		const target = sameSession ? Math.max(0, Math.floor(state.__jeffiBack as number)) : null;

		if (target !== null && target < this.pushed && ordered.length > 0) {
			const steps = Math.min(ordered.length, Math.max(1, this.pushed - target));
			this.pushed = Math.max(0, this.pushed - steps);
			for (let i = 0; i < steps; i++) ordered[ordered.length - 1 - i]?.onBack();
			return;
		}
		if (target !== null && target > this.pushed) {
			// User pressed Forward into an entry whose layer was already closed: step back cleanly.
			const delta = this.pushed - target;
			this.ignoringPops++;
			try {
				this.history.go(delta);
			} catch {
				this.ignoringPops = Math.max(0, this.ignoringPops - 1);
			}
			return;
		}
		if (target === null && this.pushed > 0 && ordered.length > 0) {
			// Base entry lost its state tag; unwind active layers rather than leaving them stranded.
			const steps = Math.min(ordered.length, this.pushed);
			this.pushed = 0;
			this.stampBase();
			for (let i = 0; i < steps; i++) ordered[ordered.length - 1 - i]?.onBack();
		}
	}
}

let singleton: BackStack | null = null;

export function browserBackStack(): BackStack | null {
	if (typeof window === "undefined" || typeof window.history === "undefined") return null;
	if (!singleton) {
		const stack = new BackStack({ history: window.history });
		window.addEventListener("popstate", (e) => stack.handlePopState(e.state));
		singleton = stack;
	}
	return singleton;
}
