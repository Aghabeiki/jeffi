/**
 * The mock agent's Settings → Vault: an on vault with bw installed and logged in. Any API key whose client_id starts
 * with `user.` logs in except a secret of "wrong"; the server can change only while logged out, like the real bw.
 * Email + master password: any password but "wrong"; the account has two-step login (code 123456 for every method)
 * unless the email starts with "new", which gets new-device verification instead (code 123456 too).
 */
import type { ClientFrame, Json, ServerFrame, SettingsClientFrame, SettingsSectionId, SettingsView, VaultSettingsValues, VaultSettingsView } from "@jeffi/shared/protocol";
import { VAULT_SETTINGS_FRAME_TYPES } from "@jeffi/shared/protocol";

type Frame = Extract<ClientFrame, { type: "vault_login" | "vault_login_password" | "vault_login_code" | "vault_login_cancel" | "vault_logout" | "vault_folders" }>;

export class MockVaultSettings {
	#view: VaultSettingsView = {
		enabled: true,
		folders: ["jeffi"],
		idleMinutes: 480,
		sshTtlMinutes: 60,
		server: { kind: "us" },
		bw: { installed: true, version: "2026.11.1" },
		account: { status: "locked", email: "owner@example.com", serverUrl: "https://vault.bitwarden.com" },
	};

	/** The stored section's revision (the live facts do not move it, like the server's). */
	#revision = 0;
	/** `onEnabled` mirrors the vault frame (absent while off). */
	readonly #onEnabled: (on: boolean) => void;
	/** The generic settings RPC's views (mock/settings.ts): the `vault` one is kept here. */
	readonly #views: Map<SettingsSectionId, SettingsView>;
	constructor(onEnabled: (on: boolean) => void, views: Map<SettingsSectionId, SettingsView>) {
		this.#onEnabled = onEnabled;
		this.#views = views;
		this.#publish();
	}

	static handles(frame: ClientFrame): frame is Frame {
		return VAULT_SETTINGS_FRAME_TYPES.has(frame.type);
	}

	/** The `vault` settings view: stored values, and the live facts as meta. */
	#publish(): SettingsView {
		const { enabled, folders, idleMinutes, sshTtlMinutes, server, ...meta } = this.#view;
		const values: VaultSettingsValues = { enabled, folders, idleMinutes, sshTtlMinutes, server };
		const view: SettingsView = { section: "vault", revision: this.#revision, values: values as unknown as Json, meta: { server, ...meta } as unknown as Json };
		this.#views.set("vault", view);
		return view;
	}

	get frame(): ServerFrame {
		return { type: "settings_view", view: this.#publish() };
	}

	/** The vault frame's lock state changed (the account row follows it). */
	unlocked(on: boolean): ServerFrame {
		if (this.#view.account.status !== "unauthenticated") this.#view = { ...this.#view, account: { ...this.#view.account, status: on ? "unlocked" : "locked" } };
		return this.frame;
	}

	/** `settings_save` of the `vault` section, like the server's: a stale revision is refused, the answer is the new view. */
	save(frame: SettingsClientFrame & { type: "settings_save" }, ack: (data?: Json) => void, nack: (error: string) => void, broadcast: (f: ServerFrame) => void): void {
		const p = (frame.values ?? {}) as Partial<VaultSettingsValues>;
		if (frame.revision !== this.#revision) return nack("stale: the vault settings changed since you loaded them; reload and try again");
		if (p.idleMinutes !== undefined && (!Number.isInteger(p.idleMinutes) || p.idleMinutes < 1)) return nack("idleMinutes must be a whole number of minutes from 1 to 10080");
		const loggedIn = this.#view.account.status !== "unauthenticated";
		const server = p.server && !loggedIn ? p.server : this.#view.server;
		this.#view = {
			...this.#view,
			...(p.enabled === undefined ? {} : { enabled: p.enabled }),
			...(p.folders === undefined ? {} : { folders: p.folders.map((f) => f.trim()).filter(Boolean) }),
			...(p.idleMinutes === undefined ? {} : { idleMinutes: p.idleMinutes }),
			...(p.sshTtlMinutes === undefined ? {} : { sshTtlMinutes: p.sshTtlMinutes }),
			server,
		};
		this.#revision++;
		if (p.enabled !== undefined) this.#onEnabled(p.enabled);
		setTimeout(() => {
			const view = this.#publish();
			broadcast({ type: "settings_view", view });
			ack(view as unknown as Json);
		}, 300);
	}

	receive(frame: Frame, ack: (data?: Json) => void, nack: (error: string) => void, broadcast: (f: ServerFrame) => void): void {
		const done = () => {
			broadcast(this.frame);
			ack();
		};
		switch (frame.type) {
			case "vault_login":
				return setTimeout(() => {
					if (!frame.clientId.startsWith("user.") || frame.clientSecret === "wrong") return nack("Bitwarden did not accept the API key (check client_id, client_secret and the server)");
					const url = this.#view.server.kind === "custom" ? this.#view.server.url : this.#view.server.kind === "eu" ? "https://vault.bitwarden.eu" : "https://vault.bitwarden.com";
					this.#view = { ...this.#view, account: { status: "locked", email: "owner@example.com", ...(url ? { serverUrl: url } : {}) } };
					done();
				}, 700) as unknown as void;
			case "vault_login_password":
				return setTimeout(() => {
					if (frame.password === "wrong") return nack("Bitwarden did not accept the email or master password (check both, and the server)");
					const kind = frame.email.startsWith("new") ? "new_device" : "two_factor";
					this.#view = { ...this.#view, pendingLogin: { kind, method: frame.method, email: frame.email, expiresAt: Date.now() + 5 * 60_000 } };
					broadcast(this.frame);
					ack({ step: "code", kind });
				}, 500) as unknown as void;
			case "vault_login_code":
				return setTimeout(() => {
					const pending = this.#view.pendingLogin;
					if (!pending) return nack("no log in is waiting for a code; log in again");
					const { pendingLogin: _, ...rest } = this.#view;
					if (frame.code.replace(/\s+/g, "") !== "123456") {
						this.#view = { ...rest, lastError: "Bitwarden did not accept that code; log in again to get a new one" };
						broadcast(this.frame);
						return nack("Bitwarden did not accept that code; log in again to get a new one");
					}
					const url = this.#view.server.kind === "custom" ? this.#view.server.url : this.#view.server.kind === "eu" ? "https://vault.bitwarden.eu" : "https://vault.bitwarden.com";
					this.#view = { ...rest, account: { status: "locked", email: pending.email, ...(url ? { serverUrl: url } : {}) } };
					broadcast(this.frame);
					ack({ step: "done" });
				}, 500) as unknown as void;
			case "vault_login_cancel": {
				const { pendingLogin: _, ...rest } = this.#view;
				this.#view = rest;
				return done();
			}
			case "vault_folders":
				return ack({ folders: ["jeffi-lab", "Infra", "Personal"] } as unknown as Json);
			case "vault_logout":
				this.#view = { ...this.#view, account: { status: "unauthenticated" } };
				return setTimeout(done, 300) as unknown as void;
		}
	}
}
