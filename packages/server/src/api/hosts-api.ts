/**
 * Settings → Hosts (owner-only frames on the authenticated WebSocket; shared/src/hosts-protocol.ts). The agent has no
 * tool for any of this: the owner's list is the owner's, and the trust cache of direct targets (confirmed host keys and
 * remembered logins, src/hosts/trust.ts) only grows through first-contact cards the owner approves.
 *
 * Scan, confirm, save: `host_scan` keeps the exact key lines an address presented under a short-lived id; `host_save`
 * trusts those lines (never a fresh scan) only when the owner echoes one of their fingerprints.
 */
import { randomUUID } from "node:crypto";
import { type ClientFrame, type HostAgentKeyAckData, type HostFields, type HostSaveAckData, type HostScanAckData, type HostsClientFrame, type TargetTier, type HostTrustAckData, type HostTrustForgetAckData, type HostTrustListAckData, type HostVaultItemsAckData, type Json, type TrustedTargetInfo, canonicalAddress } from "@jeffi/shared/protocol";
import { HOSTS_FRAME_TYPES, parseHostIdentity } from "@jeffi/shared/protocol";
import type { AgentRuntime } from "../harness/runtime.ts";
import { fingerprintOf, parseFingerprints } from "../hosts/fingerprints.ts";
import { target } from "../hosts/manager.ts";
import { ensureAgentKey, HOST_NAME, HostStoreError, validateRecord } from "../hosts/store.ts";
import { targetKeyAlias } from "../hosts/target.ts";
import type { HostConfig } from "../config/index.ts";
import type { VaultItemRef } from "../vault/service.ts";
import { firstLine } from "../first-line.ts";

export class HostsApiError extends Error {
	override name = "HostsApiError";
}

export function isHostsFrame(frame: ClientFrame): frame is HostsClientFrame {
	return HOSTS_FRAME_TYPES.has(frame.type);
}

/** Scans waiting for the owner's confirmation: id → what was scanned and the exact key lines. */
type Scan = { address: string; port: number; lines: string[]; fingerprints: string[]; at: number };
const SCAN_TTL_MS = 15 * 60_000;
const scans = new WeakMap<AgentRuntime, Map<string, Scan>>();

function scansOf(runtime: AgentRuntime): Map<string, Scan> {
	let map = scans.get(runtime);
	if (map === undefined) scans.set(runtime, (map = new Map()));
	const now = Date.now();
	for (const [id, scan] of map) if (now - scan.at > SCAN_TTL_MS) map.delete(id);
	return map;
}

const text = (v: unknown, max = 500): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, max) : undefined);

function fieldsToConfig(name: string, fields: HostFields, agentKeyFile: string): HostConfig {
	const { kind, item } = parseHostIdentity(fields.identity);
	const vault = kind === "vault" ? item.trim() : undefined;
	const password = kind === "password" ? item.trim() : undefined;
	return {
		name,
		host: fields.address,
		tier: fields.tier,
		tags: [],
		port: fields.port,
		...(fields.user === undefined ? {} : { user: fields.user }),
		...(fields.cwd === undefined ? {} : { cwd: fields.cwd }),
		...(fields.notes === undefined ? {} : { description: fields.notes }),
		...(vault === undefined ? {} : { vaultIdentity: vault }),
		...(password === undefined ? {} : { vaultPassword: password }),
		...(vault !== undefined && fields.privilegedUser !== undefined ? { privilegedUser: fields.privilegedUser } : {}),
		// The server's own key: the identity of a `none` host, and the read identity of a two-tier vault host.
		...(password === undefined && (vault === undefined || fields.agentKeyReads === true) ? { identityFile: agentKeyFile } : {}),
	};
}

/** Validate and normalise the fields of a save (the address is canonicalized). */
function readFields(raw: unknown): HostFields {
	if (raw === null || typeof raw !== "object") throw new HostsApiError("fields are missing");
	const f = raw as Record<string, unknown>;
	const port = f.port === undefined || f.port === null || f.port === "" ? 22 : Number(f.port);
	const identity = text(f.identity, 210) ?? "none";
	const vaultKey = parseHostIdentity(identity).kind === "vault";
	const address = canonicalAddress(text(f.address, 255) ?? "");
	if (!address.ok) throw new HostsApiError(`address: ${address.problem}`);
	const fields: HostFields = {
		address: address.address,
		port,
		tier: (text(f.tier) ?? "prod") as TargetTier,
		identity,
		...(text(f.user, 64) === undefined ? {} : { user: text(f.user, 64)! }),
		...(vaultKey && text(f.privilegedUser, 64) !== undefined ? { privilegedUser: text(f.privilegedUser, 64)! } : {}),
		...(vaultKey && f.agentKeyReads === true ? { agentKeyReads: true } : {}),
		...(text(f.notes, 2000) === undefined ? {} : { notes: text(f.notes, 2000)! }),
		...(text(f.cwd, 500) === undefined ? {} : { cwd: text(f.cwd, 500)! }),
	};
	const problems = validateRecord({ name: "x", source: "owner-ui", ...fields });
	if (problems.length > 0) throw new HostsApiError(problems.join("; "));
	return fields;
}

/** The scanned lines the owner confirmed, or a clear refusal. */
function confirmed(runtime: AgentRuntime, frame: { scanId?: unknown; fingerprint?: unknown }, fields: HostFields): string[] {
	const id = text(frame.scanId);
	const scan = id === undefined ? undefined : scansOf(runtime).get(id);
	if (scan === undefined) throw new HostsApiError("scan the host key first (the scan is missing or older than 15 minutes)");
	if (scan.address !== fields.address || scan.port !== fields.port) throw new HostsApiError(`the scan was of ${scan.address}:${scan.port}, not ${fields.address}:${fields.port}; scan again`);
	const fingerprint = text(frame.fingerprint);
	if (fingerprint === undefined || !scan.fingerprints.includes(fingerprint)) throw new HostsApiError("confirm the host key fingerprint the scan showed");
	scansOf(runtime).delete(id!);
	return scan.lines;
}

export async function handleHostsFrame(runtime: AgentRuntime, frame: HostsClientFrame): Promise<Json | undefined> {
	try {
		switch (frame.type) {
			case "host_scan": {
				const address = canonicalAddress(text(frame.address, 255) ?? "");
				if (!address.ok) throw new HostsApiError(`address: ${address.problem}`);
				const port = frame.port === undefined ? 22 : Number(frame.port);
				const name = text(frame.name, 63) ?? "new-host";
				const problems = validateRecord({ name: HOST_NAME.test(name) ? name : "new-host", address: address.address, port, tier: "prod", identity: "none", source: "owner-ui", ...(text(frame.user, 64) === undefined ? {} : { user: text(frame.user, 64)! }) });
				if (problems.length > 0) throw new HostsApiError(problems.join("; "));
				const config: HostConfig = { name: HOST_NAME.test(name) ? name : "new-host", host: address.address, port, tier: "prod", tags: [], ...(text(frame.user, 64) === undefined ? {} : { user: text(frame.user, 64)! }) };
				let scanned: { lines: string[]; fingerprints: string[] };
				try {
					scanned = await runtime.hosts.scanNew(config);
				} catch (error) {
					throw new HostsApiError(`could not read the SSH host key of ${address.address}:${port}: ${firstLine((error as Error).message ?? String(error))}`);
				}
				// The key lines go to known_hosts under the address:port alias at save time; keep only type and key here.
				const lines = scanned.lines.map((l) => l.trim().split(/\s+/).slice(1, 3).join(" ")).filter((l) => l.includes(" "));
				if (lines.length === 0) throw new HostsApiError(`${address.address}:${port} presented no SSH host key`);
				const keys = parseFingerprints(scanned.fingerprints).map(({ line: _line, ...key }) => key);
				const fingerprints = lines.map((l) => fingerprintOf(`x ${l}`)).filter((f): f is string => f !== undefined);
				const scanId = randomUUID();
				scansOf(runtime).set(scanId, { address: address.address, port, lines, fingerprints, at: Date.now() });
				const data: HostScanAckData = { scanId, target: target(config), keys: keys.length > 0 ? keys : fingerprints.map((fingerprint) => ({ fingerprint, keyType: "unknown" })) };
				return data as unknown as Json;
			}
			case "host_save": {
				const name = text(frame.name, 63) ?? "";
				if (!HOST_NAME.test(name)) throw new HostsApiError("name: letters, digits, '.', '_' or '-' (at most 63)");
				const fields = readFields(frame.fields);
				// `unclassified` only stays on a host approved in chat that the owner has not given a tier yet: a new host, or a change, needs a real one.
				if (fields.tier === "unclassified" && (frame.create === true || runtime.hosts.record(name)?.tier !== "unclassified")) throw new HostsApiError("tier: prod, staging or lab");
				if (parseHostIdentity(fields.identity).kind !== "none" && runtime.vault === undefined) throw new HostsApiError("identity vault:<item> needs the vault — set it up in Settings → Vault, or use none (Jeffi's own key)");
				const alias = (lines: string[]) => lines.map((l) => `${targetKeyAlias(fields.address, fields.port)} ${l}`);
				if (frame.create === true) {
					if (runtime.hosts.get(name) !== undefined) throw new HostsApiError(`a host named "${name}" is already in the inventory`);
					const lines = confirmed(runtime, frame, fields);
					await runtime.hosts.add(fieldsToConfig(name, fields, runtime.hosts.agentKeyFile), alias(lines), "owner-ui");
					audit(runtime, `owner added host ${name} (${fields.user ? `${fields.user}@` : ""}${fields.address}:${fields.port}, tier ${fields.tier}, identity ${fields.identity})`);
					// Connect now so the owner sees `connected` (or why not) on the same screen.
					void runtime.hosts.env(name).catch(() => undefined);
					return { host: name };
				}
				const current = runtime.hosts.record(name);
				if (current === undefined) throw new HostsApiError(`unknown host ${name}`);
				const moved = current.address !== fields.address || current.port !== fields.port;
				const lines = moved ? alias(confirmed(runtime, frame, fields)) : undefined;
				await runtime.hosts.edit(
					name,
					{
						address: fields.address,
						port: fields.port,
						user: fields.user ?? null,
						tier: fields.tier,
						identity: fields.identity,
						privilegedUser: fields.privilegedUser ?? null,
						agentKeyReads: fields.agentKeyReads === true,
						notes: fields.notes ?? null,
						cwd: fields.cwd ?? null,
					},
					lines,
				);
				audit(runtime, `owner edited host ${name}${moved ? ` (now ${fields.address}:${fields.port}, new host key trusted)` : ""}`);
				void runtime.hosts.env(name).catch(() => undefined);
				const saved: HostSaveAckData = { host: name };
				return saved as unknown as Json;
			}
			case "host_vault_items": {
				const vault = runtime.vault;
				const data: HostVaultItemsAckData = { state: vault === undefined ? "absent" : vault.service.unlocked ? "unlocked" : "locked", items: [] };
				if (vault !== undefined && vault.service.unlocked) {
					// A vault that cannot list says so: an empty list would read as "the vault holds no keys".
					try {
						data.items = hostVaultItems(await vault.service.list());
					} catch (error) {
						throw new HostsApiError(`the vault could not list its items: ${error instanceof Error ? error.message : "unknown error"}`);
					}
				}
				return data as unknown as Json;
			}
			case "host_agent_key": {
				const key = await ensureAgentKey(runtime.config.dataDir);
				const data: HostAgentKeyAckData = key.publicKey === undefined ? { error: key.error ?? "no key" } : { publicKey: key.publicKey };
				return data as unknown as Json;
			}
			case "host_trust_list": {
				const cache = runtime.hosts.trustCache();
				const targets: TrustedTargetInfo[] = cache.keys.map((k) => ({
					address: k.address,
					port: k.port,
					fingerprints: k.fingerprints,
					createdAt: k.createdAt,
					logins: cache.logins.filter((l) => l.address === k.address && l.port === k.port).map((l) => ({ user: l.user, credential: l.credential, label: l.label, updatedAt: l.updatedAt })),
				}));
				const data: HostTrustListAckData = { targets };
				return data as unknown as Json;
			}
			case "host_trust_forget": {
				const address = text(frame.address, 300);
				const port = typeof frame.port === "number" && Number.isInteger(frame.port) && frame.port >= 1 && frame.port <= 65535 ? frame.port : undefined;
				if (address === undefined || port === undefined) throw new HostsApiError("address and port are required");
				const gone = await runtime.hosts.forgetTarget(address, port);
				if (!gone) throw new HostsApiError(`nothing is trusted for ${address}:${port}`);
				audit(runtime, `owner forgot the trusted host key(s) and logins of ${address}:${port}`);
				const forgotten: HostTrustForgetAckData = { forgotten: true };
				return forgotten as unknown as Json;
			}
		}
	} catch (error) {
		if (error instanceof HostsApiError) throw error;
		if (error instanceof HostStoreError) throw new HostsApiError(error.message);
		throw new HostsApiError((error as Error).message ?? String(error));
	}
	return undefined;
}

function audit(runtime: AgentRuntime, note: string): void {
	runtime.guard.audit({ kind: "approval", at: Date.now(), callId: "", conversationId: "", decision: "allow_once", note });
}

/** The vault items a host can log in with: SSH keys, and logins that have a password (a passkey-only login has none to use). */
export function hostVaultItems(items: VaultItemRef[]): HostVaultItemsAckData["items"] {
	return items
		.filter((i) => /ssh/i.test(i.kind) || (i.kind === "login" && i.fields.includes("password")))
		.map((i) => ({ id: i.id, name: i.name, kind: /ssh/i.test(i.kind) ? ("key" as const) : ("password" as const), ...(i.fingerprint === undefined ? {} : { fingerprint: i.fingerprint }) }));
}

/** `host_trust` (scan, then accept): trust a configured host's SSH key, by bare `SHA256:...` fingerprint or full ssh-keygen line. */
export async function handleHostTrust(runtime: AgentRuntime, frame: Extract<ClientFrame, { type: "host_trust" }>, broadcast: (frame: { type: "hosts"; hosts: ReturnType<AgentRuntime["hosts"]["list"]> }) => void): Promise<Json> {
	if (typeof frame.host !== "string" || runtime.hosts.get(frame.host) === undefined) throw new HostsApiError(`unknown host ${String(frame.host)}`);
	const host = frame.host;
	const ackData = (lines: string[]): Json => {
		const keys = parseFingerprints(lines);
		const data: HostTrustAckData = { host, keys: keys.map(({ line: _line, ...key }) => key), fingerprint: keys[0]?.fingerprint ?? "", keyType: keys[0]?.keyType ?? "unknown" };
		return data as unknown as Json;
	};
	if (frame.action === "scan") return ackData((await runtime.hosts.scan(host)).fingerprints);
	if (frame.action === "accept") {
		let wanted = typeof frame.fingerprint === "string" && frame.fingerprint !== "" ? frame.fingerprint : undefined;
		if (wanted !== undefined && !wanted.includes(" ")) {
			const scanned = runtime.hosts.scannedFingerprints(host);
			wanted = scanned?.find((line) => parseFingerprints([line])[0]?.fingerprint === wanted) ?? wanted;
		}
		const { fingerprints } = await runtime.hosts.accept(host, wanted);
		broadcast({ type: "hosts", hosts: runtime.hosts.list() });
		// Connect now so the owner sees `connected` (or why not) without waiting for a tool call.
		void runtime.hosts.env(host).catch(() => undefined);
		return ackData(fingerprints);
	}
	throw new HostsApiError("action must be scan or accept");
}

/** `host_update`: the owner removes a host (forgets its host key); a host's tier is edited with `host_save`. */
export async function handleHostUpdate(runtime: AgentRuntime, frame: Extract<ClientFrame, { type: "host_update" }>): Promise<undefined> {
	if (typeof frame.host !== "string" || runtime.hosts.get(frame.host) === undefined) throw new HostsApiError(`unknown host ${String(frame.host)}`);
	if (frame.remove !== true) throw new HostsApiError("host_update removes a host: send remove: true");
	try {
		await runtime.hosts.remove(frame.host);
	} catch (error) {
		throw new HostsApiError((error as Error).message);
	}
	runtime.guard.audit({ kind: "approval", at: Date.now(), callId: "", conversationId: "", decision: "allow_once", note: `owner removed host ${frame.host}` });
	return undefined;
}
