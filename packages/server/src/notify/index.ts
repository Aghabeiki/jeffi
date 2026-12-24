/**
 * The always-on notification part, one entrypoint for `app.ts`: the Notifier with its sinks (Web Push, the optional
 * outbound webhook, the Home Assistant phone sink), the runtime watcher that raises approval, vault and run-failed
 * notifications, and the dead-man's switch. It also answers the `push_*` client frames (src/notify/push-frames.ts).
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AgentRuntime } from "../harness/runtime.ts";
import { watchRuntime } from "./events.ts";
import { HaMobileNotifySink } from "./ha-mobile.ts";
import { HeartbeatDoc } from "./heartbeat.ts";
import { Notifier, type NotifySink } from "./notifier.ts";
import { heartbeatFrom, type LiveHeartbeat, outboundSinkFrom } from "./settings.ts";
import { type PushTransport, WebPushSink } from "./webpush.ts";

export interface NotifyServiceOptions {
	runtime: AgentRuntime;
	/** Web Push transport (tests stub the push service). */
	pushTransport?: PushTransport;
	/** Extra sinks (tests); the outbound webhook comes from the `notify` settings (src/notify/settings.ts). */
	sinks?: NotifySink[];
	coalesceMs?: number;
}

export class NotifyService {
	readonly notifier: Notifier;
	readonly push: WebPushSink;
	readonly #runtime: AgentRuntime;
	readonly #unwatch: () => void;
	readonly #heartbeat: LiveHeartbeat;

	constructor(options: NotifyServiceOptions) {
		const { runtime } = options;
		this.#runtime = runtime;
		this.push = new WebPushSink({ dataDir: runtime.config.dataDir, settings: runtime.settings, ...(options.pushTransport ? { transport: options.pushTransport } : {}) });
		this.notifier = new Notifier({
			sinks: [this.push, outboundSinkFrom(runtime.settings), ...(options.sinks ?? []), new HaMobileNotifySink({ auth: runtime.auth, ha: runtime.ha, ...(runtime.config.supervisorToken === undefined ? {} : { supervisorToken: runtime.config.supervisorToken }) })],
			isAdmin: (userId) => {
				const actor = runtime.auth.actorById(userId);
				return actor?.role === "admin" && !actor.disabled;
			},
			// The runtime's guard also masks vault values and model keys: notifications get the same redaction as the chat.
			redact: (text) => runtime.guard.redact(text),
			...(options.coalesceMs === undefined ? {} : { coalesceMs: options.coalesceMs }),
		});
		this.#unwatch = watchRuntime(runtime, this.notifier);
		this.#heartbeat = heartbeatFrom(runtime.settings, () => this.healthy());
		this.#heartbeat.start();
	}

	/** Why the dead-man's switch did not ping at its last beat (undefined: it did, or none is set). */
	heartbeatError(): string | undefined {
		return this.#heartbeat.error();
	}

	/** The boot-log line: what notifies (names only, never secrets or URLs with credentials). */
	notices(): string[] {
		const outbound = this.notifier.sinks.some((s) => s.name.startsWith("outbound"));
		const devices = this.push.subscriptions.length;
		return [`notifications: web push (${devices} device${devices === 1 ? "" : "s"})${outbound ? ", outbound webhook" : ""}${this.#heartbeat.active ? ", dead-man's switch" : ""}`];
	}

	/** Healthy: the store takes a write. */
	async healthy(): Promise<boolean> {
		await this.#runtime.harness.commit(async (tx) => {
			(await tx.doc(HeartbeatDoc)).at = Date.now();
		}, BACKGROUND_CONTEXT);
		return true;
	}

	close(): void {
		this.#heartbeat.stop();
		this.#unwatch();
		this.notifier.close();
		this.push.close();
	}
}
