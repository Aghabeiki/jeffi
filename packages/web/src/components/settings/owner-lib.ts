/** Pure helpers of Settings → General, Browser and Notifications (Web search: search-lib.ts): drafts, validation (the server checks again) and labels. */
import type { BrowserCaps, BrowserMeta, BrowserMode, BrowserValues, GeneralValues, NotifyValues } from "@jeffi/shared/protocol";

/** Parse a whole number typed in a field: undefined when it is empty or not a whole number. */
export function wholeNumber(text: string): number | undefined {
	const t = text.trim();
	return /^\d{1,9}$/.test(t) ? Number(t) : undefined;
}

export function rangeProblem(label: string, text: string, min: number, max: number): string | undefined {
	const n = wholeNumber(text);
	return n === undefined || n < min || n > max ? `${label}: a whole number from ${min} to ${max}` : undefined;
}

// ------------------------------------------------------------------ General

export interface GeneralDraft {
	name: string;
	maxTurns: string;
	approvalTimeoutMinutes: string;
	subagentsMaxConcurrent: string;
	compactIdle: boolean;
	compactIdlePercent: string;
	compactIdleMinutes: string;
}

export function generalDraft(v: GeneralValues): GeneralDraft {
	return { name: v.name, maxTurns: String(v.maxTurns), approvalTimeoutMinutes: String(v.approvalTimeoutMinutes), subagentsMaxConcurrent: String(v.subagentsMaxConcurrent), compactIdle: v.compactIdle, compactIdlePercent: String(v.compactIdlePercent), compactIdleMinutes: String(v.compactIdleMinutes) };
}

/** The fields a person types into. */
export type GeneralTextField = Exclude<keyof GeneralDraft, "compactIdle">;

export function generalProblems(d: GeneralDraft): Partial<Record<keyof GeneralDraft, string>> {
	const out: Partial<Record<keyof GeneralDraft, string>> = {};
	const name = d.name.trim();
	// eslint-disable-next-line no-control-regex
	if (name.length < 1 || name.length > 60 || /[\u0000-\u001f\u007f]/.test(name)) out.name = "1 to 60 characters";
	const checks: [GeneralTextField, string, number, number][] = [
		["maxTurns", "Steps per reply", 1, 10_000],
		["approvalTimeoutMinutes", "Approval timeout", 1, 7 * 24 * 60],
		["subagentsMaxConcurrent", "Sub-agents at once", 1, 32],
		["compactIdlePercent", "At least % full", 10, 90],
		["compactIdleMinutes", "Minutes idle", 5, 7 * 24 * 60],
	];
	for (const [key, label, min, max] of checks) {
		const p = rangeProblem(label, d[key], min, max);
		if (p) out[key] = p;
	}
	return out;
}

export function generalValues(d: GeneralDraft): GeneralValues {
	return { name: d.name.trim(), maxTurns: Number(d.maxTurns), approvalTimeoutMinutes: Number(d.approvalTimeoutMinutes), subagentsMaxConcurrent: Number(d.subagentsMaxConcurrent), compactIdle: d.compactIdle, compactIdlePercent: Number(d.compactIdlePercent), compactIdleMinutes: Number(d.compactIdleMinutes) };
}

export function generalDirty(saved: GeneralValues, d: GeneralDraft): boolean {
	return JSON.stringify(generalDraft(saved)) !== JSON.stringify({ ...d, name: d.name.trim() });
}

// ------------------------------------------------------------------ URLs

/** An http(s) URL, or a reason it is not one. */
export function urlProblem(label: string, text: string): string | undefined {
	const t = text.trim();
	if (t === "") return undefined;
	try {
		const u = new URL(t);
		return u.protocol === "http:" || u.protocol === "https:" ? undefined : `${label}: must start with http:// or https://`;
	} catch {
		return `${label}: not a URL`;
	}
}

// ------------------------------------------------------------------ Browser

export interface BrowserDraft {
	enabled: boolean;
	maxSessions: string;
	idleMinutes: string;
	maxLifetimeMinutes: string;
	allowUnattended: boolean;
	width: string;
	height: string;
	downloadMaxMB: string;
	mode: BrowserMode;
	remoteHost: string;
	remotePort: string;
	remoteUser: string;
	remoteHostKey: string;
}

export function browserDraft(v: BrowserValues): BrowserDraft {
	return {
		enabled: v.enabled,
		maxSessions: String(v.maxSessions),
		idleMinutes: String(v.idleMinutes),
		maxLifetimeMinutes: String(v.maxLifetimeMinutes),
		allowUnattended: v.allowUnattended,
		width: String(v.viewport.width),
		height: String(v.viewport.height),
		downloadMaxMB: String(v.downloadMaxMB),
		mode: v.mode,
		remoteHost: v.remote.host,
		remotePort: String(v.remote.port),
		remoteUser: v.remote.user,
		remoteHostKey: v.remote.hostKey,
	};
}

export function browserProblems(d: BrowserDraft, caps: BrowserCaps): Partial<Record<keyof BrowserDraft, string>> {
	const out: Partial<Record<keyof BrowserDraft, string>> = {};
	const checks: [keyof BrowserDraft, string, number, number][] = [
		["maxSessions", "Browsers at once", 1, caps.maxSessions],
		["idleMinutes", "Idle minutes", 1, caps.maxLifetimeMinutes],
		["maxLifetimeMinutes", "Longest life", 1, caps.maxLifetimeMinutes],
		["width", "Width", 320, 2560],
		["height", "Height", 240, 1600],
		["downloadMaxMB", "Download limit", 1, 1024],
	];
	for (const [key, label, min, max] of checks) {
		const p = rangeProblem(label, String(d[key]), min, max);
		if (p) out[key] = p;
	}
	if (d.mode === "remote") Object.assign(out, remoteProblems(d));
	return out;
}

const REMOTE_HOST = /^[A-Za-z0-9._:[\]-]+$/;
const REMOTE_USER = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/;
const HOST_PUBLIC_KEY = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]+(\s.*)?$/;

/** The remote gatekeeper's fields (only checked in remote mode); host and key are required once the browser is on. */
function remoteProblems(d: BrowserDraft): Partial<Record<keyof BrowserDraft, string>> {
	const out: Partial<Record<keyof BrowserDraft, string>> = {};
	const port = rangeProblem("SSH port", d.remotePort, 1, 65535);
	if (port) out.remotePort = port;
	if (!REMOTE_USER.test(d.remoteUser.trim())) out.remoteUser = "SSH user: a user name like gatekeeper";
	const host = d.remoteHost.trim();
	if (host === "" ? d.enabled : !REMOTE_HOST.test(host) || host.startsWith("-")) out.remoteHost = host === "" ? "Host: required for a remote gatekeeper" : "Host: a host name or IP address";
	const key = d.remoteHostKey.trim();
	if (key === "" ? d.enabled : !HOST_PUBLIC_KEY.test(key)) out.remoteHostKey = key === "" ? "Host public key: required for a remote gatekeeper" : "Host public key: one line like ssh-ed25519 AAAA…";
	return out;
}

export function browserValues(d: BrowserDraft): BrowserValues {
	return {
		enabled: d.enabled,
		maxSessions: Number(d.maxSessions),
		idleMinutes: Number(d.idleMinutes),
		maxLifetimeMinutes: Number(d.maxLifetimeMinutes),
		allowUnattended: d.allowUnattended,
		viewport: { width: Number(d.width), height: Number(d.height) },
		downloadMaxMB: Number(d.downloadMaxMB),
		mode: d.mode,
		// The key without the comment the gatekeeper prints after it.
		remote: { host: d.remoteHost.trim(), port: Number(d.remotePort), user: d.remoteUser.trim(), hostKey: d.remoteHostKey.trim().split(/\s+/).slice(0, 2).join(" ") },
	};
}

export function browserDirty(saved: BrowserValues, d: BrowserDraft): boolean {
	const { remote } = browserValues(d);
	const normalized = { ...d, remoteHost: remote.host, remoteUser: remote.user, remoteHostKey: remote.hostKey };
	return JSON.stringify(browserDraft(saved)) !== JSON.stringify(normalized);
}

/** Where the limits come from, in a sentence. */
export function capsNote(view: Pick<BrowserMeta, "caps" | "backend">): string {
	const where = view.backend === "remote" ? "Browsers run on the remote gatekeeper over SSH." : view.backend === "gatekeeper" ? "The browser gatekeeper is running." : "No gatekeeper is running (development): Jeffi starts the browser through Docker itself.";
	return `${where} At most ${view.caps.maxSessions} browsers at once and ${view.caps.maxLifetimeMinutes} minutes each: the gatekeeper's built-in limits (it does not report its own, so these are Jeffi's defaults for them).`;
}

// ------------------------------------------------------------------ Notifications

export interface NotifyDraft {
	outboundUrl: string;
	outboundFormat: "json" | "ntfy";
	token: string;
	clearToken: boolean;
	heartbeatUrl: string;
	heartbeatIntervalSeconds: string;
}

export function notifyDraft(v: NotifyValues): NotifyDraft {
	return { outboundUrl: v.outboundUrl ?? "", outboundFormat: v.outboundFormat, token: "", clearToken: false, heartbeatUrl: v.heartbeatUrl ?? "", heartbeatIntervalSeconds: String(v.heartbeatIntervalSeconds) };
}

export function notifyProblems(d: NotifyDraft): Partial<Record<keyof NotifyDraft, string>> {
	const out: Partial<Record<keyof NotifyDraft, string>> = {};
	const o = urlProblem("Notification URL", d.outboundUrl);
	if (o) out.outboundUrl = o;
	const h = urlProblem("Heartbeat URL", d.heartbeatUrl);
	if (h) out.heartbeatUrl = h;
	const i = rangeProblem("Interval", d.heartbeatIntervalSeconds, 5, 86_400);
	if (i) out.heartbeatIntervalSeconds = i;
	if (d.token.trim() !== "" && !/^\S{8,4096}$/.test(d.token.trim())) out.token = "Token: 8 characters or more, no spaces";
	if (d.token.trim() !== "" && d.outboundUrl.trim() === "") out.outboundUrl = "Set the URL the token goes with";
	return out;
}

export function notifyValues(d: NotifyDraft): NotifyValues {
	const outboundUrl = d.outboundUrl.trim();
	const heartbeatUrl = d.heartbeatUrl.trim();
	return { outboundFormat: d.outboundFormat, heartbeatIntervalSeconds: Number(d.heartbeatIntervalSeconds), ...(outboundUrl === "" ? {} : { outboundUrl }), ...(heartbeatUrl === "" ? {} : { heartbeatUrl }) };
}

export function notifyDirty(saved: NotifyValues, d: NotifyDraft): boolean {
	return JSON.stringify(notifyDraft(saved)) !== JSON.stringify({ ...d, token: "", clearToken: false, outboundUrl: d.outboundUrl.trim(), heartbeatUrl: d.heartbeatUrl.trim() }) || d.token !== "" || d.clearToken;
}
