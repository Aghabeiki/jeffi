import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { HookApi, JsonObject, ToolHookCall } from "@earendil-works/pi-durable";
import { type HostConfig, vaultCredential } from "../config/index.ts";
import type { Origin } from "../guard/types.ts";
import { ConversationMetaDoc } from "../harness/docs.ts";
import type { FirstContact, Memo } from "../hosts/first-contact.ts";
import type { Resolved } from "../hosts/manager.ts";
import { parseTarget, type Target } from "../hosts/target.ts";
import { HOST_EXECUTION_TOOLS } from "../guard/policy.ts";
import { CALL_MEMO } from "./call-context.ts";
import type { GateOptions, GateStop } from "./gate.ts";
import { parkUntilVaultUnlocked } from "./park-vault.ts";

/** The `credential` argument of host tools: a vault item name (or id), checked before anything else. */
function credentialArg(value: unknown): { ok?: string } | { block: string } {
	if (value === undefined || value === null) return {};
	if (typeof value !== "string" || value.trim() === "" || value.length > 200 || /[\u0000-\u001f\u007f]/.test(value)) {
		return { block: "credential must be the name (or id) of a vault item from vault_list, at most 200 characters. Nothing ran." };
	}
	return { ok: value.trim() };
}

export async function originOf(api: HookApi, context: Context): Promise<Origin> {
	const meta = await api.snapshot(ConversationMetaDoc, api.conversationId, context);
	// No metadata: we do not know who started this, so treat it as unattended (fail closed).
	return meta?.origin === "interactive" ? "interactive" : "unattended";
}

/** What prepareCall established about the call (what it connects to, and with which credential). */
export interface PreparedCall {
	args: JsonObject;
	origin: Origin;
	isHostTool: boolean;
	takesHost: boolean;
	/** What the call connects to: the `host` argument. */
	hostName: string | undefined;
	resolved: Resolved | undefined;
	/** The vault item the agent named (`credential`), while it still matters (not the owner's own). */
	agentCredential: string | undefined;
	hostConfig: HostConfig | undefined;
	/** A direct target the owner has not confirmed yet (key, or a working login): the call becomes its first contact. */
	first: Target | undefined;
	firstKeyTrusted: boolean;
	judged: HostConfig | undefined;
	memoFn: Memo;
}

/** Step 1: what the call connects to, and the blocks that apply before any policy runs. */
export async function prepareCall(
	options: GateOptions,
	call: ToolHookCall,
	api: HookApi,
	context: Context,
): Promise<{ kind: "stop"; outcome: GateStop } | { kind: "ok"; prepared: PreparedCall }> {
	const args = (call.arguments ?? {}) as JsonObject;
	const hostArg = typeof args.host === "string" ? args.host : undefined;
	let hostName: string | undefined;
	let resolved: Resolved | undefined;
	const isHostTool = HOST_EXECUTION_TOOLS.has(call.name);
	const takesHost = isHostTool || call.name === "vault_run" || call.name === "vault_sudo";
	const origin = await originOf(api, context);
	/** Per durable call (first writer wins): the first-contact memos. */
	const memoFn: Memo = (name, value) => (value === undefined ? api.memo<JsonValue>(name, context) : api.memo<JsonValue>(name, value, context));
	const named = takesHost ? credentialArg(args.credential) : {};
	if ("block" in named) return { kind: "stop", outcome: { block: named.block } };
	if (hostArg !== undefined) {
		hostName = hostArg;
		resolved = options.hosts.resolve(hostArg);
	}
	let agentCredential = named.ok;
	let hostConfig: HostConfig | undefined;
	let first: Target | undefined;
	let firstKeyTrusted = false;
	if (resolved?.kind === "host") hostConfig = resolved.config;
	else if (resolved?.kind === "target") {
		if (resolved.keyTrusted && resolved.login !== undefined) hostConfig = resolved.config;
		else [first, firstKeyTrusted] = [resolved.target, resolved.keyTrusted];
	}
	// A call that began as a first contact stays one until its card is answered, even if another card for the same target
	// was approved meanwhile (a host of the owner's list by then): the owner's answer covers the key its own card showed.
	if (options.firstContact !== undefined && (resolved?.kind === "target" || (resolved?.kind === "host" && hostName?.includes("@")))) {
		const began = await api.memo<string | null>(CALL_MEMO.targetFirst, first?.canonical ?? null, context);
		const again = began === null || first !== undefined ? undefined : parseTarget(began);
		if (again?.ok) {
			first = again.target;
			firstKeyTrusted = resolved.kind === "target" && resolved.keyTrusted;
			hostConfig = undefined;
		}
	}
	// The agent named a vault item (`credential`). It never bypasses a card: on a machine the owner's list covers (a host
	// of Settings → Hosts, one approved in chat included) it must be the item that host logs in with, because the owner changes
	// that login in Settings → Hosts; on a new one it is tried first after the owner's yes.
	if (agentCredential !== undefined) {
		const fc = options.firstContact;
		if (hostConfig !== undefined) {
			const own = vaultCredential(hostConfig);
			if (own !== undefined && own !== agentCredential && fc?.vaultState() === "locked") {
				// The two names may be one item (an id and a name): the vault must be unlocked to tell.
				const parked = await parkUntilVaultUnlocked({
					options,
					call,
					api,
					context,
					origin,
					hostLabel: hostConfig.name,
					summary: `${call.name} on ${hostConfig.name} names the vault item "${agentCredential}": unlock the vault so Jeffi can check it is the host's login.`,
				});
				if (parked !== undefined) return { kind: "stop", outcome: parked };
			}
			if (!(await sameItem(fc, own, agentCredential, hostConfig.user ?? ""))) {
				return {
					kind: "stop",
					outcome: {
						block: `Host "${hostConfig.name}" is on the owner's list and logs in with ${own === undefined ? "Jeffi's own key" : `vault item "${own}"`} (Settings → Hosts); credential "${agentCredential}" cannot change that. Nothing ran. Omit credential.`,
					},
				};
			}
			agentCredential = undefined;
		} else if (first !== undefined && (fc === undefined || fc.vaultState() === "off")) {
			return { kind: "stop", outcome: { block: `The vault is not set up, so credential "${agentCredential}" cannot be used. Nothing ran. Omit credential (Jeffi's own key is tried), or ask the owner to turn the vault on in Settings → Vault.` } };
		}
	}
	if (isHostTool || call.name === "vault_run" || call.name === "vault_sudo") {
		if (hostName === undefined) return { kind: "stop", outcome: { block: `The ${call.name} tool needs a "host" argument: a name on the owner's list or user@address[:port].` } };
		if (resolved?.kind === "invalid") return { kind: "stop", outcome: { block: resolved.message } };
		if (first !== undefined && (!isHostTool || options.firstContact === undefined)) {
			return { kind: "stop", outcome: { block: `${first.canonical} has not been contacted yet. Run a plain command on it first (for example \`bash\` with \`uname -a\`) so the owner can confirm its host key; ${call.name} never makes the first contact.` } };
		}
		const refused = hostConfig !== undefined && typeof args.command === "string" ? options.hosts.refusal(hostConfig.name, call.name, args.command) : undefined;
		if (refused !== undefined) return { kind: "stop", outcome: { block: refused } };
		if (hostConfig !== undefined && !hostConfig.direct && options.hosts.status(hostConfig.name) === "untrusted") {
			return {
				kind: "stop",
				outcome: {
					block: `Host "${hostConfig.name}" is untrusted: its SSH host key has not been accepted. Do not retry; ask the owner to verify and accept the key in the UI.`,
				},
			};
		}
	}
	// Unattended runs (read-only sub-agents) never make a first contact: only a target whose key the
	// owner confirmed and whose login the server remembers is reachable there. Refused before anything is scanned.
	if (first !== undefined && origin === "unattended") {
		return {
			kind: "stop",
			outcome: {
				block: `${first.canonical} is not a known host (no confirmed host key and remembered login), and this run is unattended, so nothing was contacted. Do not retry; report it so the owner can run it once from the chat.`,
			},
		};
	}
	const judged: HostConfig | undefined = hostConfig ?? (first === undefined ? undefined : resolved?.kind === "target" ? resolved.config : options.hosts.targetConfig(first));
	return { kind: "ok", prepared: { args, origin, isHostTool, takesHost, hostName, resolved, agentCredential, hostConfig, first, firstKeyTrusted, judged, memoFn } };
}

/** Whether the agent's `credential` names the vault item a host logs in with: the same text, or (vault unlocked) the same item by id or name. */
async function sameItem(fc: FirstContact | undefined, own: string | undefined, named: string, user: string): Promise<boolean> {
	if (own === named) return true;
	if (own === undefined || fc === undefined || fc.vaultState() !== "unlocked") return false;
	const [a, b] = await Promise.all([fc.resolveAgent(own, user), fc.resolveAgent(named, user)]);
	return "ok" in a && "ok" in b && a.ok.id === b.ok.id;
}
