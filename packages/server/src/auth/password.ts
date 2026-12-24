/**
 * Password hashing with Node's built-in scrypt. Stored as `scrypt$<N>$<r>$<p>$<salt b64>$<hash b64>`, so the cost can
 * be raised later without invalidating existing hashes. Comparison is constant-time.
 */
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

/** 2^15 × 8 × 128 B = 32 MiB of memory per hash (maxmem is raised to fit). */
const N = 32768;
const R = 8;
const P = 1;
const KEY_LEN = 32;
const MAXMEM = 64 * 1024 * 1024;

export const PASSWORD_MIN = 8;
/** Longer input is refused before hashing (bounds the work an anonymous request can cause). */
export const PASSWORD_MAX = 1024;

function derive(password: string, salt: Buffer, n: number, r: number, p: number, length: number): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		scrypt(password.normalize("NFC"), salt, length, { N: n, r, p, maxmem: MAXMEM }, (error, key) => (error ? reject(error) : resolve(key)));
	});
}

export async function hashPassword(password: string): Promise<string> {
	const salt = randomBytes(16);
	const key = await derive(password, salt, N, R, P, KEY_LEN);
	return `scrypt$${N}$${R}$${P}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
	const parts = stored.split("$");
	if (parts.length !== 6 || parts[0] !== "scrypt") return false;
	const [n, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
	if (![n, r, p].every((x) => Number.isInteger(x) && x > 0) || n > 1 << 20) return false;
	const salt = Buffer.from(parts[4]!, "base64");
	const expected = Buffer.from(parts[5]!, "base64");
	if (expected.length < 16) return false;
	const key = await derive(password, salt, n, r, p, expected.length);
	return timingSafeEqual(key, expected);
}

/** A well-formed hash of a random password: unknown usernames are checked against it, so they take as long. */
let dummy: Promise<string> | undefined;
export function dummyHash(): Promise<string> {
	dummy ??= hashPassword(randomBytes(16).toString("hex"));
	return dummy;
}

/** Problems with a new password (empty when fine). */
export function passwordProblem(password: unknown): string | undefined {
	if (typeof password !== "string") return "the password is missing";
	if (password.length < PASSWORD_MIN) return `the password must be at least ${PASSWORD_MIN} characters`;
	if (password.length > PASSWORD_MAX) return `the password must be at most ${PASSWORD_MAX} characters`;
	return undefined;
}
