/**
 * Public-internet address checks (used by the web-access tools and SearXNG range canonicalization; the managed browser has a normal network and does not use it). Without
 * this an outward connection could read loopback services, the LAN, cloud metadata (169.254.169.254) or the managed hosts
 * themselves and hand the response back. Checked after DNS resolution, on the address the socket connects to.
 *
 * IPv6 is parsed to its 16 bytes, so every spelling (`::ffff:7f00:1`, `::ffff:127.0.0.1`, `0:0:0:0:0:ffff:…`) is the
 * same value; IPv4-mapped and IPv4-compatible forms are judged as the IPv4 address they carry, and translation
 * prefixes that can reach arbitrary IPv4 (NAT64, 6to4, Teredo) are refused outright.
 */
import { BlockList, isIP } from "node:net";

const V4 = new BlockList();
for (const [network, prefix] of [
	["0.0.0.0", 8], // "this network"
	["10.0.0.0", 8], // RFC1918
	["100.64.0.0", 10], // carrier-grade NAT
	["127.0.0.0", 8], // loopback
	["169.254.0.0", 16], // link-local, cloud metadata
	["172.16.0.0", 12], // RFC1918
	["192.0.0.0", 24], // IETF protocol assignments (incl. 192.0.0.192 Oracle metadata)
	["192.0.2.0", 24], // documentation
	["192.88.99.0", 24], // 6to4 relay anycast
	["192.168.0.0", 16], // RFC1918
	["198.18.0.0", 15], // benchmarking
	["198.51.100.0", 24], // documentation
	["203.0.113.0", 24], // documentation
	["224.0.0.0", 4], // multicast
	["240.0.0.0", 4], // reserved, broadcast
] as const)
	V4.addSubnet(network, prefix, "ipv4");

/** [first bytes, prefix length in bits] of IPv6 ranges that are never public. */
const V6_BLOCKED: readonly [number[], number, string][] = [
	[[0x00, 0x64, 0xff, 0x9b], 32, "NAT64"], // 64:ff9b::/96 and 64:ff9b:1::/48 share these 32 bits
	[[0x01, 0x00, 0, 0, 0, 0, 0, 0], 64, "discard-only"],
	[[0x20, 0x01, 0x00, 0x00], 32, "Teredo"],
	[[0x20, 0x01, 0x0d, 0xb8], 32, "documentation"],
	[[0x20, 0x02], 16, "6to4"],
	[[0xfc], 7, "unique local"],
	[[0xfe, 0x80], 10, "link-local"],
	[[0xfe, 0xc0], 10, "site-local"],
	[[0xff], 8, "multicast"],
	[[0xfd, 0x00, 0x0e, 0xc2], 32, "metadata (fd00:ec2::254)"], // inside fc00::/7 anyway
];

function prefixMatches(bytes: Uint8Array, prefix: readonly number[], bits: number): boolean {
	for (let i = 0; i < bits; i++) {
		const byte = i >> 3;
		const mask = 0x80 >> (i & 7);
		if (((bytes[byte] ?? 0) & mask) !== ((prefix[byte] ?? 0) & mask)) return false;
	}
	return true;
}

/** 16 bytes of an IPv6 literal (no brackets, no zone), or undefined. */
export function parseIPv6(text: string): Uint8Array | undefined {
	let s = text.toLowerCase();
	if (isIP(s) !== 6) return undefined;
	if (s.includes(".")) {
		// a trailing dotted quad stands for the last two groups
		const at = s.lastIndexOf(":");
		const q = s.slice(at + 1).split(".").map(Number);
		s = `${s.slice(0, at + 1)}${((q[0]! << 8) | q[1]!).toString(16)}:${((q[2]! << 8) | q[3]!).toString(16)}`;
	}
	const halves = s.split("::");
	let groups: string[];
	if (halves.length === 2) {
		const head = halves[0] === "" ? [] : halves[0]!.split(":");
		const rest = halves[1] === "" ? [] : halves[1]!.split(":");
		groups = [...head, ...new Array<string>(8 - head.length - rest.length).fill("0"), ...rest];
	} else groups = s.split(":");
	const values = groups.map((g) => Number.parseInt(g, 16));
	if (values.length !== 8 || values.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return undefined;
	const bytes = new Uint8Array(16);
	values.forEach((g, i) => {
		bytes[i * 2] = g >> 8;
		bytes[i * 2 + 1] = g & 0xff;
	});
	return bytes;
}

function v4FromBytes(bytes: Uint8Array, at: number): string {
	return `${bytes[at]}.${bytes[at + 1]}.${bytes[at + 2]}.${bytes[at + 3]}`;
}

/** Why an IP address is not public, or undefined when it is. Not an IP address at all: "not an IP address". */
export function internalReason(address: string): string | undefined {
	const ip = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
	const family = isIP(ip);
	if (family === 4) return V4.check(ip, "ipv4") ? `${ip} is a private, loopback, link-local or reserved IPv4 address` : undefined;
	if (family !== 6) return "not an IP address";
	const bytes = parseIPv6(ip);
	if (bytes === undefined) return "unparseable IPv6 address";
	const zero10 = bytes.subarray(0, 10).every((b) => b === 0);
	// ::ffff:a.b.c.d (mapped) and ::a.b.c.d (compatible, including :: and ::1): the IPv4 address decides.
	if (zero10 && bytes[10] === 0xff && bytes[11] === 0xff) {
		const v4 = v4FromBytes(bytes, 12);
		return internalReason(v4) === undefined ? undefined : `${ip} maps to ${v4}, which is internal`;
	}
	if (zero10 && bytes[10] === 0 && bytes[11] === 0) {
		if (bytes.every((b, i) => i === 15 || b === 0) && (bytes[15] === 0 || bytes[15] === 1)) return `${ip} is the IPv6 ${bytes[15] === 1 ? "loopback" : "unspecified"} address`;
		return `${ip} is an IPv4-compatible IPv6 address (deprecated; refused)`;
	}
	// ::ffff:0:a.b.c.d (SIIT translated)
	if (bytes.subarray(0, 8).every((b) => b === 0) && bytes[8] === 0xff && bytes[9] === 0xff && bytes[10] === 0 && bytes[11] === 0) {
		return `${ip} is an IPv4-translated address (refused)`;
	}
	for (const [prefix, bits, label] of V6_BLOCKED) if (prefixMatches(bytes, prefix, bits)) return `${ip} is in a ${label} range`;
	return undefined;
}

export function isPublicAddress(address: string): boolean {
	return internalReason(address) === undefined;
}

/** Canonical text of an IP literal (for comparing inventory addresses), or undefined. */
export function canonicalIp(address: string): string | undefined {
	const ip = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
	if (isIP(ip) === 4) return ip;
	const bytes = parseIPv6(ip);
	if (bytes === undefined) return undefined;
	if (bytes.subarray(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff) return v4FromBytes(bytes, 12);
	const groups: string[] = [];
	for (let i = 0; i < 16; i += 2) groups.push(((bytes[i]! << 8) | bytes[i + 1]!).toString(16));
	return groups.join(":");
}

/** The kinds of private network an address can be in (for a caller that cares which). */
export type PrivateNetwork = "loopback" | "lan" | "link-local" | "cgnat";

/**
 * Which private network an IP literal is in, or undefined (public, or not an IP). The address is canonicalized first, so
 * every spelling of one address (`::1`, `0:0:0:0:0:0:0:1`, `::ffff:10.0.0.1`, `[::ffff:a00:1]`) is judged alike; an
 * IPv4-mapped address is judged as the IPv4 address it carries. Tailscale's CGNAT range counts as private.
 */
export function privateNetwork(address: string): PrivateNetwork | undefined {
	const ip = canonicalIp(address);
	if (ip === undefined) return undefined;
	if (isIP(ip) === 4) {
		const [a, b] = ip.split(".").map(Number) as [number, number];
		if (a === 127) return "loopback";
		if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return "lan";
		if (a === 169 && b === 254) return "link-local";
		return a === 100 && b >= 64 && b <= 127 ? "cgnat" : undefined;
	}
	if (ip === "0:0:0:0:0:0:0:1") return "loopback";
	const first = Number.parseInt(ip.split(":")[0]!, 16);
	if ((first & 0xfe00) === 0xfc00) return "lan"; // fc00::/7, unique local
	return (first & 0xffc0) === 0xfe80 ? "link-local" : undefined; // fe80::/10
}
