/**
 * Applet secrets: named values the admin types in, kept under `applets/` in the settings store's secrets table. No API
 * gives a value back; only a run reads one.
 */
import { SettingsError, type SecretStore } from "../store/settings.ts";
import { MIN_MASK_LENGTH } from "../vault/mask.ts";
import { SECRET_NAME } from "./model.ts";

const PREFIX = "applets/";

export class AppletSecrets {
	readonly #secrets: SecretStore;
	readonly #changed: () => void;

	constructor(secrets: SecretStore, changed: () => void) {
		this.#secrets = secrets;
		this.#changed = changed;
	}

	/** Add or replace. */
	set(name: string, value: string): void {
		if (!SECRET_NAME.test(name)) throw new SettingsError("A secret name has lower-case letters, digits and _, and starts with a letter.");
		if (value.length < MIN_MASK_LENGTH) throw new SettingsError(`A secret has at least ${MIN_MASK_LENGTH} characters: a shorter one cannot be hidden in logs.`);
		this.#secrets.set(PREFIX + name, value);
		this.#changed();
	}

	delete(name: string): boolean {
		const gone = this.#secrets.delete(PREFIX + name);
		if (gone) this.#changed();
		return gone;
	}

	isSet(name: string): boolean {
		return this.#secrets.has(PREFIX + name);
	}

	names(): string[] {
		return this.#secrets.names(PREFIX).map((name) => name.slice(PREFIX.length));
	}

	/** For a run. */
	get(name: string): string | undefined {
		return this.#secrets.get(PREFIX + name);
	}

	/** The values of the secrets these versions declare: what is masked for an applet, given the versions kept of it. */
	declaredBy(versions: readonly { settings: { secrets: readonly string[] } }[]): string[] {
		return [...new Set(versions.flatMap((v) => v.settings.secrets))].flatMap((name) => this.get(name) ?? []);
	}

	/** Every applet secret's value. */
	values(): string[] {
		return this.#secrets.values(PREFIX);
	}
}
