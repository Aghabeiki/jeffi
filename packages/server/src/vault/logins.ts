/**
 * Which saved logins fit a page: Bitwarden's URI match strategies,
 * judged against the origin CDP reports for the field's frame, never a URL the model or the page supplied. Pure
 * functions, no I/O.
 *
 * Bitwarden match: null/0 base domain, 1 host, 2 starts with, 3 exact, 4 regex, 5 never. Base domain = the same host, or the
 * same registrable domain (`tldts`, with the public suffix list's private section, so hosting domains such as nabu.casa are separate tenants). A saved https
 * login is never filled into an http page.
 */

import { getDomain } from "tldts";
import { testRegex } from "../guard/safe-regex.ts";
import { type BwItem, fieldValue } from "./items.ts";

export interface LoginUri {
	uri?: unknown;
	match?: unknown;
}

function parse(value: string): URL | undefined {
	try {
		return new URL(value.includes("://") ? value : `https://${value}`);
	} catch {
		return undefined;
	}
}

/**
 * The registrable domain of a host (`login.example.co.uk` -> `example.co.uk`), by the public-suffix list with its private
 * section (tldts): `a.ui.nabu.casa`, `*.duckdns.org`, `*.s3.amazonaws.com`, `*.github.io` are separate
 * tenants. Undefined for IPs, single labels and bare public suffixes.
 */
export function registrableDomain(hostname: string): string | undefined {
	return getDomain(hostname, { allowPrivateDomains: true }) ?? undefined;
}

/** Starts-with on an authority + path boundary: the saved URI's path (and query) are a prefix of the page's, whole segments only. */
function startsWith(saved: URL, page: URL): boolean {
	if (saved.origin !== page.origin) return false;
	const path = saved.pathname.replace(/\/+$/, "");
	if (saved.search !== "") return page.pathname.replace(/\/+$/, "") === path && page.search.startsWith(saved.search);
	return path === "" || page.pathname === path || page.pathname.startsWith(`${path}/`);
}

/** A page URL longer than this is not matched against a saved regex (a saved pattern runs against URLs the page chooses). */
const MAX_URL_LENGTH = 2048;

/** `page` is the frame's full URL as CDP reports it (an origin alone also works: it is the URL of its root). */
export function matchesLoginUri(saved: LoginUri, page: string): boolean {
	if (typeof saved.uri !== "string" || saved.uri.trim() === "") return false;
	const uri = saved.uri.trim();
	const match = saved.match === null || saved.match === undefined ? 0 : Number(saved.match);
	// A regex is tested against the whole page URL as written; it needs no URL itself (anchors and metacharacters are not URLs).
	if (match === 4) {
		if (page.length > MAX_URL_LENGTH) return false;
		// Too slow (stopped by the time bound) is no match.
		return testRegex(uri, "i", page);
	}
	if (match === 5 || ![0, 1, 2, 3].includes(match)) return false;
	const a = parse(uri);
	const b = parse(page);
	if (a === undefined || b === undefined) return false;
	if (a.protocol === "https:" && b.protocol !== "https:") return false;
	switch (match) {
		case 0: {
			const host = a.hostname.toLowerCase();
			const page = b.hostname.toLowerCase();
			// Same host first (IPs, loopback and private names have no registrable domain), then the same registrable domain.
			if (host === page) return true;
			const domain = registrableDomain(host);
			// Bitwarden's DomainMatchBlacklist: google.com never matches the user-hosted Apps Script pages.
			if (domain === "google.com" && page === "script.google.com") return false;
			return domain !== undefined && domain === registrableDomain(page);
		}
		case 1:
			return a.host.toLowerCase() === b.host.toLowerCase();
		case 2:
			return startsWith(a, b);
		default:
			// Exact: the whole URL, without the fragment (it never reaches the server).
			return a.origin === b.origin && a.pathname === b.pathname && a.search === b.search;
	}
}

/** Does any of the item's saved URIs fit the page? */
export function loginFitsOrigin(uris: readonly LoginUri[], page: string): boolean {
	return uris.some((u) => matchesLoginUri(u, page));
}

/** A saved login that fits a page: names and ids only, never a password or TOTP secret. */
export interface LoginCandidate {
	id: string;
	itemName: string;
	/** What the owner sees to tell accounts apart: the user name, else the item's name. */
	label: string;
	username?: string;
	hasTotp: boolean;
}

/** The login (type 1, with a password, not trashed) of every item whose saved URIs fit `origin`; items saved for the exact host first. */
export function loginCandidatesIn(items: readonly BwItem[], page: string): LoginCandidate[] {
	const host = parse(page)?.host.toLowerCase();
	const matched = (item: BwItem): LoginUri[] => ((item.login?.uris as LoginUri[] | undefined) ?? []).filter((u) => matchesLoginUri(u, page));
	// Saved for the exact host: judged over the URIs that matched, not over the item's other URIs.
	const exact = (item: BwItem): boolean => matched(item).some((u) => typeof u.uri === "string" && parse(u.uri)?.host.toLowerCase() === host);
	const fits = items.filter((i) => Number(i?.type) === 1 && !i.deletedDate && typeof i.id === "string" && fieldValue(i, "password") !== undefined && Array.isArray(i.login?.uris) && matched(i).length > 0);
	const label = (i: BwItem): string => fieldValue(i, "username") ?? String(i.name ?? "");
	const count = new Map<string, number>();
	for (const i of fits) count.set(label(i), (count.get(label(i)) ?? 0) + 1);
	return fits
		.sort((a, b) => Number(exact(b)) - Number(exact(a)))
		.map((i) => {
			const username = fieldValue(i, "username");
			const itemName = String(i.name ?? "");
			// Two items with the same user name: the owner tells them apart by the item.
			return { id: i.id as string, itemName, label: (count.get(label(i)) ?? 0) > 1 && username !== undefined ? `${username} — ${itemName}` : label(i), hasTotp: typeof i.login?.totp === "string" && i.login.totp !== "", ...(username === undefined ? {} : { username }) };
		});
}

/** What an approval card says about a page that is not encrypted: the owner must see this before approving a fill into it. */
export function notEncryptedNotice(host: string): string {
	return `${host} is NOT ENCRYPTED (plain http): the login is sent in the clear and anyone on the network path can read it.`;
}

/**
 * Where a saved login may be typed, the one rule of the agent's `fill_login` and the owner's "Fill from vault": https
 * pages, and http pages only when `approvedPlainHttp` is exactly this origin, i.e. the owner approved a card that said
 * the page is not encrypted (notEncryptedNotice). Returns why not, or undefined.
 */
export function fillableOrigin(origin: string, approvedPlainHttp?: string): string | undefined {
	// A real origin only: an opaque one ("null": data:, srcdoc, a sandboxed frame) never gets a login.
	let url: URL;
	try {
		url = new URL(origin);
	} catch {
		return "the page has no origin";
	}
	if (url.origin === "null" || url.origin !== origin) return "the page has no origin";
	if (url.protocol === "https:") return undefined;
	if (url.protocol !== "http:") return "saved logins are only filled into http(s) pages";
	if (approvedPlainHttp === origin) return undefined;
	return "this page is not encrypted (http): a saved login is filled into it only after the owner approves a card that says so";
}
