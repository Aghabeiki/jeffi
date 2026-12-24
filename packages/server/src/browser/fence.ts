/**
 * The vault fence: the document a vault fill wrote into, per tab. On a fenced tab the agent's eval, screenshot, snapshot
 * values, click and type are refused (a page that holds a filled form can be read back by none of them). A fence stands
 * until the tab's top-level document navigates or its URL changes (a single-page app logging in changes it), or the tab
 * closes. It does not end when the inputs look empty: page script, or `type {clear}`, can force that. When the fill went
 * into a cross-origin subframe, the top-level page's own same-document URL change (script can fire one at will) does not
 * end it; only the top-level document being replaced does (the subframe's own navigation is not watched: its session is let go).
 *
 * An agent's fill also closes every VNC live view synchronously (before the fill types anything) and refuses new ones:
 * with a real screen the owner can show any tab, so VNC pauses for a fence on any tab. A fill the owner asked for from the
 * live view is `viewable`: the owner watches it and must go on (submit the form), so only the agent is fenced out.
 */

export interface Fence {
	targetId: string;
	loaderId: string | undefined;
	/** The tab's URL when the fence went up. */
	url: string;
	/** Every fill into this document was the owner's own: the live view keeps running. */
	viewable: boolean;
	/** The fill went into a cross-origin subframe: the outer page's own script (replaceState, a hash change) cannot end the fence. */
	inSubframe: boolean;
}

export interface FenceOptions {
	onChange: () => void;
}

export class FenceKeeper {
	readonly #o: FenceOptions;
	readonly #fences = new Map<string, Fence>();
	readonly #pauseListeners = new Set<() => void>();

	constructor(options: FenceOptions) {
		this.#o = options;
	}

	/** Any fence (the most recent one). */
	get current(): Fence | undefined {
		return [...this.#fences.values()].at(-1);
	}

	/** The live view is closed and stays closed: a fence the owner cannot watch through is up. */
	get paused(): boolean {
		return [...this.#fences.values()].some((f) => !f.viewable);
	}

	/** Does a fence cover this tab's document? An unknown document counts as covered (fail closed). */
	covers(targetId: string, loaderId: string | undefined): boolean {
		const fence = this.#fences.get(targetId);
		return fence !== undefined && (loaderId === undefined || fence.loaderId === undefined || fence.loaderId === loaderId);
	}

	/** A top-level navigation (or a URL change within the document): the fence of that tab ends. */
	navigated(targetId: string, loaderId: string | undefined, url: string, sameDocument = false): void {
		const fence = this.#fences.get(targetId);
		if (fence === undefined || (sameDocument && fence.inSubframe)) return;
		if (fence.loaderId !== loaderId || fence.url !== url) this.#drop(targetId);
	}

	/** The tab closed. */
	closed(targetId: string): void {
		this.#drop(targetId);
	}

	onPause(listener: () => void): () => void {
		this.#pauseListeners.add(listener);
		return () => this.#pauseListeners.delete(listener);
	}

	/** A vault fill wrote into this tab's document. */
	arm(targetId: string, loaderId: string | undefined, url: string, viewable: boolean, inSubframe = false): void {
		const was = this.#fences.get(targetId);
		const wasPaused = this.paused;
		// The agent writing into a document the owner watches ends the owner's view of it.
		// A subframe fill keeps its fence across the outer page's replaceState (its URL changes, its document does not).
		const same = was !== undefined && was.loaderId === loaderId && (was.inSubframe || was.url === url);
		this.#fences.set(targetId, { targetId, loaderId, url, viewable: same ? was.viewable && viewable : viewable, inSubframe: same ? was.inSubframe || inSubframe : inSubframe });
		this.#changed(wasPaused);
	}

	/** The browser ended: no listener is called any more. */
	close(): void {
		this.#pauseListeners.clear();
		this.#fences.clear();
	}

	#drop(targetId: string): void {
		const wasPaused = this.paused;
		if (this.#fences.delete(targetId)) this.#changed(wasPaused);
	}

	#changed(wasPaused: boolean): void {
		if (!wasPaused && this.paused) {
			for (const listener of [...this.#pauseListeners]) {
				try {
					listener();
				} catch {
					// a closing socket
				}
			}
		}
		this.#o.onChange();
	}
}
