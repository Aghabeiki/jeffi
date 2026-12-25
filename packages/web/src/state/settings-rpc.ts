/**
 * Generic settings RPC (`settings_get` / `settings_save`), section preloading, and view-adopting helpers for `Controller`.
 */
import type {
	Json,
	ModelsView,
	PackageClientFrame,
	SettingsSectionId as RpcSettingsSectionId,
	VaultSettingsPatch,
} from "@jeffi/shared/protocol";
import type { AckOf, AckResult, Client } from "./client.ts";
import type { SettingsSectionId, Store } from "./store.ts";

export class SettingsRpc {
	readonly #client: Client;
	readonly #store: Store;
	readonly #loads = new Map<string, Promise<AckResult>>();

	constructor(client: Client, store: Store) {
		this.#client = client;
		this.#store = store;
	}

	loadSection(section: SettingsSectionId): void {
		switch (section) {
			case "prompt":
				void this.load("instructions");
				return;
			case "agents":
				void this.load("roles");
				return;
			case "runbooks":
				void this.load("runbooks");
				return;
			case "mcp":
				void this.loadMcp();
				return;
			case "models":
				void this.loadModels();
				return;
			case "observability":
				void this.load("observability");
				void this.load("diagnostics");
				return;
			case "ha":
				void this.load("ha");
				void this.load("mqtt");
				return;
			case "general":
			case "search":
			case "browser":
			case "notify":
			case "policy":
			case "packages":
			case "household":
			case "voice":
			case "vault":
				void this.load(section);
				return;
			default:
				return;
		}
	}

	/** One load per key at a time: the dialog and the screen that opened asking for the same view share the request. */
	#once(key: string, start: () => Promise<AckResult>): Promise<AckResult> {
		const inflight = this.#loads.get(key);
		if (inflight !== undefined) return inflight;
		const load = start()
			.catch((e: unknown): AckResult => ({ ok: false, error: e instanceof Error ? e.message : String(e) }))
			.finally(() => this.#loads.delete(key));
		this.#loads.set(key, load);
		return load;
	}

	load(section: RpcSettingsSectionId): Promise<AckResult> {
		return this.#once(section, () =>
			this.#client.request({ type: "settings_get", section }, 20_000).then((r) => {
				if (r.ok && r.data) {
					this.#store.dispatch({ type: "frame", frame: { type: "settings_view", view: r.data } });
				}
				return r;
			}),
		);
	}

	/** The MCP servers view arrives as a broadcast frame; the ack only says whether the request worked. */
	loadMcp(): Promise<AckResult> {
		return this.#once("mcp", () => this.#client.request({ type: "mcp_get" }));
	}

	loadModels(): Promise<AckResult> {
		return this.#once("models", () => this.refreshModels());
	}

	save(
		section: RpcSettingsSectionId,
		revision: number,
		opts: { values?: unknown; secrets?: Record<string, string | null>; reset?: boolean },
	): Promise<AckResult> {
		return this.#client
			.request(
				{
					type: "settings_save",
					section,
					revision,
					...(opts.values === undefined ? {} : { values: opts.values as Json }),
					...(opts.secrets === undefined ? {} : { secrets: opts.secrets }),
					...(opts.reset === true ? { reset: true } : {}),
				},
				20_000,
			)
			.then((r) => {
				if (r.ok && r.data) {
					this.#store.dispatch({ type: "frame", frame: { type: "settings_view", view: r.data } });
				}
				return r;
			});
	}

	/** Save a policy change: the stored vault values with `patch` merged in, on the revision the screen was built on. */
	saveVault(patch: VaultSettingsPatch): Promise<AckResult> {
		const view = this.#store.get().settingsViews.vault;
		if (view === undefined) return Promise.resolve({ ok: false, error: "the vault settings are not loaded yet" });
		return this.save("vault", view.revision, { values: { ...(view.values as object), ...patch } });
	}

	packageRequest(frame: PackageClientFrame, timeoutMs: number): Promise<AckResult> {
		return this.#client.request(frame, timeoutMs).then((r) => {
			if (r.ok && r.data) {
				this.#store.dispatch({ type: "frame", frame: { type: "settings_view", view: r.data } });
			}
			return r;
		});
	}

	/** Take the models view a models frame acked with into the store. */
	adoptModelsView<R extends AckOf<"models_get">>(r: R): R {
		if (r.ok) this.#adopt(r.data);
		return r;
	}

	/** `endpoint_save` acks with the view inside its data. */
	adoptEndpointSave(r: AckOf<"endpoint_save">): AckOf<"endpoint_save"> {
		if (r.ok) this.#adopt(r.data.view);
		return r;
	}

	#adopt(view: ModelsView | undefined): void {
		if (view !== undefined && typeof view.revision === "number") this.#store.dispatch({ type: "frame", frame: { type: "models", models: view } });
	}

	async refreshModels(): Promise<AckOf<"models_get">> {
		return this.adoptModelsView(await this.#client.request({ type: "models_get" }));
	}
}
