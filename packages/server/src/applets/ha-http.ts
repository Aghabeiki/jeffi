/**
 * The applet routes of the Jeffi integration in Home Assistant, all with its token (src/ha/integration.ts):
 *
 *   GET  /api/ha/applets?since=<revision>[&now=1]  every applet with an active version, and the runs that ended since
 *   POST /api/ha/applets/<slug>/input  {key, value}
 *   POST /api/ha/applets/<slug>/press  {key}
 *   POST /api/ha/applets/<slug>/run    {input?, wait?, timeout?}
 *   GET  /api/ha/applet-runs/<runId>   the result of a finished run
 *
 * The first one is a long poll: asked with the current revision, it answers when something changes, or `unchanged`
 * after 25 s. A revision is only compared, and one from before a restart is answered at once.
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { bool, compile, int, map, num, obj, opt, str, union, unknown, type Validator } from "@earendil-works/pi-schema";
import { json } from "../api/static.ts";
import type { AgentRuntime } from "../harness/runtime.ts";
import { authenticateIntegration, readJsonBody } from "../ha/integration.ts";
import { realTimer, type Timer } from "./clock.ts";
import type { HaApplet } from "./ha-entities.ts";
import { misfit } from "./model.ts";
import type { AppletService, FinishedRun } from "./service.ts";

const STATE_ROUTE = "/api/ha/applets";
const RUN_ROUTE = "/api/ha/applet-runs/";
const ACTION_ROUTE = /^\/api\/ha\/applets\/([a-z0-9_]+)\/(input|press|run)$/;
const POLL_MS = 25_000;
const WAIT_DEFAULT_S = 30;
const WAIT_MAX_S = 60;
const RUNS_REMEMBERED = 100;
const MAX_BODY_BYTES = 64 * 1024;
const QUEUE_FULL = "too many runs are waiting; this one was dropped";

const BODIES = {
	input: compile(obj({ key: str(), value: union([num(), str({ maxLength: 10_000 })]) })),
	press: compile(obj({ key: str() })),
	run: compile(obj({ input: opt(map(unknown())), wait: opt(bool()), timeout: opt(int({ minimum: 1, maximum: WAIT_MAX_S })) })),
} satisfies Record<string, Validator<unknown>>;

type Service = Pick<AppletService, "haApplets" | "trigger" | "requireReady" | "setInput" | "finishedRun" | "onChange" | "onRunFinished">;

const resultOf = ({ applet, runId, ok, error, result }: FinishedRun) => ({ applet, run_id: runId, ok, ...(error === undefined ? {} : { error }), result });

export class AppletHaRoutes {
	readonly #runtime: AgentRuntime;
	readonly #applets: Service;
	readonly #timer: Timer;
	/** Tells the revisions of this process from those of the one before. */
	readonly #boot = randomUUID();
	#revision = 0;
	#seen = "";
	#runs: { revision: number; run: FinishedRun }[] = [];
	/** Long polls that wait for a change. */
	readonly #polls = new Set<() => void>();
	/** Calls that wait for their run; each answers that the server stops. */
	readonly #calls = new Set<() => void>();
	readonly #off: (() => void)[];
	#closed = false;

	constructor(runtime: AgentRuntime, applets: Service, timer: Timer = realTimer) {
		this.#runtime = runtime;
		this.#applets = applets;
		this.#timer = timer;
		this.#off = [
			applets.onChange(() => {
				if (this.#polls.size > 0 && this.#look().changed) this.#wake();
			}),
			applets.onRunFinished((run) => {
				this.#runs = [...this.#runs, { revision: ++this.#revision, run }].slice(-RUNS_REMEMBERED);
				this.#wake();
			}),
		];
	}

	/** Shut down: what waits is answered now. */
	close(): void {
		this.#closed = true;
		for (const off of this.#off) off();
		this.#wake();
		for (const stop of [...this.#calls]) stop();
	}

	/** True when the request was one of these routes, and is answered. */
	async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
		const action = ACTION_ROUTE.exec(url.pathname);
		const runId = url.pathname.startsWith(RUN_ROUTE) ? url.pathname.slice(RUN_ROUTE.length) : undefined;
		if (url.pathname !== STATE_ROUTE && action === null && runId === undefined) return false;
		const method = action === null ? "GET" : "POST";
		if (req.method !== method) {
			req.resume();
			json(res, 405, { error: "method not allowed" });
		} else if (authenticateIntegration(this.#runtime, req, res, "Home Assistant is turned off in Settings → Home Assistant, or has no integration token")) {
			if (action !== null) await this.#act(req, res, action[1]!, action[2] as keyof typeof BODIES);
			else if (runId !== undefined) this.#result(res, Number(runId));
			else this.#state(res, url.searchParams);
		}
		return true;
	}

	// ---- state ----

	/** The applets as they are now; a new revision if they differ from what was last looked at. */
	#look(): { applets: HaApplet[]; changed: boolean } {
		const applets = this.#applets.haApplets();
		const seen = JSON.stringify(applets);
		const changed = seen !== this.#seen;
		if (changed) [this.#seen, this.#revision] = [seen, this.#revision + 1];
		return { applets, changed };
	}

	#wake(): void {
		for (const answer of [...this.#polls]) answer();
	}

	#state(res: ServerResponse, query: URLSearchParams): void {
		const [boot, number] = (query.get("since") ?? "").split(":");
		/** The revision the caller has, if it is one of this process. */
		const since = boot === this.#boot ? Number(number) : undefined;
		const answer = () => {
			const { applets } = this.#look();
			const revision = `${this.#boot}:${this.#revision}`;
			if (since === this.#revision) return json(res, 200, { revision, unchanged: true });
			json(res, 200, {
				revision,
				applets: applets.map(({ slug, name, on, entities }) => ({ slug, name, on, entities })),
				runs: since === undefined ? [] : this.#runs.filter((r) => r.revision > since).map((r) => resultOf(r.run)),
			});
		};
		this.#look();
		if (since !== this.#revision || query.has("now") || this.#closed) return answer();
		let cancel: (() => void) | undefined;
		const gone = () => {
			this.#polls.delete(done);
			cancel?.();
		};
		const done = () => {
			gone();
			res.off("close", gone);
			answer();
		};
		this.#polls.add(done);
		cancel = this.#timer(done, POLL_MS);
		res.once("close", gone);
	}

	#result(res: ServerResponse, runId: number): void {
		const run = Number.isSafeInteger(runId) ? this.#applets.finishedRun(runId) : undefined;
		if (run === undefined) json(res, 404, { error: "there is no finished run with this id" });
		else json(res, 200, resultOf(run));
	}

	// ---- input, button, call ----

	async #act(req: IncomingMessage, res: ServerResponse, slug: string, action: keyof typeof BODIES): Promise<void> {
		let body: unknown;
		try {
			body = await readJsonBody(req, res, MAX_BODY_BYTES);
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
			return json(res, 400, { error: "body is not JSON" });
		}
		if (body === undefined) return; // a 413 was sent
		const shape: Validator<unknown> = BODIES[action];
		if (!shape.check(body)) return json(res, 400, { error: shape.errors(body).map((e) => `${e.path || "body"}: ${e.message}`).join("; ") });
		const applet = this.#applets.haApplets().find((a) => a.slug === slug);
		if (applet === undefined) return json(res, 404, { error: `there is no applet "${slug}" in Home Assistant` });
		try {
			if (action === "press") this.#press(res, applet, body as { key: string });
			else if (action === "input") this.#input(res, applet, body as { key: string; value: number | string });
			else this.#call(res, applet, body as { input?: Record<string, unknown>; wait?: boolean; timeout?: number });
		} catch (error) {
			// What the service refuses is for the person to read: stopped, switching, a value it does not take.
			json(res, 409, { error: (error as Error).message });
		}
	}

	#press(res: ServerResponse, applet: HaApplet, { key }: { key: string }): void {
		if (!applet.triggers.some((t) => t.kind === "button" && t.key === key)) return json(res, 404, { error: `"${applet.name}" has no button "${key}"` });
		if (this.#applets.trigger(applet.id, "button", { button: key }) === "dropped") return json(res, 409, { error: QUEUE_FULL });
		json(res, 200, { ok: true });
	}

	/** An input that starts a run is not saved while nothing can start one. */
	#input(res: ServerResponse, applet: HaApplet, { key, value }: { key: string; value: number | string }): void {
		const starts = applet.triggers.some((t) => t.kind === "input" && t.key === key);
		if (starts) this.#applets.requireReady(applet.id);
		this.#applets.setInput(applet.id, key, value);
		if (starts && this.#applets.trigger(applet.id, "input", { input: key, value }) === "dropped") return json(res, 409, { error: `The value is saved, but ${QUEUE_FULL}.` });
		json(res, 200, { ok: true });
	}

	/** With `wait`, the answer is the run's result; without, its id, which a run that has to wait does not have yet. */
	#call(res: ServerResponse, applet: HaApplet, { input = {}, wait = false, timeout = WAIT_DEFAULT_S }: { input?: Record<string, unknown>; wait?: boolean; timeout?: number }): void {
		const trigger = applet.triggers.find((t) => t.kind === "call");
		if (trigger === undefined) return json(res, 409, { error: `"${applet.name}" cannot be called: it has no call trigger` });
		const wrong = trigger.input === undefined ? undefined : misfit(trigger.input, input);
		if (wrong !== undefined) return json(res, 400, { error: `input: ${wrong}` });
		let runId: number | undefined;
		/** Set when the run will never be: before `settle` is there, if it could not even begin. */
		let none = false;
		let settle: ((status: number, body: object) => void) | undefined;
		const offRun = this.#applets.onRunFinished((run) => {
			if (run.runId !== runId) return;
			if (run.ok) settle?.(200, resultOf(run));
			else settle?.(409, { error: run.error ?? "the run failed", run_id: run.runId });
		});
		let requested: string;
		try {
			requested = this.#applets.trigger(applet.id, "call", input, (id) => {
				runId = id;
				none = id === undefined;
				if (none) settle?.(409, { error: "the run was cancelled before it began" });
			});
		} catch (error) {
			offRun();
			throw error;
		}
		if (none) {
			offRun();
			return json(res, 500, { error: "the run could not begin" });
		}
		if (requested === "dropped" || !wait) {
			offRun();
			if (requested === "dropped") return json(res, 409, { error: QUEUE_FULL });
			return json(res, 200, { applet: applet.slug, run_id: runId ?? null, status: runId === undefined ? "waiting" : "started" });
		}
		let cancel: (() => void) | undefined;
		const forget = () => {
			settle = undefined;
			offRun();
			cancel?.();
			this.#calls.delete(stop);
			res.off("close", forget);
		};
		settle = (status, body) => {
			forget();
			json(res, status, body);
		};
		const stop = () => settle?.(503, { error: "Jeffi is stopping" });
		this.#calls.add(stop);
		cancel = this.#timer(() => settle?.(504, { error: `no result within ${timeout} s; the run goes on`, ...(runId === undefined ? {} : { run_id: runId }) }), timeout * 1000);
		res.once("close", forget);
	}
}
