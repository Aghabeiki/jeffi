/** The rendered "Fill from vault" button and its card: what the owner sees in each state. */
import type { ApprovalRequest, BrowserSessionInfo } from "@jeffi/shared/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ControllerContext } from "../../hooks.ts";
import { ShellContext } from "../shell-context.ts";
import { MockServer } from "../../mock/server.ts";
import { Controller } from "../../state/controller.ts";
import { ApprovalPrompt } from "../ApprovalPrompt.tsx";
import { FillFromVault, PasskeyNote } from "./LiveNotes.tsx";

const session = (extra: Partial<BrowserSessionInfo> = {}): BrowserSessionInfo => ({ conversationId: "1", ...extra }) as BrowserSessionInfo;
const shell = { reveal: () => undefined, startTour: () => undefined, openSetup: () => undefined, showApproval: (_conversationId?: string) => undefined, setLiveCollapse: () => () => undefined };
const withController = (child: ReturnType<typeof createElement>) => createElement(ShellContext.Provider, { value: shell }, createElement(ControllerContext.Provider, { value: new Controller({ createSocket: () => new MockServer({}).connect() }) }, child));
const render = (s: BrowserSessionInfo, fullscreen = false) => renderToStaticMarkup(withController(createElement(FillFromVault, { session: s, fullscreen, onLeave: async () => undefined, onShowCard: async () => undefined })));

describe("<FillFromVault>", () => {
	it("ready: an enabled, labelled button with the hint", () => {
		const html = render(session());
		expect(html).toContain('data-testid="live-fill-vault"');
		expect(html).toContain("Fill from vault");
		expect(html).toContain('aria-disabled="false"');
		expect(html).not.toContain("live-fill-waiting");
	});

	it("off: aria-disabled (not disabled, so a tap can explain), the reason is in the title", () => {
		const html = render(session({ fillUnavailable: "The vault is off. Turn it on in Settings → Vault." }));
		expect(html).toContain('aria-disabled="true"');
		expect(html).not.toMatch(/<button[^>]* disabled/);
		expect(html).toContain('title="The vault is off. Turn it on in Settings → Vault."');
		expect(html).not.toContain('aria-busy="true"');
	});

	it("waiting for the card: busy button, and a line that says where the card is with a way to it", () => {
		const html = render(session({ fill: "approval" }));
		expect(html).toContain('aria-busy="true"');
		expect(html).toContain("Waiting for approval…");
		expect(html).toContain("Waiting for approval in the chat…");
		expect(html).toContain("Show the card");
		expect(render(session({ fill: "approval" }), true)).toContain("Back to the chat");
	});

	it("shows how the last fill ended", () => {
		const html = render(session({ fillResult: { outcome: "filled", text: "Filled username + password for gitlab.com." } }));
		expect(html).toContain('data-testid="live-fill-result"');
		expect(html).toContain("Filled username + password for gitlab.com.");
	});
});

describe("the owner's login card", () => {
	const card = {
		id: "a1",
		conversationId: "1",
		callId: "c1",
		tool: "browser.fill",
		summary: "Fill a saved login into gitlab.com",
		arguments: {},
		verdict: { action: "ask", class: "write", rule: "browser.fill", reason: "r" },
		createdAt: Date.now(),
		expiresAt: Date.now() + 600_000,
		vault: { action: "login", text: "Pick the saved login to fill into gitlab.com.", items: [], perUse: true, choices: [{ id: "0", label: "me@x.com — Work" }, { id: "1", label: "me@x.com — Personal" }] },
	} as unknown as ApprovalRequest;
	const html = renderToStaticMarkup(withController(createElement(ApprovalPrompt, { approval: card, active: false })));

	it("tells repeated user names apart and offers a plain yes / no", () => {
		expect(html).toContain('data-vault-action="login"');
		expect(html).toContain("me@x.com — Work");
		expect(html).toContain("me@x.com — Personal");
		expect(html).toContain("Yes, fill this login, this once");
		expect(html).toContain("No, don&#x27;t fill");
	});
});

describe("<PasskeyNote>", () => {
	const note = (fullscreen: boolean, onShowCard?: () => Promise<void>) => renderToStaticMarkup(createElement(PasskeyNote, { state: "approval", fullscreen, onLeave: async () => undefined, onShowCard, onUnlock: () => undefined }));
	it("offers the card while watching (not full screen), 'Back to the chat' in full screen, nothing without a way", () => {
		expect(note(false, async () => undefined)).toContain("Show the card");
		expect(note(true, async () => undefined)).toContain("Back to the chat");
		expect(note(false)).not.toContain("live-passkey-review");
	});
});
