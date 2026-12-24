import { createHash } from "node:crypto";
import type { HostKeyInfo } from "@jeffi/shared/protocol";

/** `ssh-keygen -lf` lines → key info, ED25519 first. */
export function parseFingerprints(lines: readonly string[]): (HostKeyInfo & { line: string })[] {
	const rank = (t: string) => (t === "ED25519" ? 0 : t === "ECDSA" ? 1 : 2);
	return lines
		.map((line) => {
			const m = /^(\d+)\s+(\S+)\s+.*\(([^)]+)\)\s*$/.exec(line.trim());
			return m ? { fingerprint: m[2]!, keyType: m[3]!, bits: Number(m[1]), line } : { fingerprint: line.trim(), keyType: "unknown", line };
		})
		.sort((a, b) => rank(a.keyType) - rank(b.keyType));
}

/** `SHA256:<base64>` of a known_hosts line's key (what `ssh-keygen -lf` prints). */
export function fingerprintOf(line: string): string | undefined {
	const key = line.trim().split(/\s+/)[2];
	if (key === undefined || !/^[A-Za-z0-9+/=]+$/.test(key)) return undefined;
	return `SHA256:${createHash("sha256").update(Buffer.from(key, "base64")).digest("base64").replace(/=+$/, "")}`;
}
