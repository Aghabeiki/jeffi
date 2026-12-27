/**
 * One execution's synchronous work on the host, in the order it was asked for. Calls can arrive by the thousand at once:
 * when about 10 ms of them have run, the event loop turns, so that timers, aborts and other requests are heard. Once the
 * execution is over, what has not started is dropped.
 */
const SLICE_MS = 10;

export function workTurns(clock: () => number = () => performance.now()) {
	/** Each is told whether to give up instead of doing its work. */
	const waiting = new Set<(drop: boolean) => void>();
	let used = 0;
	/** The slice is used up: nothing starts until the loop has turned. */
	let turning = false;
	let counting = false;
	let over = false;
	let going = false;

	function go(): void {
		// Work that asks for a turn of its own waits for the loop below, not inside the piece that asked.
		if (going) return;
		going = true;
		for (const next of waiting) {
			if (turning) break;
			// Work that is far apart does not add up to a slice.
			if (!counting) {
				counting = true;
				setImmediate(() => {
					counting = false;
					if (!turning) used = 0;
				});
			}
			waiting.delete(next);
			const since = clock();
			next(false);
			used += clock() - since;
			if (used < SLICE_MS) continue;
			turning = true;
			// Asked for after the work, and twice: an immediate asked for while messages are read runs before the timers.
			setImmediate(() =>
				setImmediate(() => {
					[used, turning] = [0, false];
					go();
				}),
			);
		}
		going = false;
	}

	return {
		/** `work` in its turn; rejects, without running it, when the execution is over by then. */
		run<T>(work: () => T | Promise<T>): Promise<T> {
			return new Promise((resolve, reject) => {
				const next = (drop: boolean) => {
					if (drop) return reject(new Error("the run has ended"));
					try {
						resolve(work());
					} catch (error) {
						reject(error as Error);
					}
				};
				if (over) return next(true);
				waiting.add(next);
				go();
			});
		},

		end(): void {
			over = true;
			for (const next of waiting) next(true);
			waiting.clear();
		},
	};
}
