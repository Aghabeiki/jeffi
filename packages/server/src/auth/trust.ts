/** Which peer addresses may be a reverse proxy in front of Jeffi. */
import { isIP } from "node:net";
import { canonicalIp, privateNetwork } from "../net/ssrf.ts";

/** `::ffff:10.0.0.1` → `10.0.0.1`. */
export function normalizeAddress(address: string | undefined): string {
	if (address === undefined) return "";
	const canonical = canonicalIp(address);
	return canonical !== undefined && isIP(canonical) === 4 ? canonical : address;
}

/** Loopback or private-network address (where a reverse proxy in front of the server lives). */
export function isTrustedProxy(address: string | undefined): boolean {
	const network = privateNetwork(normalizeAddress(address));
	return network === "loopback" || network === "lan";
}
