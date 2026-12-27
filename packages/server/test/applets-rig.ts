/**
 * What `runApplet` needs, on doubles: HaClient against MockHa, the faux model, and in-memory
 * stand-ins for the applet's store, follow-ups, entities and secrets (the real ones come with the service).
 */
import { afterEach, expect, vi } from "vitest";
import { redactText } from "../src/guard/redact.ts";
import { ModelManager } from "../src/models/manager.ts";
import { type AppletExecution, type AppletState, runApplet, type RunnerDeps } from "../src/applets/runner.ts";
import { setup } from "./ha-client-helpers.ts";
import { fauxModels, removeDir, tempDir } from "./helpers.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * Holds back the time limit of the next run until its call has begun. The sandbox starts that clock before its worker,
 * which can take longer to start than a short limit. The call's double says `begun()`; `timeOut()` waits for that and
 * then lets the limit pass. `timeoutMs` must be a delay no other timer has.
 */
export function heldLimit(timeoutMs: number) {
	const real = globalThis.setTimeout;
	const held: (() => void)[] = [];
	const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) =>
		ms === timeoutMs ? (held.push(run), real(() => {}, 0)) : real(run, ms)) as typeof setTimeout);
	cleanups.push(() => spy.mockRestore());
	let begun!: () => void;
	const arrived = new Promise<void>((resolve) => (begun = resolve));
	return {
		begun: () => begun(),
		async timeOut() {
			await arrived;
			spy.mockRestore();
			expect(held).toHaveLength(1);
			held[0]!();
		},
	};
}

/** Stand-ins with the plan's refusals, so the tests show those reach the body as errors. */
function memoryState(secrets: Record<string, string>) {
	const stored = new Map<string, unknown>();
	const followUps = new Map<string, { delay: string; data?: unknown }>();
	const exposed: unknown[][] = [];
	const writes: unknown[][] = [];
	const state: AppletState = {
		store: {
			get: (key) => stored.get(key) ?? null,
			has: (key) => stored.has(key),
			set(key, value, options) {
				if (JSON.stringify(value).length > 1024 * 1024) throw new Error("the store is full (1 MB per applet)");
				writes.push([key, options]);
				stored.set(key, value);
			},
			delete: (key) => void stored.delete(key),
		},
		later: {
			schedule(delay, { key, data }) {
				if (key === "stopped") throw new Error("the applet is stopped");
				followUps.set(key, { delay, data });
			},
			cancel: (key) => followUps.delete(key),
		},
		expose: {
			sensor(key, value, attributes) {
				if (key === "undeclared") throw new Error(`sensor "${key}" is not declared in the settings`);
				exposed.push(["sensor", key, value, attributes]);
			},
			binary(key, on) {
				if (key === "undeclared") throw new Error(`binary sensor "${key}" is not declared in the settings`);
				exposed.push(["binary", key, on]);
			},
		},
		secrets: {
			get(name) {
				const value = secrets[name];
				if (value === undefined) throw new Error(`secret "${name}" is not set`);
				return value;
			},
			values: () => Object.values(secrets),
		},
	};
	return { state, stored, followUps, exposed, writes };
}

export async function appletRig(options: { fetch?: typeof fetch; secrets?: Record<string, string>; serviceTimeoutMs?: number; connect?: boolean } = {}) {
	const { mock, ha, settings } = await setup("auto", options.serviceTimeoutMs === undefined ? {} : { serviceTimeoutMs: options.serviceTimeoutMs });
	const dir = await tempDir("jeffi-applets-");
	cleanups.push(() => removeDir(dir));
	const { faux, setup: base } = fauxModels();
	const models = new ModelManager({ dataDir: dir, settings, env: {}, base });
	if (options.connect !== false) await ha.reconfigure();
	const memory = memoryState(options.secrets ?? {});
	const deps: RunnerDeps = { ha, models, redact: redactText, now: () => Date.parse("2026-12-21T23:30:00Z"), fetch: options.fetch ?? fetch };
	const execute = (body: string, more: Partial<AppletExecution> = {}) =>
		runApplet(deps, {
			body,
			trigger: { kind: "manual" },
			inputs: {},
			applet: { name: "Test", version: 1 },
			test: false,
			contents: more.test === true && more.person === undefined,
			model: { provider: "faux", modelId: "faux-1", name: "Faux 1" },
			limits: { timeoutMs: 5000, memoryBytes: 128 * 1024 * 1024, aiCalls: 5, aiTokens: 20_000 },
			state: memory.state,
			...more,
		});
	return { ...memory, mock, ha, faux, deps, execute };
}
