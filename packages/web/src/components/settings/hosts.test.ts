import type { HostInfo, HostScanAckData } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { MockServer } from "../../mock/server.ts";
import { Controller } from "../../state/controller.ts";
import { initialState, reduce } from "../../state/store.ts";
import { emptyForm, formFromHost, identityLabel, needsScan, sourceLabel, tierHint, toFields, validateForm, vaultItemFor, withIdentityKind } from "./hosts-lib.ts";

const host = (extra: Partial<HostInfo> = {}): HostInfo => ({ name: "web-1", target: "ops@10.0.0.5:2222", tier: "prod", tags: [], status: "connected", address: "10.0.0.5", port: 2222, user: "ops", identity: "none", provenance: "owner-ui", ...extra });

describe("Settings → Hosts form", () => {
	it("defaults to tier prod and Jeffi's own key", () => {
		expect(emptyForm()).toMatchObject({ tier: "prod", port: "22", identityKind: "none" });
		expect(toFields({ ...emptyForm(), name: "a", address: " 10.0.0.1 ", user: "ops" })).toEqual({ address: "10.0.0.1", port: 22, tier: "prod", identity: "none", user: "ops" });
	});

	it("validates name, address, port, user and the vault item", () => {
		const bad = validateForm({ ...emptyForm(), name: "bad name", address: "ops@10.0.0.1", port: "70000", user: "-x", identityKind: "vault" }, { create: true, taken: [] });
		expect(Object.keys(bad).sort()).toEqual(["address", "name", "port", "user", "vaultItem"]);
		expect(validateForm({ ...emptyForm(), name: "web-1", address: "10.0.0.1" }, { create: true, taken: ["web-1"] }).name).toMatch(/exists/);
		expect(validateForm({ ...emptyForm(), name: "web-2", address: "10.0.0.1" }, { create: true, taken: ["web-1"] })).toEqual({});
		// Editing does not check the (fixed) name.
		expect(validateForm({ ...emptyForm(), name: "web-1", address: "10.0.0.1" }, { create: false, taken: ["web-1"] })).toEqual({});
	});

	it("round-trips a listed host, and asks for a scan only when address or port change", () => {
		const h = host({ identity: "vault:ssh-infra", privilegedUser: "root", agentKeyReads: true, notes: "front" });
		const form = formFromHost(h);
		expect(form).toMatchObject({ address: "10.0.0.5", port: "2222", user: "ops", identityKind: "vault", vaultItem: "ssh-infra", privilegedUser: "root", agentKeyReads: true, notes: "front" });
		expect(toFields(form)).toEqual({ address: "10.0.0.5", port: 2222, user: "ops", tier: "prod", identity: "vault:ssh-infra", privilegedUser: "root", agentKeyReads: true, notes: "front" });
		expect(needsScan(form, h)).toBe(false);
		expect(needsScan({ ...form, tier: "lab", user: "root" }, h)).toBe(false);
		expect(needsScan({ ...form, port: "22" }, h)).toBe(true);
		expect(needsScan({ ...form, address: "10.0.0.6" }, h)).toBe(true);
		expect(needsScan(form, undefined)).toBe(true);
		// Switching to the server's own key drops the vault-only fields.
		expect(toFields({ ...form, identityKind: "none" })).not.toHaveProperty("privilegedUser");
	});

	it("a host approved with a login's password keeps that identity through the editor", () => {
		const h = host({ identity: "vault-password:box login", provenance: "owner-chat" });
		const form = formFromHost(h);
		expect(form).toMatchObject({ identityKind: "password", vaultItem: "box login" });
		expect(toFields(form)).toMatchObject({ identity: "vault-password:box login" });
		expect(toFields(form)).not.toHaveProperty("privilegedUser");
		expect(validateForm({ ...form, vaultItem: " " }, { create: false, taken: [] })).toMatchObject({ vaultItem: "type the vault login item's name" });
	});

	it("a host approved in chat without a tier stays unclassified through the editor until one is picked", () => {
		const h = host({ tier: "unclassified", provenance: "owner-chat" });
		const form = formFromHost(h);
		expect(form.tier).toBe("unclassified");
		expect(toFields(form).tier).toBe("unclassified");
		expect(toFields({ ...form, tier: "staging" }).tier).toBe("staging");
		expect(tierHint("unclassified")).toMatch(/^unclassified — pick a tier/);
		expect(tierHint("prod")).toMatch(/prod asks before every change/);
	});

	it("finds a stored item by id or by an unambiguous name, and shows an id as the kind of item", () => {
		const items = [
			{ id: "0b6f3a52-1c1e-4a55-9d0a-6f5c1f0d7a01", name: "ssh-infra", kind: "key" as const },
			{ id: "5d2f8c1e-77aa-4b0e-8f21-3c9d4e6a1b02", name: "twin", kind: "key" as const },
			{ id: "9e4a7b33-2d10-4c6f-a1b8-7e5f0c2d3a03", name: "twin", kind: "key" as const },
		];
		expect(vaultItemFor("0b6f3a52-1c1e-4a55-9d0a-6f5c1f0d7a01", items)?.name).toBe("ssh-infra");
		expect(vaultItemFor("ssh-infra", items)?.id).toBe("0b6f3a52-1c1e-4a55-9d0a-6f5c1f0d7a01");
		expect(vaultItemFor("twin", items)).toBeUndefined();
		expect(identityLabel("vault:0b6f3a52-1c1e-4a55-9d0a-6f5c1f0d7a01")).toBe("vault SSH key");
		expect(identityLabel("vault-password:9e4a7b33-2d10-4c6f-a1b8-7e5f0c2d3a03")).toBe("vault password");
	});

	it("labels sources and identities", () => {
		expect(sourceLabel("owner-ui")).toBe("added here");
		expect(sourceLabel("owner-chat")).toBe("approved in chat");
		expect(sourceLabel("mcp:cmdb:dev-7")).toBe("from cmdb (dev-7)");
		expect(identityLabel("none")).toBe("Jeffi key");
		expect(identityLabel("vault:ssh-infra")).toBe("vault: ssh-infra");
		expect(identityLabel("vault-password:box login")).toBe("vault password: box login");
	});

	it("the screen opens from the sidebar on a host, and closes", () => {
		let s = reduce(initialState(), { type: "settings_open", section: "hosts", focus: "web-1" });
		expect(s).toMatchObject({ settings: { section: "hosts" }, hostsFocus: "web-1" });
		s = reduce(s, { type: "settings_close" });
		expect(s.settings).toBeUndefined();
		expect(s.hostsFocus).toBeUndefined();
	});
});

const until = async (cond: () => boolean, ms = 10_000) => {
	for (let t = 0; t < ms && !cond(); t += 25) await new Promise((r) => setTimeout(r, 25));
	if (!cond()) throw new Error("timed out");
};

describe("Settings → Hosts against the in-browser mock", () => {
	it("scan → confirm fingerprint → add; edit tier; remove", async () => {
		const server = new MockServer({});
		const ctl = new Controller({ createSocket: () => server.connect() });
		ctl.start();
		await until(() => ctl.state.hosts.length > 0);
		const fields = { address: "10.0.0.9", port: 22, user: "ops", tier: "lab" as const, identity: "none" };
		expect(await ctl.hostSave("box", fields, { create: true })).toMatchObject({ ok: false });
		const scan = await ctl.hostScan("10.0.0.9", 22, "ops", "box");
		expect(scan.ok).toBe(true);
		const data = (scan as { data: unknown }).data as HostScanAckData;
		expect(await ctl.hostSave("box", fields, { create: true, scanId: data.scanId, fingerprint: "SHA256:wrong" })).toMatchObject({ ok: false });
		expect(await ctl.hostSave("box", fields, { create: true, scanId: data.scanId, fingerprint: data.keys[0]!.fingerprint })).toMatchObject({ ok: true });
		await until(() => ctl.state.hosts.some((h) => h.name === "box"));
		expect(ctl.state.hosts.find((h) => h.name === "box")).toMatchObject({ tier: "lab", provenance: "owner-ui", fingerprints: [data.keys[0]!.fingerprint] });
		expect(await ctl.hostSave("box", { ...fields, tier: "prod" })).toMatchObject({ ok: true });
		await until(() => ctl.state.hosts.find((h) => h.name === "box")?.tier === "prod");
		expect(await ctl.hostRemove("box")).toMatchObject({ ok: true });
		await until(() => !ctl.state.hosts.some((h) => h.name === "box"));
		ctl.stop();
	}, 20_000);

	it("switching between a vault key and a vault password forgets the picked item", () => {
		const form = formFromHost(host({ identity: "vault:6f1c2a" }));
		expect(withIdentityKind(form, "password")).toMatchObject({ identityKind: "password", vaultItem: "" });
		expect(withIdentityKind(form, "vault")).toBe(form);
	});
});
