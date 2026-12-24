import type { VaultStatus } from "@jeffi/shared/protocol";
import { describe, expect, it } from "vitest";
import { MockServer } from "../mock/server.ts";
import { Controller } from "./controller.ts";
import { initialState, reduce } from "./store.ts";

const status = (patch: Partial<VaultStatus> = {}): VaultStatus => ({ state: "locked", folders: ["jeffi"], waiting: [], ...patch });

describe("vault state", () => {
	it("a vault frame sets the status and keeps agent.vault in step", () => {
		let s = reduce(initialState(), {
			type: "frame",
			frame: { type: "hello", agent: { name: "a", version: "1", protocol: 1, modelReady: true, vault: "locked" }, hosts: [], conversations: [], rootConversationId: "c1", serverTime: 1 },
		});
		s = reduce(s, { type: "frame", frame: { type: "vault", vault: status({ state: "unlocked", lockAt: 5 }) } });
		expect(s.vault?.state).toBe("unlocked");
		expect(s.agent?.vault).toBe("unlocked");
	});

	it("the dialog flag toggles and is stable when unchanged", () => {
		const s = reduce(initialState(), { type: "vault_dialog", open: true });
		expect(s.vaultDialog).toBe(true);
		expect(reduce(s, { type: "vault_dialog", open: true })).toBe(s);
		expect(reduce(s, { type: "vault_dialog", open: false }).vaultDialog).toBe(false);
	});
});

describe("vault against the in-browser mock", () => {
	const connect = async () => {
		const server = new MockServer({});
		const ctl = new Controller({ createSocket: () => server.connect() });
		ctl.start();
		for (let i = 0; i < 100 && ctl.state.vault === undefined; i++) await new Promise((r) => setTimeout(r, 20));
		return ctl;
	};

	it("wrong password is refused, the right one unlocks, lock locks", async () => {
		const ctl = await connect();
		expect(ctl.state.vault?.state).toBe("locked");
		const bad = await ctl.unlockVault("wrong");
		expect(bad.ok).toBe(false);
		expect(ctl.state.vault?.state).toBe("locked");
		expect((await ctl.unlockVault("anything")).ok).toBe(true);
		expect(ctl.state.vault?.state).toBe("unlocked");
		expect((await ctl.lockVault()).ok).toBe(true);
		expect(ctl.state.vault?.state).toBe("locked");
		expect(ctl.state.agent?.vault).toBe("locked");
		ctl.stop();
	});
});
