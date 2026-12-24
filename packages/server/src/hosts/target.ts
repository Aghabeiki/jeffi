/**
 * Direct targets: the `host` a host tool gets when it is not a name on the owner's list. Only `user@address` and
 * `user@address:port` are accepted, where address is a host name, a dotted IPv4 address or an IPv6 address (in brackets
 * when a port follows). Everything is checked here, before anything reaches `ssh`: no option injection (`-oProxyCommand=…`,
 * a leading `-`), no whitespace or control characters, no `%` (ssh tokens, IPv6 zones), no shorthand IPv4 forms
 * (`2130706433`, `0x7f.1`, `010.0.0.1`) that would make the same machine look like a different address.
 *
 * The canonical form (`user@address:port`, host names lowercased, IPv6 compressed, IPv4-mapped IPv6 as IPv4, port
 * always present) keys the trust cache, so one machine is one entry however the model spells it.
 */
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { canonicalAddress } from "@jeffi/shared/protocol";

export interface Target {
	user: string;
	address: string;
	port: number;
	/** user@address:port (IPv6 in brackets). */
	canonical: string;
}

export const TARGET_USER = /^[a-z_][a-z0-9_.-]{0,31}$/i;

/** `address:port` (IPv6 in brackets): the key of the trust cache's host keys. */
export function addressKey(address: string, port: number): string {
	return `${address.includes(":") ? `[${address}]` : address}:${port}`;
}

/** The known_hosts alias for a direct target's address:port (fixed length; never a name the owner's list can use). */
export function targetKeyAlias(address: string, port: number): string {
	return `jeffi-t-${createHash("sha256").update(addressKey(address, port)).digest("hex").slice(0, 20)}`;
}

/**
 * Parse `user@address[:port]` (`user@[v6]:port` for IPv6 with a port). A string without `@` is not a target (an
 * inventory name, or a mistake): the caller says how to write one.
 */
export function parseTarget(raw: string): { ok: true; target: Target } | { ok: false; problem: string } {
	// Control characters anywhere (a trailing newline too) are refused, not trimmed away.
	if (/[\u0000-\u001f\u007f]/.test(raw)) return { ok: false, problem: `"${JSON.stringify(raw).slice(1, -1)}" contains control characters` };
	const text = raw.trim();
	if (text.length > 300) return { ok: false, problem: "the target is too long" };
	const at = text.lastIndexOf("@");
	if (at <= 0) return { ok: false, problem: `"${raw}" is not user@address[:port]` };
	const user = text.slice(0, at);
	if (!TARGET_USER.test(user)) return { ok: false, problem: `"${user}" is not a valid remote user name` };
	let rest = text.slice(at + 1);
	let port = 22;
	let address: string;
	if (rest.startsWith("[")) {
		const close = rest.indexOf("]");
		if (close < 0) return { ok: false, problem: `"${raw}": missing "]" after the IPv6 address` };
		address = rest.slice(1, close);
		rest = rest.slice(close + 1);
		if (!address.includes(":")) return { ok: false, problem: `"${raw}": brackets are only for IPv6 addresses` };
		if (rest !== "") {
			if (!rest.startsWith(":")) return { ok: false, problem: `"${raw}" is not user@[address]:port` };
			const p = parsePort(rest.slice(1));
			if (p === undefined) return { ok: false, problem: `"${rest.slice(1)}" is not a port (1-65535)` };
			port = p;
		}
	} else {
		const colons = rest.split(":").length - 1;
		if (colons === 1) {
			const [host, portText] = rest.split(":") as [string, string];
			const p = parsePort(portText);
			if (p === undefined) return { ok: false, problem: `"${portText}" is not a port (1-65535)` };
			port = p;
			address = host;
		} else address = rest; // no port, or a bare IPv6 address (no port possible without brackets)
	}
	const canonical = canonicalAddress(address);
	if (!canonical.ok) return canonical;
	return { ok: true, target: { user, address: canonical.address, port, canonical: `${user}@${addressKey(canonical.address, port)}` } };
}

function parsePort(text: string): number | undefined {
	if (!/^[1-9][0-9]{0,4}$/.test(text)) return undefined;
	const n = Number(text);
	return n >= 1 && n <= 65535 ? n : undefined;
}

// ---------------------------------------------------------------- address patterns (Settings → Policy overrides)

/** Whether `address` (canonical, as parseTarget gives it) is covered by `pattern` (already validated). No DNS lookups. */
export function addressMatches(pattern: string, address: string): boolean {
	const p = pattern.trim().toLowerCase();
	const a = canonicalAddress(address);
	if (!a.ok) return false;
	const addr = a.address;
	if (p.includes("/")) {
		const [base = "", bits = ""] = p.split("/");
		const n = Number(bits);
		const pv = isIP(base);
		if (pv !== isIP(addr) || pv === 0) return false;
		const x = toBits(base, pv);
		const y = toBits(addr, pv);
		return x !== undefined && y !== undefined && x.slice(0, n) === y.slice(0, n);
	}
	if (p.startsWith("*.")) return isIP(addr) === 0 && addr.endsWith(p.slice(1)) && addr.length > p.length - 1;
	const c = canonicalAddress(p);
	return c.ok && c.address === addr;
}

function toBits(address: string, version: number): string | undefined {
	if (version === 4) return address.split(".").map((o) => Number(o).toString(2).padStart(8, "0")).join("");
	let full: string;
	try {
		full = new URL(`http://[${address}]/`).hostname.slice(1, -1);
	} catch {
		return undefined;
	}
	// Expand :: and an embedded IPv4 tail into eight groups.
	let groups = full.split(":");
	const tail = groups.at(-1) ?? "";
	if (tail.includes(".")) {
		const o = tail.split(".").map(Number);
		groups = [...groups.slice(0, -1), ((o[0]! << 8) | o[1]!).toString(16), ((o[2]! << 8) | o[3]!).toString(16)];
	}
	const empty = groups.indexOf("");
	if (empty >= 0) {
		const left = groups.slice(0, empty).filter((g) => g !== "");
		const right = groups.slice(empty + 1).filter((g) => g !== "");
		groups = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
	}
	if (groups.length !== 8) return undefined;
	return groups.map((g) => Number.parseInt(g, 16).toString(2).padStart(16, "0")).join("");
}
