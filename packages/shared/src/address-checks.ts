/**
 * The pure checks the server and the browser share for what the owner types in Settings: the addresses Jeffi is opened
 * from (Settings → Account) and the address patterns of policy overrides (Settings → Policy). One implementation, so
 * the form never accepts what the server refuses. No `node:net`: IPs are validated by hand and normalised with the
 * WhatWG `URL`.
 */

export const MAX_ORIGINS = 10;

/** Narrowest prefix lengths a CIDR pattern may have: wider ones would cover too much of the network to be deliberate. */
export const MIN_PREFIX = { v4: 8, v6: 32 } as const;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const OCTET = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)$/;
const GROUP = /^[0-9a-f]{1,4}$/i;

function isIPv4(text: string): boolean {
	const parts = text.split(".");
	return parts.length === 4 && parts.every((p) => OCTET.test(p));
}

/** The eight 16-bit groups of an IPv6 literal (no brackets, no zone; a dotted IPv4 tail allowed), or undefined. */
function ipv6Groups(text: string): number[] | undefined {
	const halves = text.split("::");
	if (halves.length > 2) return undefined;
	const side = (part: string, last: boolean): number[] | undefined => {
		if (part === "") return [];
		const out: number[] = [];
		const pieces = part.split(":");
		for (const [i, piece] of pieces.entries()) {
			if (last && i === pieces.length - 1 && piece.includes(".")) {
				if (!isIPv4(piece)) return undefined;
				const o = piece.split(".").map(Number);
				out.push((o[0]! << 8) | o[1]!, (o[2]! << 8) | o[3]!);
			} else if (GROUP.test(piece)) out.push(Number.parseInt(piece, 16));
			else return undefined;
		}
		return out;
	};
	if (halves.length === 1) {
		const all = side(text, true);
		return all?.length === 8 ? all : undefined;
	}
	const head = side(halves[0]!, false);
	const rest = side(halves[1]!, true);
	if (head === undefined || rest === undefined || head.length + rest.length > 7) return undefined;
	return [...head, ...new Array<number>(8 - head.length - rest.length).fill(0), ...rest];
}

const isIPv6 = (text: string): boolean => ipv6Groups(text) !== undefined;

/** Loopback or private-network (10/8, 172.16/12, 192.168/16, fc00::/7, an IPv4-mapped one of those) IP literal. */
function isPrivateIp(host: string): boolean {
	const v4 = (a: number, b: number) => a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
	if (isIPv4(host)) {
		const [a, b] = host.split(".").map(Number) as [number, number];
		return v4(a, b);
	}
	const g = ipv6Groups(host);
	if (g === undefined) return false;
	if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return v4(g[6]! >> 8, g[6]! & 255);
	if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true;
	return (g[0]! & 0xfe00) === 0xfc00;
}

/** Hosts where plain http is acceptable: loopback, private IPs, `.local`, and names without a dot (`localhost`, `nas`). */
export function isLocalHost(hostname: string): boolean {
	const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (isIPv4(host) || isIPv6(host)) return isPrivateIp(host);
	return host === "localhost" || host.endsWith(".local") || !host.includes(".");
}

/** The normalized origin, or why `raw` is not acceptable. */
export function checkOrigin(raw: unknown): { ok: true; origin: string } | { ok: false; error: string } {
	if (typeof raw !== "string") return { ok: false, error: "An address must be text." };
	const text = raw.trim();
	if (text === "") return { ok: false, error: "Type an address like https://jeffi.example.com" };
	if (text.length > 255) return { ok: false, error: "That address is too long." };
	if (text.includes("*")) return { ok: false, error: "No wildcards; list each address." };
	if (/[\s\\]/.test(text)) return { ok: false, error: "No spaces in an address." };
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return { ok: false, error: "Not an address like https://jeffi.example.com" };
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, error: "Start with https://" };
	if (url.username !== "" || url.password !== "" || text.includes("@")) return { ok: false, error: "No user name or password in an address." };
	if (url.search !== "" || url.hash !== "" || text.includes("?") || text.includes("#")) return { ok: false, error: "No query or #fragment." };
	if (url.pathname !== "/" || /^[a-z]+:\/\/[^/]+\/./i.test(text)) return { ok: false, error: "No path; just https://host or https://host:port." };
	if (url.hostname === "") return { ok: false, error: "No host in that address." };
	if (url.protocol === "http:" && !isLocalHost(url.hostname)) return { ok: false, error: "http:// is only for local addresses (127.x, 10.x, 192.168.x, 172.16-31.x, .local, single-label hosts); use https://." };
	return { ok: true, origin: url.origin };
}

/** A canonical address: lowercase host name, dotted-quad IPv4, compressed IPv6 (IPv4-mapped IPv6 becomes IPv4). */
export function canonicalAddress(raw: string): { ok: true; address: string } | { ok: false; problem: string } {
	const text = raw.trim();
	if (text === "" || text.length > 253) return { ok: false, problem: "the address is empty or too long" };
	if (/[\s\u0000-\u001f\u007f%@/\\'"`$;,|&<>(){}]/.test(text) || text.startsWith("-")) return { ok: false, problem: `"${raw}" is not a host name or an IP address` };
	if (text.includes(":")) {
		if (!isIPv6(text)) return { ok: false, problem: `"${raw}" is not an IPv6 address` };
		let host: string;
		try {
			host = new URL(`http://[${text}]/`).hostname.slice(1, -1);
		} catch {
			return { ok: false, problem: `"${raw}" is not an IPv6 address` };
		}
		const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
		if (mapped) {
			const hi = Number.parseInt(mapped[1]!, 16);
			const lo = Number.parseInt(mapped[2]!, 16);
			return { ok: true, address: `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}` };
		}
		return { ok: true, address: host };
	}
	const lower = text.toLowerCase().replace(/\.$/, "");
	if (/^[0-9.]+$/.test(lower) || /^0x/i.test(lower)) {
		// Only the dotted-quad decimal form: ssh (getaddrinfo) would read 127.1, 2130706433 or 010.0.0.1 as other addresses.
		const parts = lower.split(".");
		if (parts.length !== 4 || parts.some((p) => !/^(0|[1-9][0-9]{0,2})$/.test(p) || Number(p) > 255)) return { ok: false, problem: `"${raw}" is not a dotted IPv4 address (a.b.c.d)` };
		return { ok: true, address: lower };
	}
	const labels = lower.split(".");
	if (!labels.every((l) => LABEL.test(l)) || /^[0-9]+$/.test(labels.at(-1)!)) return { ok: false, problem: `"${raw}" is not a valid host name` };
	return { ok: true, address: lower };
}

/** Why an address pattern is refused, or undefined when it is fine. Never a match-everything pattern. */
export function addressPatternProblem(pattern: string): string | undefined {
	const p = pattern.trim().toLowerCase();
	if (p === "") return "the address is empty";
	if (p.includes("/")) {
		const parts = p.split("/");
		if (parts.length !== 2) return `"${pattern}" is not an IPv4 or IPv6 range`;
		const [base = "", bits = ""] = parts;
		if (!/^[0-9]{1,3}$/.test(bits)) return `"${pattern}": the prefix length must be a number`;
		const n = Number(bits);
		if (isIPv4(base)) {
			if (!canonicalAddress(base).ok) return `"${pattern}": ${base} is not a dotted IPv4 address`;
			if (n < MIN_PREFIX.v4 || n > 32) return `"${pattern}": an IPv4 range must be /${MIN_PREFIX.v4} to /32`;
			return undefined;
		}
		if (isIPv6(base)) {
			if (n < MIN_PREFIX.v6 || n > 128) return `"${pattern}": an IPv6 range must be /${MIN_PREFIX.v6} to /128`;
			return undefined;
		}
		return `"${pattern}" is not an IPv4 or IPv6 range`;
	}
	if (p.startsWith("*.")) {
		const labels = p.slice(2).split(".");
		if (labels.length < 2 || !labels.every((l) => LABEL.test(l)) || /^[0-9]+$/.test(labels.at(-1)!)) return `"${pattern}": use *.<domain> with at least two labels after "*." (e.g. *.lab.example.com)`;
		return undefined;
	}
	if (p.includes("*") || p.includes("?")) return `"${pattern}": only a leading "*." is allowed`;
	return canonicalAddress(p).ok ? undefined : `"${pattern}" is not an IP address, a host name, a CIDR range or *.<domain>`;
}
