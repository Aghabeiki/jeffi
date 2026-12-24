/**
 * Bitwarden item helpers: field NAMES an item offers, one field's value, the SSH
 * private key an item holds, and an in-memory ed25519 key generator (no temporary key files).
 */
import { createHash, generateKeyPair, randomBytes } from "node:crypto";
import { promisify } from "node:util";

/** Bitwarden item types. */
export const ITEM_TYPE = { login: 1, secureNote: 2, card: 3, identity: 4, sshKey: 5 } as const;

/** A passkey as `bw serve` returns it (every value is a string; `discoverable` may also be a boolean). */
export interface BwFido2Credential {
	credentialId?: string;
	keyType?: string;
	keyAlgorithm?: string;
	keyCurve?: string;
	keyValue?: string;
	rpId?: string;
	userHandle?: string | null;
	userName?: string | null;
	userDisplayName?: string | null;
	counter?: string | null;
	discoverable?: string | boolean | null;
}

export interface BwLoginUri {
	uri?: string | null;
	match?: number | null;
}

export interface BwField {
	name?: string | null;
	value?: string | null;
	type?: number;
}

/** A Bitwarden vault item as the code reads it. Everything is optional: the JSON comes from outside and is checked where it is used. */
export interface BwItem {
	id?: string;
	name?: string;
	type?: number;
	folderId?: string | null;
	deletedDate?: string | null;
	notes?: string | null;
	fields?: BwField[] | null;
	login?: {
		username?: string | null;
		password?: string | null;
		totp?: string | null;
		uris?: BwLoginUri[] | null;
		fido2Credentials?: BwFido2Credential[] | null;
	} | null;
	sshKey?: { privateKey?: string | null; publicKey?: string | null; keyFingerprint?: string | null } | null;
}

/** The `data` of a `bw serve` list reply. */
export interface BwList<T> {
	object?: string;
	data?: T[];
}

/** Field names an item offers (never values): password, username, totp, passkey (it has one; never readable), notes, private_key, public_key, custom fields. */
export function fieldNames(item: BwItem): string[] {
	const out: string[] = [];
	if (item?.login?.password) out.push("password");
	if (item?.login?.username) out.push("username");
	if (item?.login?.totp) out.push("totp");
	if (Array.isArray(item?.login?.fido2Credentials) && item.login.fido2Credentials.length > 0) out.push("passkey");
	if (typeof item?.sshKey?.privateKey === "string" && item.sshKey.privateKey) out.push("private_key");
	if (typeof item?.sshKey?.publicKey === "string" && item.sshKey.publicKey) out.push("public_key");
	if (typeof item?.notes === "string" && item.notes) out.push("notes");
	for (const f of item?.fields ?? []) if (typeof f?.name === "string" && f.name && f.value != null && !out.includes(f.name)) out.push(f.name);
	return out;
}

/** The value of one field; undefined when the item has none. */
export function fieldValue(item: BwItem, field: string): string | undefined {
	let v: unknown;
	if (field === "password") v = item?.login?.password;
	else if (field === "username") v = item?.login?.username;
	else if (field === "notes") v = item?.notes;
	else if (field === "private_key") v = item?.sshKey?.privateKey;
	else if (field === "public_key") v = item?.sshKey?.publicKey;
	else v = (item?.fields ?? []).find((f: { name?: unknown }) => f?.name === field)?.value;
	return typeof v === "string" && v ? v : undefined;
}

export function kindOf(item: BwItem): string {
	switch (Number(item?.type)) {
		case 1:
			return "login";
		case 2:
			return "note";
		case 3:
			return "card";
		case 4:
			return "identity";
		case 5:
			return "ssh-key";
		default:
			return "item";
	}
}

const SSH_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/** The private key in an item: an SSH key item (type 5), else a note or field holding a PEM/OpenSSH key. */
export function extractPrivateKey(item: BwItem): { privateKey: string; publicKey?: string } | undefined {
	const ssh = item?.sshKey;
	if (ssh && typeof ssh.privateKey === "string" && SSH_BEGIN.test(ssh.privateKey)) {
		return { privateKey: normalizeKey(ssh.privateKey), ...(typeof ssh.publicKey === "string" && ssh.publicKey ? { publicKey: ssh.publicKey.trim() } : {}) };
	}
	const candidates: string[] = [];
	if (typeof item?.notes === "string") candidates.push(item.notes);
	for (const f of item?.fields ?? []) if (typeof f?.value === "string") candidates.push(f.value);
	for (const c of candidates) {
		const m = c.match(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/);
		if (m) {
			const pub = (item?.fields ?? []).find((f: { name?: unknown; value?: unknown }) => f?.name === "public_key" && typeof f.value === "string")?.value;
			return { privateKey: normalizeKey(m[0]), ...(pub ? { publicKey: String(pub).trim() } : {}) };
		}
	}
	return undefined;
}

function normalizeKey(k: string): string {
	return `${k.replace(/\r\n/g, "\n").trim()}\n`;
}

// ---------------------------------------------------------------- ed25519 in OpenSSH format

const u32 = (n: number) => {
	const b = Buffer.alloc(4);
	b.writeUInt32BE(n);
	return b;
};
const sshString = (v: string | Buffer) => {
	const b = Buffer.from(v);
	return Buffer.concat([u32(b.length), b]);
};
const MAGIC = Buffer.from("openssh-key-v1\0");
const KEY_TYPE = "ssh-ed25519";

const generateEd25519 = promisify(generateKeyPair);

export async function generateSshKey(comment: string): Promise<{ privateKey: string; publicKey: string; fingerprint: string }> {
	const pair = await generateEd25519("ed25519");
	const jwk = pair.privateKey.export({ format: "jwk" });
	const seed = Buffer.from(jwk.d!, "base64url");
	const pub = Buffer.from(jwk.x!, "base64url");
	const publicBlob = Buffer.concat([sshString(KEY_TYPE), sshString(pub)]);
	const check = randomBytes(4);
	const note = comment.replace(/[\0\r\n]/g, " ");
	const key = Buffer.concat([check, check, publicBlob, sshString(Buffer.concat([seed, pub])), sshString(note)]);
	const padding = Buffer.from(Array.from({ length: (8 - (key.length % 8)) % 8 }, (_, i) => i + 1));
	const pem = Buffer.concat([MAGIC, sshString("none"), sshString("none"), sshString(""), u32(1), sshString(publicBlob), sshString(Buffer.concat([key, padding]))]);
	const privateKey = `-----BEGIN OPENSSH PRIVATE KEY-----\n${pem.toString("base64").match(/.{1,70}/g)!.join("\n")}\n-----END OPENSSH PRIVATE KEY-----\n`;
	const publicKey = `${KEY_TYPE} ${publicBlob.toString("base64")} ${note}`.trimEnd();
	return { privateKey, publicKey, fingerprint: fingerprintOf(publicBlob) };
}

function fingerprintOf(blob: Buffer): string {
	return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

/** The public key line of an unencrypted OpenSSH private key, when the item stores no public key. */
export function publicKeyFromPrivate(privateKey: string): string | undefined {
	const pem = privateKey.match(/^-----BEGIN OPENSSH PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+)-----END OPENSSH PRIVATE KEY-----/);
	if (!pem) return undefined;
	const key = Buffer.from(pem[1]!.replace(/\s+/g, ""), "base64");
	if (!key.subarray(0, MAGIC.length).equals(MAGIC)) return undefined;
	let pos = MAGIC.length;
	const next = () => {
		const len = key.readUInt32BE(pos);
		pos += 4;
		if (pos + len > key.length) throw new Error("truncated");
		const part = key.subarray(pos, pos + len);
		pos += len;
		return part;
	};
	try {
		next();
		next();
		next();
		if (key.readUInt32BE(pos) !== 1) return undefined;
		pos += 4;
		const blob = next();
		const type = blob.subarray(4, 4 + blob.readUInt32BE(0)).toString();
		return `${type} ${blob.toString("base64")}`;
	} catch {
		return undefined;
	}
}

export function publicKeyFingerprint(publicKey: string): string {
	const b64 = publicKey.trim().split(/\s+/)[1];
	return b64 ? fingerprintOf(Buffer.from(b64, "base64")) : "unknown";
}

/** A random password: 24 characters from a URL- and shell-safe alphabet. */
export function generatePassword(length = 24): string {
	const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789_-";
	const bytes = randomBytes(length * 2);
	let out = "";
	for (const b of bytes) {
		if (b >= 256 - (256 % alphabet.length)) continue;
		out += alphabet[b % alphabet.length];
		if (out.length === length) break;
	}
	return out.length === length ? out : generatePassword(length);
}
