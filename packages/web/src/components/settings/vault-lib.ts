/** Pure helpers for Settings → Vault (VaultScreen.tsx); tested in vault.test.ts. */
import type { SettingsView, VaultPendingLogin, VaultServerChoice, VaultServerKind, VaultSettingsMeta, VaultSettingsPatch, VaultSettingsValues, VaultSettingsView } from "@jeffi/shared/protocol";

export const SERVER_LABELS: Record<VaultServerKind, string> = {
	us: "bitwarden.com (US)",
	eu: "bitwarden.eu (EU)",
	custom: "Self-hosted (Vaultwarden)",
};

/** Where to find the personal API key, shown next to the login form. */
export const API_KEY_HELP = "Bitwarden web vault → Account settings → Security → Keys → View API key";

/** The screen's flat view of the `vault` settings view: the stored values with the live facts (`server` is the one in effect). */
export function vaultViewOf(view: SettingsView | undefined): VaultSettingsView | undefined {
	if (view === undefined) return undefined;
	const { server: _server, ...values } = view.values as unknown as VaultSettingsValues;
	return { ...values, ...(view.meta as unknown as VaultSettingsMeta) };
}

export interface PolicyDraft {
	folders: string[];
	idle: string;
	ttl: string;
}

export function policyDraft(view: VaultSettingsView): PolicyDraft {
	return { folders: [...view.folders], idle: String(view.idleMinutes), ttl: String(view.sshTtlMinutes) };
}

const whole = (raw: string, max: number): number | undefined => {
	const t = raw.trim();
	if (!/^\d+$/.test(t)) return undefined;
	const n = Number(t);
	return n >= 1 && n <= max ? n : undefined;
};

/** The policy patch for a draft, or the first problem. Blank folder rows are dropped, duplicates merged. */
export function policyPatch(draft: PolicyDraft): { ok: true; patch: VaultSettingsPatch } | { ok: false; error: string } {
	const idleMinutes = whole(draft.idle, 7 * 24 * 60);
	if (idleMinutes === undefined) return { ok: false, error: "Auto-lock must be a whole number of minutes from 1 to 10080." };
	const sshTtlMinutes = whole(draft.ttl, 24 * 60);
	if (sshTtlMinutes === undefined) return { ok: false, error: "SSH key lifetime must be a whole number of minutes from 1 to 1440." };
	const folders: string[] = [];
	for (const f of draft.folders) {
		const name = f.trim();
		if (name !== "" && !folders.includes(name)) folders.push(name);
	}
	return { ok: true, patch: { folders, idleMinutes, sshTtlMinutes } };
}

export function policyDirty(view: VaultSettingsView, draft: PolicyDraft): boolean {
	const r = policyPatch(draft);
	if (!r.ok) return true;
	return JSON.stringify(r.patch.folders) !== JSON.stringify(view.folders) || r.patch.idleMinutes !== view.idleMinutes || r.patch.sshTtlMinutes !== view.sshTtlMinutes;
}

/** Folder rows that are effectively empty: the agent would see nothing. */
export function noFolders(draft: PolicyDraft): boolean {
	return draft.folders.every((f) => f.trim() === "");
}

/** A server choice to save, or the problem with the self-hosted URL. */
export function serverChoice(kind: VaultServerKind, url: string): { ok: true; server: VaultServerChoice } | { ok: false; error: string } {
	if (kind !== "custom") return { ok: true, server: { kind } };
	const raw = url.trim();
	if (raw === "") return { ok: false, error: "Enter your server's URL, e.g. https://vault.example.com" };
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return { ok: false, error: "That is not a valid URL." };
	}
	if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname))) return { ok: false, error: "The URL must start with https://" };
	return { ok: true, server: { kind: "custom", url: raw } };
}

export function sameServer(a: VaultServerChoice, b: VaultServerChoice): boolean {
	return a.kind === b.kind && (a.kind !== "custom" || (a.url ?? "").replace(/\/+$/, "") === (b.url ?? "").replace(/\/+$/, ""));
}

/** One line for the account row. */
export function accountLine(view: VaultSettingsView): string {
	if (!view.bw.installed) return "Bitwarden CLI not found";
	switch (view.account.status) {
		case "unauthenticated":
			return "Not logged in";
		case "locked":
		case "unlocked":
			return `Logged in as ${view.account.email ?? "(unknown account)"}`;
		default:
			return "Unknown (bw did not answer)";
	}
}

export const loggedIn = (view: VaultSettingsView): boolean => view.account.status === "locked" || view.account.status === "unlocked";

/** Validate the API-key form (values are never kept beyond the form). */
export function apiKeyProblem(clientId: string, clientSecret: string): string | undefined {
	if (clientId.trim() === "" || clientSecret.trim() === "") return "Enter both client_id and client_secret.";
	if (!clientId.trim().startsWith("user.")) return "client_id of a personal API key starts with “user.”";
	return undefined;
}

/** Validate the email + master password form (values are never kept beyond the form). */
export function passwordLoginProblem(email: string, password: string): string | undefined {
	const e = email.trim();
	if (e === "" || password === "") return "Enter your email and master password.";
	if (!/^[^\s@-][^\s@]*@[^\s@]+$/.test(e)) return "That does not look like an email address.";
	return undefined;
}

/** The code as sent (spaces dropped), or the problem with it. */
export function loginCode(raw: string, pending: VaultPendingLogin): { ok: true; code: string } | { ok: false; error: string } {
	const code = raw.replace(/\s+/g, "");
	if (code === "") return { ok: false, error: "Enter the code." };
	if (pending.kind === "two_factor" && pending.method === 3) {
		return /^[cbdefghijklnrtuv]{32,64}$/i.test(code) ? { ok: true, code } : { ok: false, error: "That does not look like a YubiKey OTP: put the cursor in the field and touch the key." };
	}
	return /^[0-9A-Za-z]{4,12}$/.test(code) ? { ok: true, code } : { ok: false, error: "That does not look like a Bitwarden code." };
}

/** What to tell the owner while bw waits for a code. */
export function codeHint(pending: VaultPendingLogin): string {
	if (pending.kind === "new_device") return `Bitwarden emailed a new-device verification code to ${pending.email}. Enter it to finish logging in.`;
	switch (pending.method) {
		case 1:
			return `Bitwarden emailed a code to ${pending.email}. Enter it here.`;
		case 3:
			return "Put the cursor in the field and touch your YubiKey.";
		default:
			return "Enter the 6-digit code from your authenticator app.";
	}
}

/** Placeholder / keyboard for the code field. */
export function codeInput(pending: VaultPendingLogin): { placeholder: string; inputMode: "numeric" | "text" } {
	return pending.kind === "two_factor" && pending.method === 3 ? { placeholder: "YubiKey OTP", inputMode: "text" } : { placeholder: "123456", inputMode: "numeric" };
}

/** Configured folders (trimmed, non-empty) that do not exist among the vault's real folder names. */
export function missingFolders(configured: readonly string[], real: readonly string[]): string[] {
	const have = new Set(real);
	return configured.map((f) => f.trim()).filter((f, i, all) => f !== "" && all.indexOf(f) === i && !have.has(f));
}

/** Real folder names the draft does not list yet (the picker's choices). */
export function pickableFolders(draft: PolicyDraft, real: readonly string[]): string[] {
	const listed = new Set(draft.folders.map((f) => f.trim()));
	return real.filter((f) => !listed.has(f));
}
