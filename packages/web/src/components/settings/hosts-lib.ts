/** Settings → Hosts: the pure parts (form state, validation, labels), unit-tested in hosts.test.ts. */
import { type HostFields, type HostIdentityKind, type HostInfo, type HostTier, type HostVaultItemsAckData, hostIdentity, parseHostIdentity, type TargetTier } from "@jeffi/shared/protocol";

export const TIERS: readonly HostTier[] = ["prod", "staging", "lab"];
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const USER = /^[a-z_][a-z0-9_.-]{0,31}$/i;

export interface HostForm {
	name: string;
	address: string;
	port: string;
	user: string;
	/** `unclassified`: approved in chat, no tier picked yet (none of the three is on until the owner picks one). */
	tier: TargetTier;
	/** The server's own key, a vault SSH-key item, or a vault login item's password. */
	identityKind: HostIdentityKind;
	vaultItem: string;
	privilegedUser: string;
	agentKeyReads: boolean;
	notes: string;
}

/** Switching the identity kind drops the picked item: an SSH-key id is not a login id, and the other way round. */
export function withIdentityKind(form: HostForm, identityKind: HostForm["identityKind"]): HostForm {
	return identityKind === form.identityKind ? form : { ...form, identityKind, vaultItem: "" };
}

export function emptyForm(): HostForm {
	return { name: "", address: "", port: "22", user: "", tier: "prod", identityKind: "none", vaultItem: "", privilegedUser: "", agentKeyReads: false, notes: "" };
}

/** The form for editing a listed host (details from the `hosts` frame). */
export function formFromHost(h: HostInfo): HostForm {
	const identity = h.identity ?? "none";
	const { kind, item } = parseHostIdentity(identity);
	return {
		name: h.name,
		address: h.address ?? h.target.replace(/^.*@/, "").replace(/:\d+$/, ""),
		port: String(h.port ?? 22),
		user: h.user ?? "",
		tier: h.tier,
		identityKind: kind,
		vaultItem: item,
		privilegedUser: h.privilegedUser ?? "",
		agentKeyReads: h.agentKeyReads === true,
		notes: h.notes ?? "",
	};
}

export type FormErrors = Partial<Record<keyof HostForm, string>>;

export function validateForm(form: HostForm, options: { create: boolean; taken: readonly string[] }): FormErrors {
	const errors: FormErrors = {};
	const name = form.name.trim();
	if (options.create) {
		if (!NAME.test(name)) errors.name = "letters, digits, . _ - (max 63)";
		else if (options.taken.includes(name)) errors.name = "a host with this name exists";
	}
	const address = form.address.trim();
	if (address === "" || /[\s@/]/.test(address) || address.startsWith("-")) errors.address = "an IP address or DNS name (user goes below)";
	const port = Number(form.port.trim() || "22");
	if (!Number.isInteger(port) || port < 1 || port > 65535) errors.port = "1–65535";
	if (form.user.trim() !== "" && !USER.test(form.user.trim())) errors.user = "a remote login name";
	if (form.identityKind !== "none" && form.vaultItem.trim() === "") errors.vaultItem = form.identityKind === "vault" ? "pick or type the vault SSH-key item" : "type the vault login item's name";
	if (form.identityKind === "vault" && form.privilegedUser.trim() !== "" && !USER.test(form.privilegedUser.trim())) errors.privilegedUser = "a remote login name";
	return errors;
}

export function toFields(form: HostForm): HostFields {
	const vault = form.identityKind === "vault";
	return {
		address: form.address.trim(),
		port: Number(form.port.trim() || "22"),
		tier: form.tier,
		identity: hostIdentity(form.identityKind, form.vaultItem.trim()),
		...(form.user.trim() === "" ? {} : { user: form.user.trim() }),
		...(vault && form.privilegedUser.trim() !== "" ? { privilegedUser: form.privilegedUser.trim() } : {}),
		...(vault && form.agentKeyReads ? { agentKeyReads: true } : {}),
		...(form.notes.trim() === "" ? {} : { notes: form.notes.trim() }),
	};
}

/** Editing: a new address or port is a new machine to SSH, so its host key must be scanned and confirmed again. */
export function needsScan(form: HostForm, original: HostInfo | undefined): boolean {
	if (original === undefined) return true;
	const before = formFromHost(original);
	return before.address.trim() !== form.address.trim() || Number(before.port || "22") !== Number(form.port.trim() || "22");
}

export function sourceLabel(provenance: string | undefined): string {
	if (provenance === undefined || provenance === "") return "unknown";
	if (provenance === "owner-ui") return "added here";
	if (provenance === "owner-chat") return "approved in chat";
	const m = /^mcp:([^:]+):(.+)$/.exec(provenance);
	return m ? `from ${m[1]} (${m[2]})` : provenance;
}

export function statusLabel(h: Pick<HostInfo, "status">): string {
	return h.status === "unknown" ? "not connected yet" : h.status;
}

/** A vault item's id (a UUID), which people never read: shown as the kind of item instead. */
const ITEM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function identityLabel(identity: string | undefined): string {
	if (identity === undefined || identity === "none") return "Jeffi key";
	const { kind, item } = parseHostIdentity(identity);
	if (kind === "none") return identity;
	const password = kind === "password";
	if (ITEM_ID.test(item)) return password ? "vault password" : "vault SSH key";
	return `${password ? "vault password" : "vault"}: ${item}`;
}

type VaultItem = HostVaultItemsAckData["items"][number];

/** The vault item a stored identity names (its id, or an exact unique name), if the unlocked vault lists it. */
export function vaultItemFor(value: string, items: readonly VaultItem[]): VaultItem | undefined {
	const byId = items.find((i) => i.id === value);
	if (byId !== undefined) return byId;
	const byName = items.filter((i) => i.name === value);
	return byName.length === 1 ? byName[0] : undefined;
}

/** What the tier field says about the host's tier: calm, with what it means while unclassified. */
export function tierHint(tier: TargetTier): string {
	return tier === "unclassified" ? "unclassified — pick a tier. Until then it is judged as the strictest tier." : "prod asks before every change; lab is the most relaxed";
}
