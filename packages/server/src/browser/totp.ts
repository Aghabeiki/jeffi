/**
 * RFC 6238 time-based one-time codes from a Bitwarden `login.totp` value: a base32 secret or an `otpauth://totp/...`
 * URI (secret, digits, period, algorithm). Computed in the server, typed into the page, never returned.
 */
import { createHmac } from "node:crypto";

export interface TotpSpec {
	secret: Buffer;
	digits: number;
	period: number;
	algorithm: "sha1" | "sha256" | "sha512";
}

function base32(text: string): Buffer {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
	const clean = text.toUpperCase().replace(/[\s=-]/g, "");
	let bits = 0;
	let value = 0;
	const out: number[] = [];
	for (const char of clean) {
		const index = alphabet.indexOf(char);
		if (index < 0) throw new Error("the TOTP secret is not base32");
		value = (value << 5) | index;
		bits += 5;
		if (bits >= 8) {
			out.push((value >>> (bits - 8)) & 0xff);
			bits -= 8;
		}
	}
	if (out.length === 0) throw new Error("the TOTP secret is empty");
	return Buffer.from(out);
}

export function parseTotp(value: string): TotpSpec {
	const trimmed = value.trim();
	if (/^otpauth:\/\//i.test(trimmed)) {
		const url = new URL(trimmed);
		if (url.hostname.toLowerCase() !== "totp") throw new Error("only time-based (totp) one-time codes are supported");
		const secret = url.searchParams.get("secret");
		if (secret === null) throw new Error("the otpauth URI has no secret");
		const digits = Number(url.searchParams.get("digits") ?? 6);
		const period = Number(url.searchParams.get("period") ?? 30);
		const algorithm = (url.searchParams.get("algorithm") ?? "SHA1").toLowerCase();
		if (algorithm !== "sha1" && algorithm !== "sha256" && algorithm !== "sha512") throw new Error("unsupported TOTP algorithm");
		if (!Number.isInteger(digits) || digits < 6 || digits > 10 || !Number.isInteger(period) || period < 1 || period > 300) throw new Error("unsupported TOTP digits/period");
		return { secret: base32(secret), digits, period, algorithm };
	}
	if (/^steam:\/\//i.test(trimmed)) throw new Error("Steam guard codes are not supported");
	return { secret: base32(trimmed), digits: 6, period: 30, algorithm: "sha1" };
}

export function totpCode(spec: TotpSpec, nowMs: number): string {
	const counter = Math.floor(nowMs / 1000 / spec.period);
	const message = Buffer.alloc(8);
	message.writeBigUInt64BE(BigInt(counter));
	const digest = createHmac(spec.algorithm, spec.secret).update(message).digest();
	const offset = digest[digest.length - 1]! & 0x0f;
	const binary = ((digest[offset]! & 0x7f) << 24) | (digest[offset + 1]! << 16) | (digest[offset + 2]! << 8) | digest[offset + 3]!;
	return String(binary % 10 ** spec.digits).padStart(spec.digits, "0");
}
