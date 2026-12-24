/**
 * Base-URL rules for custom endpoints. The URL is used as given (no `/v1` is appended). Embedded credentials, query
 * strings and fragments are refused. https is required, except for loopback and private-network addresses (local model
 * servers such as llama.cpp or Ollama on the LAN), and those only when the owner has confirmed plain http explicitly.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { privateNetwork } from "../net/ssrf.ts";

/** Canonical form: parsed, no trailing slash; "" when the URL is not acceptable at all. */
export function normalizeBaseUrl(raw: string): string {
	const value = raw.trim();
	if (!value) return "";
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return "";
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return "";
	if (url.username || url.password || url.search || url.hash || value.includes("?") || value.includes("#")) return "";
	return url.toString().replace(/\/+$/, "");
}

/** Loopback, RFC 1918, link-local, CGNAT, IPv6 ULA/link-local. */
export const isPrivateAddress = (address: string): boolean => privateNetwork(address) !== undefined;

export type UrlCheck =
	| { ok: true; baseUrl: string; insecure: boolean }
	| { ok: false; error: string; needsConfirmation?: boolean };

export type Resolver = (host: string) => Promise<string[]>;

const dnsResolver: Resolver = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

/**
 * Validate a base URL. `allowInsecure` is the owner's explicit confirmation for plain http to a private address.
 * A host name (not an IP literal) counts as private only when every address it resolves to is private.
 */
export async function checkBaseUrl(raw: string, allowInsecure: boolean, resolve: Resolver = dnsResolver): Promise<UrlCheck> {
	const value = raw.trim();
	if (!value) return { ok: false, error: "Enter the endpoint's base URL, e.g. https://llm.example.com/v1" };
	const baseUrl = normalizeBaseUrl(value);
	if (!baseUrl) {
		if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(value)) return { ok: false, error: "Remove the credentials from the URL; put the key in the API key field" };
		if (value.includes("?") || value.includes("#")) return { ok: false, error: "The base URL cannot have a query string or fragment" };
		return { ok: false, error: "The base URL must be a complete http:// or https:// URL" };
	}
	const url = new URL(baseUrl);
	if (url.protocol === "https:") return { ok: true, baseUrl, insecure: false };
	const host = url.hostname.replace(/^\[|\]$/g, "");
	let addresses: string[];
	if (host === "localhost" || host.endsWith(".localhost")) addresses = ["127.0.0.1"];
	else if (isIP(host)) addresses = [host];
	else {
		try {
			addresses = await resolve(host);
		} catch {
			return { ok: false, error: `Cannot resolve ${host}; plain http is only allowed to loopback or private addresses` };
		}
	}
	if (addresses.length === 0 || !addresses.every(isPrivateAddress)) {
		return { ok: false, error: "Plain http is only allowed to loopback or private-network addresses; use https" };
	}
	if (!allowInsecure) {
		return { ok: false, needsConfirmation: true, error: `${host} is a private address over plain http. Confirm that the key and prompts may travel unencrypted on your network.` };
	}
	return { ok: true, baseUrl, insecure: true };
}
