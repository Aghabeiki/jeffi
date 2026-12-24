/** Test helpers for the vault: a fake `bw` (test/fixtures/fake-bw.mjs) with seeded folders and items. */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { HostConfig } from "../src/config/index.ts";
import type { Identity } from "../src/hosts/manager.ts";
import type { VaultConfig } from "../src/vault/config.ts";
import { SettingsStore } from "../src/store/settings.ts";
import { VAULT_SECTION } from "../src/vault/settings.ts";
import type { ServerFrame, SettingsView, VaultSettingsMeta, VaultSettingsPatch, VaultSettingsValues, VaultSettingsView } from "@jeffi/shared/protocol";
import type { TestClient } from "./helpers.ts";

export const FAKE_BW = resolve(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "fake-bw.mjs");
export const MASTER = "correct horse battery staple 42";
export const FOLDER_ID = "11111111-1111-4111-8111-111111111111";
export const OTHER_FOLDER_ID = "22222222-2222-4222-8222-222222222222";
export const API_TOKEN = "test-only-api-token-zz";
export const DB_PASSWORD = "Db-Pa55-word-XYZ-777";
export const OUTSIDE_SECRET = "outside-scope-secret-0000";

export interface FakeVaultState {
	loggedIn: boolean;
	password: string;
	folders: { id: string; name: string }[];
	items: Record<string, unknown>[];
	delayMs?: number;
	/** The next this-many `PUT /object/item/:id` are refused (a write conflict). */
	failPuts?: number;
	/** `POST /sync` fails (the network is down). */
	failSync?: boolean;
}

export function seedState(extra: Record<string, unknown>[] = []): FakeVaultState {
	return {
		loggedIn: true,
		password: MASTER,
		folders: [
			{ id: FOLDER_ID, name: "jeffi" },
			{ id: OTHER_FOLDER_ID, name: "personal" },
		],
		items: [
			{ id: "item-api", type: 2, name: "api-token", folderId: FOLDER_ID, notes: null, secureNote: { type: 0 }, fields: [{ name: "token", value: API_TOKEN, type: 1 }] },
			{ id: "item-db", type: 1, name: "db", folderId: FOLDER_ID, login: { username: "app", password: DB_PASSWORD, uris: [] } },
			{ id: "item-bank", type: 1, name: "bank", folderId: OTHER_FOLDER_ID, login: { username: "me", password: OUTSIDE_SECRET, uris: [] } },
			...extra,
		],
	};
}

export function writeFakeVault(appDir: string, state: FakeVaultState): void {
	mkdirSync(appDir, { recursive: true });
	writeFileSync(join(appDir, "fake-bw.json"), JSON.stringify(state, null, 2));
}

export function readFakeVault(appDir: string): FakeVaultState {
	return JSON.parse(readFileSync(join(appDir, "fake-bw.json"), "utf8"));
}

/**
 * Turn the vault on the way Settings → Vault does (the `vault` settings section in <dataDir>/jeffi.sqlite), with the fake bw
 * and its data in `appDir`: returns the runtime's vault seam (`startApp({ vault })`).
 */
export function vaultSeed(dataDir: string, appDir: string, patch: VaultSettingsPatch = {}): { bwPath: string; appDataDir: string } {
	const store = SettingsStore.open(dataDir);
	store.save(VAULT_SECTION, { ...store.value(VAULT_SECTION), enabled: true, folders: ["jeffi"], ...patch });
	store.close();
	return { bwPath: FAKE_BW, appDataDir: appDir };
}

export function fakeVaultConfig(appDir: string, overrides: Partial<VaultConfig> = {}): VaultConfig {
	return { bwPath: FAKE_BW, folders: ["jeffi"], idleMs: 8 * 60 * 60_000, sshTtlMs: 60 * 60_000, appDataDir: appDir, ...overrides };
}

/** Every file under `dir` (recursively) as text: sqlite, -wal, audit JSONL... */
export function allFilesText(dir: string): string {
	let out = "";
	for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
		if (!entry.isFile()) continue;
		try {
			out += readFileSync(join(entry.parentPath, entry.name)).toString("latin1");
		} catch {
			/* vanished */
		}
	}
	return out;
}

/** Local stand-ins: <root>/hosts/<name>-<identity>, so tests see which identity a call used. */
export function identityHosts(root: string) {
	return (host: HostConfig, identity: Identity = "observer") => {
		const cwd = join(root, "hosts", `${host.name}-${identity}`);
		mkdirSync(cwd, { recursive: true });
		return new NodeExecutionEnv({ cwd });
	};
}

/** The screen's flat view of a `vault` settings view (values with meta; `server` is the one in effect). */
export function flatVault(view: SettingsView): VaultSettingsView {
	const { server: _server, ...values } = view.values as unknown as VaultSettingsValues;
	return { ...values, ...(view.meta as unknown as VaultSettingsMeta) };
}

/** The next `vault` settings view a client is sent that satisfies `predicate` (pushed on a change, or the answer to `settings_get`). */
export async function nextVaultView(client: TestClient, predicate: (v: VaultSettingsView) => boolean): Promise<VaultSettingsView> {
	const f = await client.next<Extract<ServerFrame, { type: "settings_view" }>>((x) => x.type === "settings_view" && x.view.section === "vault" && predicate(flatVault(x.view)), 15_000);
	return flatVault(f.view);
}

/** Ask for the vault settings view and wait for the first that satisfies `predicate`. */
export async function vaultView(client: TestClient, predicate: (v: VaultSettingsView) => boolean): Promise<VaultSettingsView> {
	// The ack is awaited too: a dangling request would time out as an unhandled rejection after its test ended (on a
	// slow machine, when the view arrived first and the test moved on and closed the app).
	const [view] = await Promise.all([nextVaultView(client, predicate), client.request({ type: "settings_get", section: "vault" })]);
	return view;
}

/** What the screen does: read the view, merge the patch into its stored values and save them on that revision. */
export async function saveVault(client: TestClient, patch: VaultSettingsPatch | Record<string, unknown>) {
	const got = await client.request({ type: "settings_get", section: "vault" });
	if (!got.ok) return got;
	const view = got.data as unknown as SettingsView;
	return client.request({ type: "settings_save", section: "vault", revision: view.revision, values: { ...(view.values as object), ...patch } as never });
}
