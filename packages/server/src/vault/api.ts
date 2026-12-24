/**
 * Settings → Vault account actions over the WebSocket (admin session only; the view and the policy save are the `vault`
 * section of the generic settings RPC, api/settings-sections.ts): API-key login, email + master password login (+ two-step / new-device code, bw-login.ts) and logout. The API
 * key, the master password and the codes are used once (one bw child's environment, password file or prompt) and never
 * logged, stored, audited or echoed: errors are the vault's fixed messages.
 */
import type { ClientFrame, Json, VaultSettingsClientFrame } from "@jeffi/shared/protocol";
import { VAULT_SETTINGS_FRAME_TYPES, VAULT_TWO_FACTOR_METHODS, type VaultTwoFactorMethod } from "@jeffi/shared/protocol";
import type { AgentRuntime } from "../harness/runtime.ts";
import { VaultError } from "./bw.ts";

export class VaultApiError extends Error {
	override name = "VaultApiError";
}

export function isVaultSettingsFrame(frame: ClientFrame): frame is VaultSettingsClientFrame {
	return VAULT_SETTINGS_FRAME_TYPES.has(frame.type);
}

const MAX_KEY = 512;
const methodName = (method: VaultTwoFactorMethod): string => VAULT_TWO_FACTOR_METHODS.find((m) => m.value === method)?.name ?? String(method);
/** An email for argv: one address, no leading dash (never an option), no spaces or control characters. */
const EMAIL = /^[^\s@\-][^\s@]{0,200}@[^\s@]{1,200}$/;

/** A two-step code as the method gives it (spaces dropped): digits for authenticator / email / new device, modhex for YubiKey. */
export function checkCode(raw: unknown, kind: "two_factor" | "new_device", method: VaultTwoFactorMethod): string {
	const code = typeof raw === "string" ? raw.replace(/\s+/g, "") : "";
	if (code === "") throw new VaultApiError("enter the code");
	const ok = kind === "two_factor" && method === 3 ? /^[cbdefghijklnrtuv]{32,64}$/i.test(code) : /^[0-9A-Za-z]{4,12}$/.test(code);
	if (!ok) throw new VaultApiError(kind === "two_factor" && method === 3 ? "that does not look like a YubiKey OTP (touch the key with the cursor in the field)" : "that does not look like a Bitwarden code");
	return code;
}

export async function handleVaultSettingsFrame(runtime: AgentRuntime, frame: VaultSettingsClientFrame): Promise<Json | undefined> {
	const vault = runtime.vaultRuntime;
	const audit = (note: string) => runtime.guard.audit({ kind: "approval", at: Date.now(), callId: "", conversationId: "", decision: "allow_once", note: `owner: ${note}` });
	try {
		switch (frame.type) {
			case "vault_login": {
				const id = typeof frame.clientId === "string" ? frame.clientId.trim() : "";
				const secret = typeof frame.clientSecret === "string" ? frame.clientSecret.trim() : "";
				if (id === "" || secret === "") throw new VaultApiError("client_id and client_secret are both required");
				if (id.length > MAX_KEY || secret.length > MAX_KEY || /[\0\r\n]/.test(id + secret)) throw new VaultApiError("the API key does not look like a Bitwarden API key");
				await vault.login(id, secret);
				audit("logged the Bitwarden CLI in with an API key");
				return undefined;
			}
			case "vault_login_password": {
				const email = typeof frame.email === "string" ? frame.email.trim() : "";
				const password = typeof frame.password === "string" ? frame.password : "";
				if (email === "" || password === "") throw new VaultApiError("email and master password are both required");
				if (!EMAIL.test(email) || /[\0-\x1f\x7f]/.test(email)) throw new VaultApiError("that does not look like an email address");
				if (password.length > 1024 || /[\0\r\n]/.test(password)) throw new VaultApiError("the master password cannot be used here (too long, or a line break)");
				if (!VAULT_TWO_FACTOR_METHODS.some((m) => m.value === frame.method)) throw new VaultApiError("the two-step method must be the authenticator app, email or YubiKey OTP");
				const step = await vault.loginPassword(email, password, frame.method);
				if (step.step === "done") audit("logged the Bitwarden CLI in with email + master password");
				return step;
			}
			case "vault_login_code": {
				const pending = vault.settingsMeta().pendingLogin;
				if (!pending) throw new VaultApiError("no log in is waiting for a code; log in again");
				const step = await vault.loginCode(checkCode(frame.code, pending.kind, pending.method));
				if (step.step === "done") audit(`logged the Bitwarden CLI in with email + master password (${pending.kind === "new_device" ? "new-device code" : `two-step: ${methodName(pending.method)}`})`);
				return step;
			}
			case "vault_login_cancel":
				vault.cancelLogin();
				return undefined;
			case "vault_folders": {
				// Names only, and only while the owner has unlocked the vault (the agent never gets this list).
				if (!vault.enabled || !vault.service.unlocked) throw new VaultApiError("unlock the vault to list its folders");
				return { folders: await vault.service.folderNames() };
			}
			case "vault_logout":
				await vault.logout();
				audit("logged the Bitwarden CLI out");
				return undefined;
		}
	} catch (error) {
		if (error instanceof VaultError || error instanceof VaultApiError) throw new VaultApiError(error.message);
		throw new VaultApiError("the vault settings action failed");
	}
	throw new VaultApiError("unknown vault settings frame");
}
