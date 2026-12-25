/**
 * Notifications to the owner's devices: approval needed, run failed, vault unlock needed, applet at its daily AI limit.
 *
 * Every notification is a title and a short summary, redacted and clipped here, never raw command output or secrets
 * (callers pass summaries; this layer redacts again and clips). Notifications of one category arriving within
 * `coalesceMs` are merged into one ("3 approvals waiting"), and at most `maxPerMinute` go out per minute; the rest are
 * counted into the next one that goes out. Sinks: Web Push (webpush.ts) and an optional outbound webhook (outbound.ts).
 */
import { reportProblem } from "../diagnostics/problem.ts";

export type NotificationCategory = "approval" | "run_failed" | "vault" | "applet";

export interface Notification {
	category: NotificationCategory;
	title: string;
	body: string;
	/** Conversation to open on click. */
	conversationId?: string;
	/** The household user this is for; absent: the owner/admins (vault waits). Never coalesced across users. */
	userId?: number;
}

/** What a sink receives: already coalesced, redacted and clipped. */
export interface OutgoingNotification {
	category: NotificationCategory;
	title: string;
	body: string;
	/** Notifications with the same tag replace each other on the device. */
	tag: string;
	/** Path the app opens on click, e.g. "/?conv=12". */
	url: string;
	/** The one chat to open; absent when there is none or the notification stands for several. */
	conversationId?: string;
	/** How many notifications this one stands for. */
	count: number;
	at: number;
	/** The household user this is for; absent: the owner/admins. */
	userId?: number;
}

export interface NotifySink {
	readonly name: string;
	/** Reaches the owner's own devices (all of them): never given a notification meant for a non-admin user. */
	readonly ownerOnly?: boolean;
	send(notification: OutgoingNotification): Promise<void>;
}

export interface NotifierOptions {
	sinks: NotifySink[];
	redact: (text: string) => string;
	coalesceMs?: number;
	maxPerMinute?: number;
	now?: () => number;
	/** Whether this household user is an active admin; owner-only sinks skip other people's notifications. Absent: nobody is. */
	isAdmin?: (userId: number) => boolean;
	onError?: (sink: string, error: unknown) => void;
}

const LABEL: Record<NotificationCategory, (n: number) => string> = {
	approval: (n) => `${n} approvals waiting`,
	run_failed: (n) => `${n} runs failed`,
	vault: () => "Vault unlock needed",
	applet: (n) => `${n} applets reached their daily AI limit`,
};

export const TITLE_MAX = 80;
export const BODY_MAX = 180;

function clip(text: string, max: number): string {
	const oneLine = text.replace(/\s+/g, " ").trim();
	return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

export class Notifier {
	readonly #options: Required<Omit<NotifierOptions, "onError" | "isAdmin">> & Pick<NotifierOptions, "onError" | "isAdmin">;
	/** Keyed by `${category}:${userId ?? "admin"}`, so one person's notifications never merge with another's. */
	readonly #pending = new Map<string, { items: Notification[]; timer: ReturnType<typeof setTimeout> }>();
	/** Send times per person (`userId ?? "admin"`), so one noisy member can never use up the admins' rate limit. */
	readonly #sent = new Map<string, number[]>();
	/** Notifications held back by the rate limit, per category and person: counted into that key's next one. */
	readonly #suppressed = new Map<string, number>();
	#closed = false;
	/** Every notification handed to the sinks (tests, diagnostics). */
	readonly history: OutgoingNotification[] = [];

	constructor(options: NotifierOptions) {
		this.#options = { coalesceMs: 3000, maxPerMinute: 6, now: Date.now, ...options };
	}

	get sinks(): readonly NotifySink[] {
		return this.#options.sinks;
	}

	notify(notification: Notification): void {
		if (this.#closed || this.#options.sinks.length === 0) return;
		const key = `${notification.category}:${notification.userId ?? "admin"}`;
		const pending = this.#pending.get(key);
		if (pending !== undefined) {
			pending.items.push(notification);
			return;
		}
		const timer = setTimeout(() => void this.#flush(key), this.#options.coalesceMs);
		timer.unref?.();
		this.#pending.set(key, { items: [notification], timer });
	}

	/** Send everything pending now (tests, shutdown). */
	async flush(): Promise<void> {
		for (const key of [...this.#pending.keys()]) await this.#flush(key);
	}

	close(): void {
		this.#closed = true;
		for (const p of this.#pending.values()) clearTimeout(p.timer);
		this.#pending.clear();
	}

	async #flush(key: string): Promise<void> {
		const pending = this.#pending.get(key);
		if (pending === undefined) return;
		clearTimeout(pending.timer);
		this.#pending.delete(key);
		const category = pending.items[0]!.category;
		const userId = pending.items[0]!.userId;
		const now = this.#options.now();
		const person = String(userId ?? "admin");
		const sent = this.#sent.get(person) ?? [];
		this.#sent.set(person, sent);
		while (sent.length > 0 && now - sent[0]! > 60_000) sent.shift();
		if (sent.length >= this.#options.maxPerMinute) {
			this.#suppressed.set(key, (this.#suppressed.get(key) ?? 0) + pending.items.length);
			return;
		}
		sent.push(now);
		const items = pending.items;
		const last = items[items.length - 1]!;
		// Only this category's held-back ones: "+N more" must count the same kind of thing as the notification.
		const extra = this.#suppressed.get(key) ?? 0;
		this.#suppressed.delete(key);
		const count = items.length + extra;
		const redact = (t: string) => this.#options.redact(t);
		const title = items.length === 1 ? last.title : LABEL[category](items.length);
		let body = items.length === 1 ? last.body : `Latest: ${last.title}`;
		if (extra > 0) body = `${body} (+${extra} more held back)`;
		const conversationId = items.length === 1 ? last.conversationId : undefined;
		const out: OutgoingNotification = {
			category,
			title: clip(redact(title), TITLE_MAX),
			body: clip(redact(body), BODY_MAX),
			tag: category,
			url: conversationId === undefined ? "/" : `/?conv=${encodeURIComponent(conversationId)}`,
			...(conversationId === undefined ? {} : { conversationId }),
			count,
			at: now,
			...(userId === undefined ? {} : { userId }),
		};
		this.history.push(out);
		if (this.history.length > 100) this.history.shift();
		const ownerSinksMayHear = userId === undefined || this.#options.isAdmin?.(userId) === true;
		await Promise.all(
			this.#options.sinks.filter((sink) => ownerSinksMayHear || sink.ownerOnly !== true).map((sink) =>
				sink.send(out).catch((error) => {
					if (this.#options.onError) this.#options.onError(sink.name, error);
					else reportProblem("error", "notification_failed", { name: sink.name }, `[notify] ${sink.name} failed: ${(error as Error)?.message ?? error}`, error);
				}),
			),
		);
	}
}
