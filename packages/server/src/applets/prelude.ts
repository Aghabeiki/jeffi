/**
 * The frame around an applet's two bodies: the draft check, and the script the sandbox runs. The helpers are
 * parameters of the wrapped body, so they hide the sandbox's own `tools`, `store` and `console`, and a body cannot
 * declare them again. Everything a helper does happens on the host, through the one global `__applet(op, ...args)`,
 * which answers `{ ok, value }` or `{ ok, error }` and is thrown here so `error.status` and `error.code` survive.
 */

/** The global the sandbox registers for the host side. */
export const HOST_GLOBAL = "__applet";

const RUN_PARAMS = ["tools", "ai", "store", "later", "expose", "secrets", "step", "log", "console", "ctx"];
const paramsOf = (personal: boolean): string[] => (personal ? [...RUN_PARAMS, "person", "shared"] : RUN_PARAMS);

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (source: string) => unknown;

/**
 * Why a body cannot be an applet's `run` (or `forPerson`), or undefined. It is compiled and never called: the engine
 * itself refuses a body that closes the frame, has `import` or `export` statements, or declares a parameter again.
 */
export function checkBody(body: string, personal: boolean): string | undefined {
	try {
		new AsyncFunction(`let ${paramsOf(personal).join(", ")};\n${body}`);
		return undefined;
	} catch (error) {
		return (error as Error).message;
	}
}

/**
 * Runs inside the VM. A helper's promise is watched: the run waits for every one, and one that rejects without ever
 * being awaited or caught fails it.
 */
const PRELUDE = `(function (call, input) {
	const started = [];
	const track = (promise) => {
		const entry = { promise, observed: false };
		started.push(entry);
		return {
			then(done, failed) { entry.observed = true; return track(promise.then(done, failed)); },
			catch(failed) { return this.then(undefined, failed); },
			finally(last) { entry.observed = true; return track(promise.finally(last)); },
		};
	};
	const host = async (op, ...args) => {
		const reply = await call(op, ...args);
		if (reply.ok) return reply.value;
		throw Object.assign(new Error(reply.error.message), reply.error);
	};
	const helper = (op) => (...args) => track(host(op, ...args));
	const tools = {
		ha: { read: helper("ha.read"), call: helper("ha.call") },
		http: (...args) => track(host("http", ...args).then((res) => ({ ...res, json: () => JSON.parse(res.body) }))),
		time: { local: helper("time.local") },
	};
	const ai = { text: helper("ai.text"), json: helper("ai.json"), choose: helper("ai.choose") };
	const store = { get: helper("store.get"), has: helper("store.has"), set: helper("store.set"), delete: helper("store.delete") };
	const later = Object.assign(helper("later"), { cancel: helper("later.cancel") });
	const expose = { sensor: helper("expose.sensor"), binary: helper("expose.binary") };
	const secrets = { get: helper("secrets.get") };
	const step = (name, fn) => track((async () => {
		const id = await host("step.start", name);
		try {
			const value = await fn();
			await host("step.end", id);
			return value;
		} catch (error) {
			await host("step.end", id, String(error?.message ?? error));
			throw error;
		}
	})());
	step.skip = helper("step.skip");
	const show = (value) => typeof value === "string" ? value : value instanceof Error ? value.message : JSON.stringify(value) ?? String(value);
	const log = (...values) => { call("log", values.map(show).join(" ")); };
	const scope = { tools, ai, store, later, expose, secrets, step, log, console: { log }, ...input.values };
	return async (body) => {
		let value, failure;
		try {
			value = await body(...input.params.map((name) => scope[name]));
		} catch (error) {
			failure = { error };
		}
		for (let i = 0; ; i++) {
			if (i === started.length) {
				await call("idle"); // a round trip: everything the body left running has moved on to its next call
				if (i === started.length) break;
			}
			try {
				await started[i].promise;
			} catch (error) {
				if (!started[i].observed) failure ??= { error };
			}
		}
		if (failure) throw failure.error;
		return { value };
	};
})`;

/** The body's first line in a stack of the script: after the sandbox's own lines and the frame's. */
const BODY_STARTS = 65;

/** The line of the body an error was thrown at, by its stack; undefined when no frame of the stack is in the body. */
export function bodyLine(body: string, stack = ""): number | undefined {
	const lines = body.split("\n").length;
	return [...stack.matchAll(/codemode\.js:(\d+):\d+/g)].map((frame) => Number(frame[1]) - BODY_STARTS + 1).find((line) => line >= 1 && line <= lines);
}

/**
 * The script for one body that passed `checkBody`. `values` are the data parameters: `ctx`, and `person` and `shared`.
 * It returns `{ value }`: a script with no such answer ended through the sandbox's `exit()`, without the frame.
 */
export function frame(body: string, values: { ctx: unknown; person?: unknown; shared?: unknown }): string {
	const params = paramsOf(values.person !== undefined);
	const input = JSON.stringify(JSON.stringify({ params, values }));
	return `return (${PRELUDE})(${HOST_GLOBAL}, JSON.parse(${input}))(async function (${params.join(", ")}) {
${body}
});`;
}
