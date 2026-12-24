/**
 * What a tool's `host` argument points at (moved out of the approval gate, src/approvals/gate.ts): a name on the
 * owner's list (Settings → Hosts), or a direct `user@address[:port]` target.
 */
import type { HostConfig } from "../config/index.ts";
import type { Resolved } from "./manager.ts";
import { addressKey, parseTarget, type Target } from "./target.ts";
import type { TrustStore } from "./trust.ts";
import { canonicalAddress } from "@jeffi/shared/protocol";

/**
 * What a tool's `host` argument names. An exact name on the owner's list wins; otherwise `user@address[:port]` is a
 * direct target, except that an address:port on the owner's list resolves to that host (its tier, tags and overrides
 * apply however the model spells the address), and with another user it is refused (the owner's host says who logs in).
 */
export function resolveArg(arg: string, hosts: readonly HostConfig[], trust: TrustStore | undefined, targetConfig: (target: Target, credential: string | undefined) => HostConfig): Resolved {
	const own = hosts.find((h) => h.name === arg);
	if (own !== undefined) return { kind: "host", config: own };
	if (!arg.includes("@")) return { kind: "invalid", message: unknownHostMessage(arg, hosts.map((h) => h.name)) };
	const parsed = parseTarget(arg);
	if (!parsed.ok) return { kind: "invalid", message: `Invalid host "${arg.slice(0, 120)}": ${parsed.problem}. Use a name from the owner's list (the \`hosts\` tool) or user@address[:port], e.g. ops@10.0.0.5 or ops@[2001:db8::5]:2222.` };
	const target = parsed.target;
	let otherUser: HostConfig | undefined;
	for (const config of hosts) {
		const address = canonicalAddress(config.host);
		if (!address.ok || address.address !== target.address || (config.port ?? 22) !== target.port) continue;
		if (config.user === undefined || config.user === target.user) return { kind: "host", config };
		// A machine approved in chat for one user may be approved for another (a second host); the owner's own hosts say who logs in.
		if (config.provenance !== "owner-chat") otherUser ??= config;
	}
	if (otherUser !== undefined) return { kind: "invalid", message: `${addressKey(target.address, target.port)} is the owner's host "${otherUser.name}", which logs in as ${otherUser.user}. Use host "${otherUser.name}"; the owner changes its user in Settings → Hosts.` };
	if (trust === undefined) return { kind: "invalid", message: `Direct targets are not available here; use a name from the owner's list: ${hosts.map((h) => h.name).join(", ") || "(none)"}.` };
	const key = trust.key(target.address, target.port);
	const login = trust.login(target.user, target.address, target.port);
	return { kind: "target", target, config: targetConfig(target, login?.credential), keyTrusted: key !== undefined, ...(login === undefined ? {} : { login }) };
}

export function unknownHostMessage(name: string, known: readonly string[]): string {
	return `Unknown host "${name}". It is not on the owner's list (${known.length === 0 ? "empty" : known.join(", ")}). To reach any other machine pass host as user@address[:port], with the address and user from the owner or an inventory server; never guess them.`;
}
