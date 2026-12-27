/**
 * The real `store`, `later`, `expose` and `secrets` of one execution, for the version that runs: what it may name is
 * what that version's settings declare. In a person's part, `store` and `later` are that person's own.
 */
import type { Json } from "@jeffi/shared/protocol";
import { redactJson } from "../guard/redact.ts";
import { SecretMask } from "../vault/mask.ts";
import { durationMs, type AppletSettings } from "./model.ts";
import type { AppletState } from "./runner.ts";
import type { AppletSecrets } from "./secrets.ts";
import type { AppletStateStore, StoredEntry } from "./state-store.ts";
import type { AppletStore } from "./store.ts";

const STORE_MAX_BYTES = 1024 * 1024;
/** More than this is not copied for a try: each entry is redacted on the server's main thread. */
const COPY_MAX_ENTRIES = 5000;
/** Each person's own, so that one cannot fill the store for the others. */
const PERSON_STORE_MAX_BYTES = 100 * 1024;
const SENSOR_MAX_BYTES = 256 * 1024;

/** Asked by the runner before it masks the value, which for a large one is the costly part. */
export function checkSensorSize(value: unknown, attributes?: unknown): void {
	const bytes = Buffer.byteLength(JSON.stringify(value ?? null)) + Buffer.byteLength(JSON.stringify(attributes ?? {}));
	if (bytes > SENSOR_MAX_BYTES) throw new Error("the sensor is too large (256 KB with its attributes)");
}

export interface StoreCopy {
	entries: StoredEntry[];
	/** How many of them had something hidden. */
	hidden: number;
	/** How many are not there, since a key holds a secret. */
	leftOut: number;
}

/**
 * A store's entries as a try may have them. An entry goes through the rule of a run's record under its key, so that the
 * key's name counts, and stricter: under a credential name nothing stays, and every applet secret is masked as far as a
 * known literal is, whether a version declares it or not. Keys are left as they are, so `redact` is asked about each.
 */
export function copyStore(entries: readonly StoredEntry[], secrets: { declared: readonly string[]; all: readonly string[] }, redact: (text: string) => string): StoreCopy {
	if (entries.length > COPY_MAX_ENTRIES) throw new Error("The store has more than 5,000 entries, so it is not copied. Leave real_store out.");
	const mask = new SecretMask();
	mask.add(secrets.declared);
	mask.setKnown(secrets.all);
	const hide = (data: unknown) => redactJson(mask.applyDeep(data), redact, { whole: true });
	const keyHolds = (value: unknown): boolean => value !== null && typeof value === "object" && Object.entries(value).some(([key, inner]) => (!Array.isArray(value) && redact(key) !== key) || keyHolds(inner));
	const copy: StoreCopy = { entries: [], hidden: 0, leftOut: 0 };
	for (const { key, json, expiresAt } of entries) {
		const value = JSON.parse(json) as Json;
		const shown = (hide({ [key]: value }) as Record<string, Json>)[key]!;
		if (hide(key) !== key || keyHolds(shown)) {
			copy.leftOut++;
			continue;
		}
		const text = JSON.stringify(shown);
		if (text !== JSON.stringify(value)) copy.hidden++;
		copy.entries.push({ key, json: text, ...(expiresAt === undefined ? {} : { expiresAt }) });
	}
	return copy;
}

export interface StateDeps {
	applets: AppletStore;
	kept: AppletStateStore;
	secrets: Pick<AppletSecrets, "get" | "declaredBy">;
	now: () => number;
	followUpScheduled: () => void;
	/** A sensor was written. */
	changed: () => void;
}

function after(deps: StateDeps, duration: unknown): number {
	const ms = durationMs(duration);
	if (ms === undefined) throw new Error(`"${String(duration)}" is not a duration such as 30s, 5m, 1h or 1d`);
	return deps.now() + ms;
}

/** `run`: the execution this state is for; `userId`: the person whose part it is. */
export function appletState(deps: StateDeps, id: number, settings: AppletSettings, run: { version: number; test: boolean; kind: string; userId?: number }): AppletState {
	const { kept, secrets } = deps;
	const { userId } = run;
	const scope = { testVersion: run.test ? run.version : undefined, userId };
	// An older version may have left a secret in the store, so every kept version's secrets are masked.
	const versions = deps.applets.versions(id);
	const read = (key: string) => kept.getValue(id, String(key), userId);
	const sensor = (kind: "sensor" | "binary_sensor", key: string, value: unknown, attributes?: Record<string, unknown>) => {
		if (userId !== undefined) throw new Error("expose is not available in forPerson: a sensor is seen by everyone");
		if (!settings.sensors.some((s) => s.kind === kind && s.key === key)) throw new Error(`${kind} "${key}" is not declared in the settings`);
		kept.setEntity(id, kind, key, value, attributes);
		deps.changed();
	};
	return {
		store: {
			get(key) {
				const json = read(key);
				return json === undefined ? null : (JSON.parse(json) as unknown);
			},
			has: (key) => read(key) !== undefined,
			set(key, value, options) {
				const name = String(key);
				const json = JSON.stringify(value);
				if (json === undefined) throw new Error("store.set needs a value");
				const others = kept.bytesBeside(id, name, userId);
				if (others + Buffer.byteLength(name) + Buffer.byteLength(json) > (userId === undefined ? STORE_MAX_BYTES : PERSON_STORE_MAX_BYTES)) {
					throw new Error(userId === undefined ? "the store is full (1 MB per applet)" : "your store is full (100 KB per person)");
				}
				kept.setValue(id, name, json, options?.expires === undefined ? undefined : after(deps, options.expires), userId);
			},
			delete: (key) => kept.deleteValue(id, String(key), userId),
		},
		later: {
			schedule(delay, options) {
				const key = options?.key;
				// A test run may leave a follow-up for an applet that is off; that follow-up may not leave another.
				if (deps.applets.get(id)?.on !== true && !(run.test && run.kind === "manual")) throw new Error("the applet is stopped");
				if (!settings.followUps.some((f) => f.key === key)) throw new Error(`follow-up "${key}" is not declared in the settings`);
				kept.setFollowUp(id, key, after(deps, delay), options.data, scope);
				deps.followUpScheduled();
			},
			cancel: (key) => kept.cancelFollowUp(id, String(key), scope),
		},
		expose: {
			sensor: (key, value, attributes) => sensor("sensor", key, value, attributes),
			binary: (key, on) => sensor("binary_sensor", key, on === true),
		},
		secrets: {
			get(name) {
				if (!settings.secrets.includes(name)) throw new Error(`secret "${name}" is not declared in the settings`);
				const value = secrets.get(name);
				if (value === undefined) throw new Error(`secret "${name}" is not set`);
				return value;
			},
			values: () => secrets.declaredBy(versions),
		},
	};
}
