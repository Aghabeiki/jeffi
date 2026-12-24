import { describe, expect, it } from "vitest";
import { BackStack, type HistoryLike } from "./back-stack.ts";

class FakeHistory implements HistoryLike {
	entries: unknown[] = [null];
	index = 0;
	onPop?: (state: unknown) => void;

	get state(): unknown {
		return this.entries[this.index] ?? null;
	}

	pushState(data: unknown): void {
		this.entries = this.entries.slice(0, this.index + 1);
		this.entries.push(data);
		this.index = this.entries.length - 1;
	}

	replaceState(data: unknown): void {
		this.entries[this.index] = data;
	}

	go(delta = 0): void {
		if (delta === 0) return;
		const next = this.index + delta;
		if (next < 0 || next >= this.entries.length) return;
		this.index = next;
		this.onPop?.(this.state);
	}

	userBack(): void {
		this.go(-1);
	}

	userForward(): void {
		this.go(1);
	}
}

function setup() {
	const history = new FakeHistory();
	const queue: (() => void)[] = [];
	const flushQueue = () => {
		while (queue.length > 0) queue.shift()!();
	};
	const stack = new BackStack({
		history,
		schedule: (fn) => queue.push(fn),
		session: "s1",
	});
	history.onPop = (state) => stack.handlePopState(state);
	return { history, stack, flushQueue };
}

describe("BackStack", () => {
	it("pops one UI level per swipe-back from deepest layer down to root", () => {
		const { history, stack, flushQueue } = setup();
		const events: string[] = [];

		let settingsReg: ReturnType<BackStack["register"]> | null = null;
		let sectionReg: ReturnType<BackStack["register"]> | null = null;
		let editorReg: ReturnType<BackStack["register"]> | null = null;

		settingsReg = stack.register(30, () => {
			events.push("close-settings");
			settingsReg?.dispose();
		});
		flushQueue();
		expect(history.index).toBe(1);

		sectionReg = stack.register(40, () => {
			events.push("back-to-menu");
			sectionReg?.dispose();
		});
		flushQueue();
		expect(history.index).toBe(2);

		editorReg = stack.register(50, () => {
			events.push("back-to-section");
			editorReg?.dispose();
		});
		flushQueue();
		expect(history.index).toBe(3);

		// 1st swipe back -> closes sub-editor only
		history.userBack();
		flushQueue();
		expect(events).toEqual(["back-to-section"]);
		expect(history.index).toBe(2);

		// 2nd swipe back -> returns from section detail to Settings menu
		history.userBack();
		flushQueue();
		expect(events).toEqual(["back-to-section", "back-to-menu"]);
		expect(history.index).toBe(1);

		// 3rd swipe back -> closes Settings back to chat
		history.userBack();
		flushQueue();
		expect(events).toEqual(["back-to-section", "back-to-menu", "close-settings"]);
		expect(history.index).toBe(0);
		expect(stack.pushedDepth).toBe(0);
	});

	it("rewinds synthetic history entries cleanly when closed via an in-app ✕ button", () => {
		const { history, stack, flushQueue } = setup();
		const events: string[] = [];

		const drawer = stack.register(20, () => events.push("drawer"));
		const settings = stack.register(30, () => events.push("settings"));
		const section = stack.register(40, () => events.push("section"));
		flushQueue();
		expect(history.index).toBe(3);

		// User taps ✕ Close Settings directly (closing both section and settings at once)
		section.dispose();
		settings.dispose();
		flushQueue();

		// History rewound 2 entries WITHOUT firing drawer's or settings's onBack!
		expect(events).toEqual([]);
		expect(history.index).toBe(1);
		expect(stack.pushedDepth).toBe(1);

		// Subsequent swipe-back closes the remaining drawer!
		history.userBack();
		drawer.dispose();
		flushQueue();
		expect(events).toEqual(["drawer"]);
		expect(history.index).toBe(0);
	});

	it("coalesces same-tick layer swaps without history jitter and neutralizes Forward into closed layers", () => {
		const { history, stack, flushQueue } = setup();
		let pushes = 0;
		const origPush = history.pushState.bind(history);
		history.pushState = (d) => {
			pushes++;
			origPush(d);
		};

		const secA = stack.register(40, () => {});
		flushQueue();
		expect(pushes).toBe(1);

		// Swap section A -> section B in one React commit: zero pushState or go(-1)
		secA.dispose();
		let closedB = false;
		const secB = stack.register(40, () => {
			closedB = true;
			secB.dispose();
		});
		flushQueue();
		expect(pushes).toBe(1);
		expect(history.index).toBe(1);

		// Swipe back closes B, then user hits Forward -> stack snaps back to 0
		history.userBack();
		flushQueue();
		expect(closedB).toBe(true);
		expect(history.index).toBe(0);

		history.userForward();
		flushQueue();
		expect(history.index).toBe(0);
	});
});
