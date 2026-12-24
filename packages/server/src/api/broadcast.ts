/**
 * What the API pushes to its sockets: a frame to every admin, to everyone as each person's own version, a person's MCP
 * sign-in status, and the debounced conversations list. It owns no socket; src/api/server.ts owns the
 * client set and the actor lookup it is given.
 */
import type { ConversationSummary, ServerFrame } from "@jeffi/shared/protocol";
import type { WebSocket } from "ws";
import type { Actor } from "../auth/store.ts";
import type { AgentRuntime } from "../harness/runtime.ts";
import { conversationsFor } from "./frames.ts";
import type { Subscriber } from "./hub.ts";

export type Client = Subscriber & { socket: WebSocket; subscriptions: Set<string>; alive: boolean; sessionHash: string; userId: number };

export interface BroadcasterOptions {
	runtime: AgentRuntime;
	clients: ReadonlySet<Client>;
	actorFor: (client: Client) => Actor | undefined;
}

export class Broadcaster {
	readonly #runtime: AgentRuntime;
	readonly #clients: ReadonlySet<Client>;
	readonly #actorFor: (client: Client) => Actor | undefined;
	#conversationsJson = "";
	#conversationsTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(options: BroadcasterOptions) {
		this.#runtime = options.runtime;
		this.#clients = options.clients;
		this.#actorFor = options.actorFor;
	}

	/** To every admin socket: hosts, MCP, vault, browser, memory and settings views are never a member's. */
	toAdmins(frame: ServerFrame): void {
		for (const client of this.#clients) if (this.#actorFor(client)?.role === "admin") client.send(frame);
	}

	/** To every socket, each its own person's version (their conversations, approvals and grants). */
	toEach(frameFor: (actor: Actor) => ServerFrame): void {
		for (const client of this.#clients) {
			const actor = this.#actorFor(client);
			if (actor !== undefined) client.send(frameFor(actor));
		}
	}

	/** Push per-person `mcp_oauth` status to `userId`'s sockets (or every eligible socket when `userId` is undefined). */
	mcpOAuth(userId?: number): void {
		for (const client of this.#clients) {
			if (userId !== undefined && client.userId !== userId) continue;
			const actor = this.#actorFor(client);
			if (actor === undefined || actor.role === "restricted") continue;
			client.send({ type: "mcp_oauth", services: this.#runtime.mcpOAuth.connectedServicesFor(actor.userId) });
		}
	}

	scheduleConversations(delay = 250): void {
		if (this.#conversationsTimer !== undefined) {
			// A pending 250 ms push is not held back for an immediate one (a member's hello).
			if (delay > 0) return;
			clearTimeout(this.#conversationsTimer);
		}
		this.#conversationsTimer = setTimeout(() => {
			this.#conversationsTimer = undefined;
			void this.#runtime
				.listConversations()
				.then((conversations: ConversationSummary[]) => {
					const text = JSON.stringify(conversations);
					if (text === this.#conversationsJson) return;
					this.#conversationsJson = text;
					this.toEach((actor) => ({ type: "conversations", conversations: conversationsFor(conversations, actor) }));
				})
				.catch(() => undefined); // best effort: the next change schedules the push again
		}, delay);
	}

	/** Remember the conversations list as it is now, so the first change after listening is a real one. */
	async primeConversations(): Promise<void> {
		this.#conversationsJson = JSON.stringify(await this.#runtime.listConversations());
	}

	/** Cancel the pending conversations push. */
	stop(): void {
		if (this.#conversationsTimer !== undefined) clearTimeout(this.#conversationsTimer);
	}
}
