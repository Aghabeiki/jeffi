/**
 * First contact with a direct target (`user@address[:port]` without a confirmed key, or without a remembered login), run
 * by the approval gate (approvals/gate.ts) for host tool calls in chats:
 *
 *   1. Before asking: scan the key the address presents (unless the address already has a confirmed key), and plan the
 *      credentials: the server's own key first, then a vault SSH key, then a vault login's password, from items in the
 *      vault's shared folders that match the address (exactly one of a kind goes in the chain; several become a choice on
 *      the card). Both are memoized on the call (durable, first writer wins), so the card is stable across restarts.
 *   2. One card: host, user, address, the fingerprint(s), which credentials will be tried (names only), the command.
 *   3. After the owner's yes: trust exactly the memoized key lines, log in with the first credential that works (a vault
 *      one only while the vault is unlocked: the gate parks the call on the existing unlock wait until it is), remember it,
 *      and the call runs. A no leaves nothing behind: no key, no login, nothing stored.
 *
 * Unattended runs never get here: the gate refuses an unknown target before scanning. Nothing in this module ever sees
 * a secret value: vault items are matched by name, URI and notes, and logins happen in the host manager.
 */
import type { CredentialChoice, FirstContactApproval, TargetTier } from "@jeffi/shared/protocol";
import type { JsonValue } from "@earendil-works/chord/json";
import { CALL_MEMO } from "../approvals/call-context.ts";
import { redactedReason } from "./adopt.ts";
import { parseFingerprints } from "./fingerprints.ts";
import type { HostManager } from "./manager.ts";
import { addressKey, type Target } from "./target.ts";
import { firstLine } from "../first-line.ts";
import { reportProblem } from "../diagnostics/problem.ts";

/** A vault item that may log in to a target (never a value). */
export interface VaultCandidate {
	id: string;
	name: string;
	kind: "key" | "password";
}

export interface FirstContactVault {
	state(): "off" | "locked" | "unlocked";
	/** Items in the shared folders matching the target's address (or address:port), by name, URI host or notes. */
	candidates(target: Target): Promise<VaultCandidate[]>;
	/** The item the agent names (by name or id), or why it cannot log in as `user` (with the usable items' names). */
	credential?(selector: string, user: string): Promise<{ ok: VaultCandidate } | { error: "not_found" | "ambiguous" | "wrong_user" | "not_a_login"; usable: string[]; username?: string }>;
}

/** What the gate knows about the target beyond its address: its tier, and the credential the agent named. */
export interface FirstContactExtra {
	tier?: TargetTier;
	/** The vault item NAME (or id) the agent passed as `credential`: tried first. */
	agentCredential?: string;
}

export interface FirstContactDeps {
	hosts: HostManager;
	vault: FirstContactVault;
}

export type Memo = (name: string, value?: JsonValue) => Promise<JsonValue | undefined>;
type Scan = { lines: string[]; fingerprints: string[] } | { error: string };
type Plan = FirstContactApproval & { deferVault?: boolean; live?: boolean };

export const AGENT_KEY: CredentialChoice = { id: "agent-key", label: "Jeffi's own SSH key" };

export function credentialOf(c: VaultCandidate, source: "agent" | undefined = undefined): CredentialChoice {
	const from = source === "agent" ? " (named by the agent)" : "";
	return c.kind === "key" ? { id: `vault-key:${c.id}`, label: `vault SSH key "${c.name}"${from}` } : { id: `vault-password:${c.id}`, label: `vault password "${c.name}"${from}` };
}

/** The vault items matching the target's address, planned into the chain and the owner's choices. */
async function addressPlan(vault: FirstContactVault, target: Target): Promise<{ chain: CredentialChoice[]; choices: CredentialChoice[] }> {
	return vaultPlan(await vault.candidates(target));
}

/** The item the agent named, or the message that says why it cannot be used (names only, never a value). */
export async function resolveAgentCredential(vault: FirstContactVault, selector: string, user: string): Promise<{ ok: VaultCandidate } | { block: string }> {
	if (vault.credential === undefined) return { block: `The vault cannot look up credential "${selector}" here. Nothing ran.` };
	let found: Awaited<ReturnType<NonNullable<FirstContactVault["credential"]>>>;
	try {
		found = await vault.credential(selector, user);
	} catch (error) {
		return { block: `The vault could not look up credential "${selector}" (${firstLine((error as Error).message ?? "error")}). Nothing ran.` };
	}
	if ("ok" in found) return found;
	const usable = found.usable.length === 0 ? `The vault's shared folders hold no SSH key or login that could log in as ${user}.` : `Items in the vault's shared folders that could log in as ${user}: ${found.usable.map((n) => JSON.stringify(n)).join(", ")}.`;
	const why =
		found.error === "not_found"
			? `no item named "${selector}" is in the vault's shared folders`
			: found.error === "ambiguous"
				? `more than one item in the vault's shared folders is named "${selector}" (pass its id from vault_list)`
				: found.error === "wrong_user"
					? `vault item "${selector}" is a login for ${found.username === undefined ? "another user" : `user ${JSON.stringify(found.username)}`}, not ${user}`
					: `vault item "${selector}" is not an SSH key or a login with a password`;
	return { block: `credential "${selector}" cannot be used: ${why}. Nothing ran. ${usable} Call again and pass credential: <vault item name> with one of them, or ask the owner which item logs in there; never guess.` };
}

/** The vault part of the chain: one item of a kind goes in it; several of a kind are offered as a choice. */
function vaultPlan(candidates: readonly VaultCandidate[]): { chain: CredentialChoice[]; choices: CredentialChoice[] } {
	const keys = candidates.filter((c) => c.kind === "key");
	const passwords = candidates.filter((c) => c.kind === "password");
	const chain: CredentialChoice[] = [];
	const choices: CredentialChoice[] = [];
	if (keys.length === 1) chain.push(credentialOf(keys[0]!));
	else choices.push(...keys.map((c) => credentialOf(c)));
	if (passwords.length === 1) chain.push(credentialOf(passwords[0]!));
	else choices.push(...passwords.map((c) => credentialOf(c)));
	return { chain, choices };
}

export function createFirstContact(deps: FirstContactDeps) {
	const { hosts, vault } = deps;

	/** The chain worked out after the owner's yes: the agent's item checked now (it needs the unlocked vault). */
	async function liveChain(target: Target, plan: Plan): Promise<{ chain: CredentialChoice[]; lateVault?: boolean } | { needVault: true } | { block: string }> {
		const agent = plan.agentCredential;
		const state = vault.state();
		if (agent !== undefined) {
			if (state === "off") return { block: `The vault is not set up, so credential "${agent}" cannot be used. Nothing ran.` };
			if (state !== "unlocked") return { needVault: true };
			const hit = await resolveAgentCredential(vault, agent, target.user);
			if ("block" in hit) return hit;
			const mine = credentialOf(hit.ok, "agent");
			const found = await addressPlan(vault, target).catch(() => ({ chain: [] as CredentialChoice[], choices: [] }));
			return { chain: [mine, AGENT_KEY, ...found.chain.filter((c) => c.id !== mine.id)] };
		}
		return { chain: [AGENT_KEY], lateVault: state === "locked" };
	}

	/** The machine joins the owner's list (src/hosts/adopt.ts); a failure leaves the working direct target as it was. */
	async function adopt(target: Target, memo: Memo): Promise<void> {
		const plan = (await memo(CALL_MEMO.targetPlan)) as unknown as Plan | undefined;
		try {
			hosts.adoptTarget(target, plan?.tier);
		} catch (error) {
			reportProblem("error", "host_not_added", {}, `[jeffi] first contact: ${target.canonical} could not be added to the owner's hosts: ${redactedReason(error)}`, error);
		}
	}

	async function login(target: Target, choice: string | undefined, memo: Memo): Promise<{ ok: CredentialChoice } | { needVault: true } | { block: string }> {
		const plan = (await memo(CALL_MEMO.targetPlan)) as unknown as Plan | undefined;
		if (plan === undefined) return { block: "The first-contact card is missing; nothing ran." };
		if (!plan.keyKnown) {
			const scan = (await memo(CALL_MEMO.targetScan)) as Scan | undefined;
			if (scan === undefined || "error" in scan || scan.lines.length === 0) return { block: "The approved host key is missing; nothing ran." };
			try {
				await hosts.trustTarget(target, scan.lines);
			} catch (error) {
				return { block: `${addressKey(target.address, target.port)}: the host key could not be trusted (${firstLine((error as Error).message ?? "error")}). If a different key is already trusted for this address, the owner must check the machine and forget the old key in Settings → Hosts → Trusted host keys. Nothing ran.` };
			}
		}
		const ready = () => vault.state() === "unlocked";
		let chain = [...plan.credentials];
		let lateVault = plan.deferVault === true;
		if (plan.live === true) {
			const now = await liveChain(target, plan);
			if (!("chain" in now)) return now;
			chain = now.chain;
			lateVault = now.lateVault === true;
		} else {
			const picked = plan.choices?.find((c) => c.id === choice);
			if (picked !== undefined) chain = [chain[0]!, ...[...chain.slice(1), picked].sort((a, b) => rank(a) - rank(b))];
		}
		const first = await hosts.firstLogin(target, chain, ready);
		if ("ok" in first || "needVault" in first) return first;
		if (lateVault && /every credential was refused/.test(first.error)) {
			// The vault was locked when the card was made: look for an item now (the owner unlocks it if needed).
			if (vault.state() === "off") return { block: blockText(target, first.error) };
			if (!ready()) return { needVault: true };
			const late = await addressPlan(vault, target).catch(() => ({ chain: [] as CredentialChoice[], choices: [] as CredentialChoice[] }));
			if (late.choices.length > 0) {
				return {
					block: `Jeffi's own key was refused by ${target.canonical}, and several vault items match it (${late.choices.map((c) => c.label).join(", ")}). The host key is trusted now; call again and the owner picks one on the card, or pass credential: <vault item name> if the owner says which. Nothing ran.`,
				};
			}
			if (late.chain.length === 0) return { block: blockText(target, `Jeffi's own key was refused and no vault item matches ${target.address}`) };
			const second = await hosts.firstLogin(target, late.chain, ready);
			if ("ok" in second || "needVault" in second) return second;
			return { block: blockText(target, second.error) };
		}
		return { block: blockText(target, first.error) };
	}

	return {
		/** The vault's state (the gate checks an agent-named credential against a remembered login). */
		vaultState: () => vault.state(),
		/** The item the agent named, or why it cannot be used. Needs the unlocked vault. */
		resolveAgent: (selector: string, user: string) => resolveAgentCredential(vault, selector, user),

		/** What the card shows, or why the call cannot run (scan failed, no key presented). Memoized on the call. */
		async prepare(target: Target, keyTrusted: boolean, memo: Memo, extra: FirstContactExtra = {}): Promise<{ block: string } | { card: FirstContactApproval }> {
			const known = (await memo(CALL_MEMO.targetPlan)) as unknown as Plan | undefined;
			if (known !== undefined) return { card: stripPlan(known) };
			// The item the agent named is checked before anything is contacted (when the vault can say).
			const agentHit = extra.agentCredential !== undefined && vault.state() === "unlocked" ? await resolveAgentCredential(vault, extra.agentCredential, target.user) : undefined;
			if (agentHit !== undefined && "block" in agentHit) return agentHit;
			let keys: FirstContactApproval["keys"] = [];
			let sameKeyAs: string[] = [];
			if (!keyTrusted) {
				let scan = (await memo(CALL_MEMO.targetScan)) as Scan | undefined;
				if (scan === undefined) {
					let fresh: Scan;
					try {
						fresh = await hosts.scanTarget(target);
					} catch (error) {
						fresh = { error: firstLine((error as Error).message ?? String(error)) };
					}
					scan = (await memo(CALL_MEMO.targetScan, fresh as unknown as JsonValue)) as Scan;
				}
				if ("error" in scan) return { block: `Could not read the SSH host key of ${addressKey(target.address, target.port)}: ${scan.error}. Nothing ran; check the address and port with the owner.` };
				keys = parseFingerprints(scan.fingerprints).map(({ line: _line, ...key }) => key);
				if (keys.length === 0) return { block: `${addressKey(target.address, target.port)} presented no SSH host key; nothing ran.` };
				const fingerprints = new Set(keys.map((k) => k.fingerprint));
				const self = addressKey(target.address, target.port);
				sameKeyAs = [...new Set(hosts.trustedKeys().filter((t) => t.label !== self && t.fingerprints.some((f) => fingerprints.has(f))).map((t) => t.label))];
			}
			const state = vault.state();
			const agent = extra.agentCredential;
			let chain: CredentialChoice[] = [AGENT_KEY];
			let choices: CredentialChoice[] = [];
			let vaultNote: string | undefined;
			let deferVault = false;
			/** The chain is worked out after the owner's yes (the vault was locked). */
			let live = false;
			if (agent !== undefined && state === "off") {
				return { block: `The vault is not set up, so credential "${agent}" cannot be used. Nothing ran. Omit credential (Jeffi's own key is tried), or ask the owner to turn the vault on in Settings → Vault.` };
			}
			if (agent !== undefined) {
				if (state === "unlocked") {
					const hit = agentHit ?? (await resolveAgentCredential(vault, agent, target.user));
					if ("block" in hit) return hit;
					const mine = credentialOf(hit.ok, "agent");
					const found = await addressPlan(vault, target).catch(() => ({ chain: [] as CredentialChoice[], choices: [] as CredentialChoice[] }));
					chain = [mine, AGENT_KEY, ...found.chain.filter((c) => c.id !== mine.id)];
					choices = found.choices.filter((c) => c.id !== mine.id);
				} else {
					live = true;
					chain = [AGENT_KEY];
					vaultNote = `The vault is locked: after you approve, you are asked to unlock it; then the vault item "${agent}" the agent named is checked and tried first, then Jeffi's own key.`;
				}
			} else if (state === "off") vaultNote = "The vault is not set up, so only Jeffi's own key is tried.";
			else if (state === "locked") {
				deferVault = true;
				vaultNote = "The vault is locked: if Jeffi's key is refused, you are asked to unlock it, and a vault item matching this address is used (an SSH key first, then a login's password).";
			} else {
				try {
					const found = await addressPlan(vault, target);
					chain = [AGENT_KEY, ...found.chain];
					choices = found.choices;
					if (found.chain.length === 0 && choices.length === 0) vaultNote = `No item in the vault's shared folders matches ${target.address}.`;
				} catch (error) {
					vaultNote = `The vault could not be searched (${firstLine((error as Error).message ?? "error")}); only Jeffi's own key is tried.`;
				}
			}
			const card: Plan = {
				target: target.canonical,
				user: target.user,
				address: target.address,
				port: target.port,
				tier: extra.tier ?? "unclassified",
				keys,
				keyKnown: keyTrusted,
				...(sameKeyAs.length > 0 ? { sameKeyAs } : {}),
				credentials: chain,
				...(choices.length > 0 ? { choices } : {}),
				...(vaultNote === undefined ? {} : { vaultNote }),
				...(agent === undefined ? {} : { agentCredential: agent }),
				...(deferVault ? { deferVault } : {}),
				...(live ? { live } : {}),
			};
			const stored = (await memo(CALL_MEMO.targetPlan, card as unknown as JsonValue)) as unknown as Plan;
			return { card: stripPlan(stored) };
		},

		/**
		 * After the owner said yes: trust the key they saw, then log in with the first credential that works and remember it.
		 * `choice` is the card's pick among several vault items (ignored unless it is one of them).
		 */
		async complete(target: Target, choice: string | undefined, memo: Memo): Promise<{ ok: CredentialChoice } | { needVault: true } | { block: string }> {
			const done = await login(target, choice, memo);
			if ("ok" in done) await adopt(target, memo);
			return done;
		},
	};
}

const rank = (c: CredentialChoice) => (c.id === "agent-key" ? 0 : c.id.startsWith("vault-key:") ? 1 : 2);

function blockText(target: Target, why: string): string {
	return `Could not log in to ${target.canonical}: ${why}. Nothing ran. If the owner (or the inventory notes) says which vault item logs in there, call again and pass credential: <vault item name> (vault_list shows the names). Otherwise tell the owner: they can put Jeffi's public key (Settings → Hosts) in that user's authorized_keys, or keep the machine's SSH key or password in a vault item named after its address.`;
}

function stripPlan(plan: Plan): FirstContactApproval {
	const { deferVault: _defer, live: _live, ...card } = plan;
	return card;
}

export type FirstContact = ReturnType<typeof createFirstContact>;
