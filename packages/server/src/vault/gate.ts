/**
 * The vault's part of the durable gate (approvals/gate.ts `GateVaultHooks`):
 *
 * - Every use of a secret value asks the owner, per use: `vault_run`, `vault_add`, `vault_ssh_new` are escalated to
 *   `ask` when policy would allow them, never ride on a standing grant, and show what they use in the prompt.
 * - `vault_run`'s command is also classified as `bash` on its host and the stricter verdict wins, so its `dynamic` label
 *   can never lift a secret read, a destroying call or a policy-denied command.
 * - Hosts with `identity: vault:<item>`: reads use the on-disk observer identity (`identityFile`); a non-read call runs
 *   with the privileged vault identity only after the owner approved it (an `allow` is escalated to `ask`; a standing
 *   `allow_conversation` grant for the same tool+host+class counts as approved). Without an observer identity
 *   (vault-only host) reads use the vault identity too, without extra approval, but need the vault unlocked.
 * - Anything needing the unlocked vault parks (interactive) or fails fast (unattended) while it is locked.
 */
import type { GuardVerdict, Json, VaultApproval } from "@jeffi/shared/protocol";
import type { GateVaultHooks, GateVaultNeed } from "../approvals/gate.ts";
import { type HostConfig, vaultCredential } from "../config/index.ts";
import { HOST_EXECUTION_TOOLS } from "../guard/policy.ts";
import { maskVaultArguments } from "./mask.ts";
import type { VaultService } from "./service.ts";
import { shellQuote } from "../hosts/password.ts";

const RANK = { allow: 0, ask: 1, deny: 2 } as const;

function escalate(verdict: GuardVerdict, why: string): GuardVerdict {
	if (verdict.action !== "allow") return verdict;
	return { action: "ask", class: verdict.class, rule: "vault.approval", reason: `${verdict.reason.replace(/\.?$/, ".")} ${why}` };
}

function stricter(a: GuardVerdict, b: GuardVerdict): GuardVerdict {
	return RANK[b.action] > RANK[a.action] ? b : a;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

/** `NAME ← item.field` lines for vault_run's env/stdin. */
export function runBindings(args: Record<string, unknown>): { lines: string[]; items: string[] } {
	const lines: string[] = [];
	const items = new Set<string>();
	const env = args.env;
	if (env !== null && typeof env === "object" && !Array.isArray(env)) {
		for (const [name, spec] of Object.entries(env as Record<string, unknown>)) {
			const s = spec as { item?: unknown; field?: unknown } | null;
			const item = str(s?.item) ?? "?";
			lines.push(`$${name} ← ${item}.${str(s?.field) ?? "?"}`);
			items.add(item);
		}
	}
	const stdin = args.stdin as { item?: unknown; field?: unknown } | undefined;
	if (stdin !== undefined && stdin !== null && typeof stdin === "object") {
		const item = str(stdin.item) ?? "?";
		lines.push(`stdin ← ${item}.${str(stdin.field) ?? "?"}`);
		items.add(item);
	}
	return { lines, items: [...items] };
}

export function privilegedUser(host: HostConfig): string | undefined {
	return host.privilegedUser ?? host.user;
}

export function createVaultGateHooks(vault: VaultService): GateVaultHooks {
	// Read at each call: Settings → Vault can change them while the server runs.
	const privileged = (host: HostConfig, verdict: GuardVerdict, action: string): { verdict: GuardVerdict; need: GateVaultNeed } => {
		const ttlMin = Math.round(vault.config.sshTtlMs / 60_000);
		const user = privilegedUser(host);
		const item = vaultCredential(host)!;
		const how =
			host.vaultPassword !== undefined
				? `the vault password of "${item}" (used once to open a connection Jeffi keeps for up to ${ttlMin} min)`
				: `the PRIVILEGED vault SSH key "${item}" (not the observer identity; held in Jeffi's ssh-agent for up to ${ttlMin} min)`;
		const detail: VaultApproval = {
			action: "privileged",
			text: `${action} on ${host.name} as ${user ?? "the host's user"} with ${how}.`,
			items: [item],
			...(user === undefined ? {} : { user }),
			perUse: false,
		};
		return {
			verdict: escalate(verdict, `It runs with the vault credential "${item}", which needs the owner's approval.`),
			need: { detail, perUse: false, unlock: true, identity: "privileged" },
		};
	};
	return {
		unlocked: () => vault.unlocked,
		maskArgs: (tool, args: Json) => maskVaultArguments(tool, args),
		need({ tool, args, host, verdict, origin, evaluate }) {
			// An unattended run (a read-only sub-agent, or one under it) never gets the privileged identity: it would
			// otherwise ride on an unlocked vault with nobody watching. Fail closed, before any other vault logic.
			const noPrivileged = (what: string): { verdict: GuardVerdict } => ({
				verdict: {
					action: "deny",
					class: verdict.class,
					rule: "vault.unattended",
					reason: `${what} would need the privileged vault identity of ${host?.name ?? "the host"}, which unattended runs never use.`,
					hint: "Report what you need to the owner instead; they can run it from the chat.",
				},
			});
			const folder = vault.config.folders[0] ?? "(none: the owner shared no folders)";
			switch (tool) {
				case "vault_list":
					return { need: { perUse: false, unlock: true } };
				case "vault_add": {
					const name = str(args.name) ?? "(unnamed)";
					const fields = args.fields !== null && typeof args.fields === "object" && !Array.isArray(args.fields) ? Object.keys(args.fields) : [];
					const generate = Array.isArray(args.generate) ? args.generate.filter((g): g is string => typeof g === "string") : [];
					const all = [...new Set([...fields, ...generate])];
					const detail: VaultApproval = {
						action: "add",
						text: `Store a new vault item "${name}" in folder ${folder} (fields: ${all.join(", ") || "none"}${generate.length ? `; generated: ${generate.join(", ")}` : ""}).`,
						items: [name],
						fields: all,
						perUse: true,
					};
					return { verdict: escalate(verdict, "Storing a secret needs the owner's approval every time."), need: { detail, perUse: true, unlock: true } };
				}
				case "vault_ssh_new": {
					const name = str(args.name) ?? "(unnamed)";
					const detail: VaultApproval = {
						action: "ssh_new",
						text: `Generate a new ed25519 SSH key "${name}" and store it in vault folder ${folder}; only its public key is returned.`,
						items: [name],
						perUse: true,
					};
					return { verdict: escalate(verdict, "Creating a vault key needs the owner's approval every time."), need: { detail, perUse: true, unlock: true } };
				}
				case "vault_run": {
					const command = str(args.command);
					// The command itself, as the guard sees any bash command on that host.
					const asBash = command === undefined ? verdict : evaluate({ tool: "bash", arguments: { command } });
					let combined = stricter(verdict, asBash);
					combined = { ...combined, class: asBash.class };
					const { lines, items } = runBindings(args);
					const usePrivileged = (host !== undefined && vaultCredential(host) !== undefined) && (host.identityFile === undefined || asBash.class !== "read");
					if (usePrivileged && origin === "unattended") return noPrivileged("This vault_run");
					const user = host === undefined ? undefined : usePrivileged ? privilegedUser(host) : host.user;
					const purpose = str(args.purpose);
					const as = usePrivileged ? ` as ${user ?? "the host's user"} with the privileged vault ${host?.vaultPassword !== undefined ? "login" : "SSH key"} "${host === undefined ? "" : vaultCredential(host)}"` : user ? ` as ${user} with the observer (on-disk) identity` : "";
					const detail: VaultApproval = {
						action: "run",
						text: `Run a command on ${host?.name ?? "?"}${as}, with vault secrets: ${lines.join(", ") || "none"}.${purpose ? ` Purpose: ${purpose}` : ""}`,
						items: usePrivileged && host !== undefined ? [...items, vaultCredential(host)!] : items,
						fields: lines,
						...(user === undefined ? {} : { user }),
						perUse: true,
					};
					return {
						verdict: escalate(combined, "It uses vault secrets, which needs the owner's approval every time."),
						need: { detail, perUse: true, unlock: true, identity: usePrivileged ? "privileged" : "observer" },
					};
				}
				case "vault_sudo": {
					const command = str(args.command);
					// The command as the guard sees any bash command (sudo is transparent to the classifier).
					const asBash = command === undefined ? verdict : evaluate({ tool: "bash", arguments: { command: `sudo -- bash -c ${shellQuote(command)}` } });
					const combined = { ...stricter(verdict, asBash), class: asBash.class };
					const usePrivileged = host !== undefined && vaultCredential(host) !== undefined;
					if (usePrivileged && origin === "unattended") return noPrivileged("This vault_sudo");
					const user = host === undefined ? undefined : usePrivileged ? privilegedUser(host) : host.user;
					const pw = args.password as { item?: unknown; field?: unknown } | undefined;
					const item = str(pw?.item) ?? "?";
					const purpose = str(args.purpose);
					const detail: VaultApproval = {
						action: "run",
						text: `Run a command with sudo on ${host?.name ?? "?"}${user ? ` as ${user}` : ""}${usePrivileged ? ` (privileged vault ${host?.vaultPassword !== undefined ? "login" : "SSH key"} "${host === undefined ? "" : vaultCredential(host)}")` : ""}; the sudo password comes from vault item ${item} and goes only to sudo's stdin.${purpose ? ` Purpose: ${purpose}` : ""}`,
						items: usePrivileged && host !== undefined ? [item, vaultCredential(host)!] : [item],
						fields: [`sudo password ← ${item}.${str(pw?.field) ?? "password"}`],
						...(user === undefined ? {} : { user }),
						perUse: true,
					};
					return {
						verdict: escalate(combined, "It runs as root with a vault password, which needs the owner's approval every time."),
						need: { detail, perUse: true, unlock: true, identity: usePrivileged ? "privileged" : "observer" },
					};
				}
			}
			if (!HOST_EXECUTION_TOOLS.has(tool) || host === undefined || vaultCredential(host) === undefined) return undefined;
			if (verdict.action === "deny") return undefined;
			if (origin === "unattended" && (verdict.class !== "read" || host.identityFile === undefined)) {
				return noPrivileged(verdict.class === "read" ? "Reaching this host" : "This call");
			}
			if (verdict.class === "read") {
				// Reads use the observer identity; a vault-only host has none, so its reads need the unlocked vault key.
				return host.identityFile === undefined ? { need: { perUse: false, unlock: true, identity: "privileged" } } : { need: { perUse: false, unlock: false, identity: "observer" } };
			}
			const what = tool === "bash" ? `Run \`${str(args.command) ?? ""}\`` : `${tool[0]!.toUpperCase()}${tool.slice(1)} ${str(args.path) ?? ""}`;
			return privileged(host, verdict, what.length > 200 ? `${what.slice(0, 200)}…` : what);
		},
	};
}
