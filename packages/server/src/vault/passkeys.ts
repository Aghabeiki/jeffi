/**
 * Passkeys in Bitwarden (`login.fido2Credentials[]`): which credentials
 * a page may use, and the conversion to what Chrome's `WebAuthn.addCredential` wants. Pure functions, no I/O.
 *
 * Only `toCdpCredential` touches the private key, and its result must stay inside one browser operation (the service
 * leases it in the mask and releases it when the sign-in ends, vault/service.ts).
 */
import type { BwFido2Credential as Fido2, BwItem } from "./items.ts";
import { registrableDomain } from "./logins.ts";

/** What `WebAuthn.addCredential` takes. Key, credential id and user handle are standard base64 (CDP rejects base64url). */
export interface CdpCredential {
	credentialId: string;
	isResidentCredential: boolean;
	rpId: string;
	privateKey: string;
	userHandle?: string;
	signCount: number;
	userName?: string;
	userDisplayName?: string;
}

/** A passkey that fits a page: names and ids only, never key material. One per stored credential. */
export interface PasskeyCandidate {
	/** Item + credential, one string: what the approval card's pick carries. */
	id: string;
	itemId: string;
	itemName: string;
	/** What the owner sees: the passkey's user name, else its display name, else the item's name. */
	label: string;
	/** The passkey's user name, when it has one. */
	username?: string;
	/** Bitwarden's credential id, as stored (`b64.<base64url>` or a legacy GUID). */
	credentialId: string;
	rpId: string;
	/** The stored sign counter (0 when the item keeps none). */
	counter: number;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Raw credential id bytes of a Bitwarden credentialId (`b64.<base64url>` or a legacy GUID). */
function credentialIdBytes(value: unknown): Buffer | undefined {
	if (typeof value !== "string") return undefined;
	if (value.startsWith("b64.")) {
		const body = value.slice(4);
		return /^[A-Za-z0-9_-]+$/.test(body) ? Buffer.from(body, "base64url") : undefined;
	}
	return GUID.test(value) ? Buffer.from(value.replace(/-/g, ""), "hex") : undefined;
}

/** Only ES256 / P-256 passkeys: the one kind Chrome's virtual authenticator can sign with. */
function supported(f: Fido2 | undefined): f is Fido2 & { rpId: string; keyValue: string } {
	return f?.keyType === "public-key" && f.keyAlgorithm === "ECDSA" && f.keyCurve === "P-256" && typeof f.keyValue === "string" && f.keyValue !== "" && typeof f.rpId === "string";
}

function storedCounter(f: Fido2): number {
	const n = Number.parseInt(String(f?.counter ?? "0"), 10);
	return Number.isFinite(n) && n > 0 ? n : 0;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The rpId a page may ask for: the requested one when it is the page's host or a parent domain of it
 * (never an IP address), else the host. The page must be https, or http on a loopback host (WebAuthn needs a secure context).
 */
export function rpIdFor(origin: string, requested: unknown): { ok: true; rpId: string; host: string } | { ok: false; why: string } {
	let url: URL;
	try {
		url = new URL(origin);
	} catch {
		return { ok: false, why: "the page has no usable origin" };
	}
	const host = url.hostname.toLowerCase();
	if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(host))) return { ok: false, why: "passkeys only work on https pages" };
	const rpId = typeof requested === "string" && requested ? requested : host;
	if (rpId !== rpId.toLowerCase() || rpId.length > 253) return { ok: false, why: "the page asked for an invalid passkey domain" };
	if (rpId !== host && !host.endsWith(`.${rpId}`)) return { ok: false, why: `the page asked for a passkey domain that is not its own (${host})` };
	if (rpId !== host && /^[\d.]+$|:/.test(rpId)) return { ok: false, why: "the page asked for an invalid passkey domain" };
	// A parent domain must be a registrable one: github.io, ui.nabu.casa or co.uk are shared by unrelated tenants.
	if (rpId !== host && registrableDomain(rpId) === undefined) return { ok: false, why: `the page asked for a passkey domain it shares with unrelated sites (${rpId})` };
	return { ok: true, rpId, host };
}

/** The passkeys in `item` whose rpId is exactly `rpId`, one per credential; with `allow`, only the credentials the page named. */
export function candidatesIn(item: BwItem, rpId: string, allow?: Buffer[]): PasskeyCandidate[] {
	const creds: Fido2[] = Number(item?.type) === 1 && Array.isArray(item?.login?.fido2Credentials) ? item.login.fido2Credentials : [];
	if (typeof item?.id !== "string" || typeof item?.name !== "string") return [];
	const out: PasskeyCandidate[] = [];
	for (const f of creds) {
		const raw = credentialIdBytes(f?.credentialId);
		if (!supported(f) || f.rpId !== rpId || raw === undefined || f.credentialId === undefined) continue;
		if (allow !== undefined && allow.length > 0 && !allow.some((a) => a.equals(raw))) continue;
		const label = [f.userName, f.userDisplayName].find((v): v is string => typeof v === "string" && v !== "") ?? item.name;
		const username = typeof f.userName === "string" && f.userName !== "" ? f.userName : undefined;
		out.push({ id: `${item.id}|${f.credentialId}`, itemId: item.id, itemName: item.name, label, ...(username === undefined ? {} : { username }), credentialId: f.credentialId, rpId: f.rpId, counter: storedCounter(f) });
	}
	return out;
}

/** Candidates that share a label get the user name, the item and, if still alike, a number, so the owner can tell them apart. */
export function labelDuplicates(candidates: PasskeyCandidate[]): PasskeyCandidate[] {
	const count = (list: PasskeyCandidate[]) => {
		const m = new Map<string, number>();
		for (const c of list) m.set(c.label, (m.get(c.label) ?? 0) + 1);
		return m;
	};
	const first = count(candidates);
	const named = candidates.map((c) => {
		if ((first.get(c.label) ?? 0) < 2) return c;
		const parts = [c.label];
		if (c.username !== undefined && c.username !== c.label) parts.push(c.username);
		if (c.itemName !== c.label) parts.push(c.itemName);
		return { ...c, label: parts.join(" — ") };
	});
	const second = count(named);
	const seen = new Map<string, number>();
	return named.map((c) => {
		if ((second.get(c.label) ?? 0) < 2) return c;
		const n = (seen.get(c.label) ?? 0) + 1;
		seen.set(c.label, n);
		return { ...c, label: `${c.label} (${n})` };
	});
}

/** The stored credential `candidate` names, or undefined when it is gone from the item. */
export function credentialOf(item: BwItem, candidate: PasskeyCandidate): Fido2 | undefined {
	const creds: Fido2[] = Array.isArray(item?.login?.fido2Credentials) ? item.login.fido2Credentials : [];
	return creds.find((f) => f?.credentialId === candidate.credentialId && f.rpId === candidate.rpId);
}

/**
 * The credential in Chrome's form. A stored counter of 0 loads as -1 ("no counter": the assertion reports 0, so a strict
 * relying party never sees a repeat); otherwise the stored value, which the vault service raises after a use.
 */
export function toCdpCredential(f: Fido2 | undefined): CdpCredential {
	const raw = credentialIdBytes(f?.credentialId);
	if (!supported(f) || raw === undefined) throw new Error("unsupported passkey");
	const counter = storedCounter(f);
	return {
		credentialId: raw.toString("base64"),
		isResidentCredential: f.discoverable === "true" || f.discoverable === true,
		rpId: f.rpId,
		privateKey: Buffer.from(f.keyValue, "base64url").toString("base64"),
		...(typeof f.userHandle === "string" && f.userHandle ? { userHandle: Buffer.from(f.userHandle, "base64url").toString("base64") } : {}),
		signCount: counter > 0 ? counter : -1,
		...(typeof f.userName === "string" ? { userName: f.userName } : {}),
		...(typeof f.userDisplayName === "string" ? { userDisplayName: f.userDisplayName } : {}),
	};
}
