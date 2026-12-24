import { describe, expect, it } from "vitest";
import { denyTakesNote, fillButton, fillLine, fillTap, fillTone } from "./fill-vault.ts";

describe("Fill from vault button", () => {
	it("is ready on an https page with the vault on", () => {
		expect(fillButton({}, false)).toMatchObject({ label: "Fill from vault", disabled: false, title: expect.stringContaining("approve each fill") });
	});

	it("is off, with the reason as its tooltip, while the vault is off or the page is not https", () => {
		expect(fillButton({ fillUnavailable: "The vault is off. Turn it on in Settings → Vault." }, false)).toEqual({ label: "Fill from vault", disabled: true, busy: false, title: "The vault is off. Turn it on in Settings → Vault." });
	});

	it("waits for approval while the request is out or its card is up, and cannot be pressed twice", () => {
		expect(fillButton({}, true)).toMatchObject({ label: "Waiting for approval…", disabled: true });
		expect(fillButton({ fill: "approval" }, false)).toMatchObject({ label: "Waiting for approval…", disabled: true });
	});

	it("colours the result line by what came of it", () => {
		expect(fillTone("filled")).toBe("ok");
		expect(fillTone("refused")).toBe("warn");
		expect(fillTone("locked")).toBe("warn");
		expect(fillTone("denied")).toBe("");
		expect(fillTone("none")).toBe("");
	});

	it("shows how the last fill ended from the browser state; a local problem wins", () => {
		expect(fillLine({}, null)).toEqual({ text: undefined, tone: "" });
		expect(fillLine({ fillResult: { outcome: "filled", text: "Filled username + password for gitlab.com." } }, null)).toEqual({ text: "Filled username + password for gitlab.com.", tone: "ok" });
		expect(fillLine({ fillResult: { outcome: "none", text: "No saved login for x." } }, null)).toEqual({ text: "No saved login for x.", tone: "" });
		expect(fillLine({ fillResult: { outcome: "filled", text: "ok" } }, "Not connected.")).toEqual({ text: "Not connected.", tone: "warn" });
	});
});

describe("what a tap on the button does", () => {
	it("explains why it is off (no hover needed), jumps to the card while waiting, else asks", () => {
		expect(fillTap({ fillUnavailable: "The vault is off. Turn it on in Settings → Vault." }, false)).toEqual({ kind: "explain", text: "The vault is off. Turn it on in Settings → Vault." });
		expect(fillTap({ fill: "approval" }, false)).toEqual({ kind: "review" });
		expect(fillTap({}, true)).toEqual({ kind: "review" });
		expect(fillTap({}, false)).toEqual({ kind: "ask" });
	});

	it("waiting is busy (full contrast); off is not", () => {
		expect(fillButton({ fill: "approval" }, false)).toMatchObject({ disabled: true, busy: true });
		expect(fillButton({ fillUnavailable: "off" }, false)).toMatchObject({ disabled: true, busy: false });
	});
});

describe("No on a card", () => {
	it("asks what the agent should do instead, but not on the owner's own login fill", () => {
		expect(denyTakesNote(undefined)).toBe(true);
		expect(denyTakesNote("passkey")).toBe(true);
		expect(denyTakesNote("login")).toBe(false);
	});
});
