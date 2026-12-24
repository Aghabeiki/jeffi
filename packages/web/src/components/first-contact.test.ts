import type { ApprovalRequest, FirstContactApproval } from "@jeffi/shared/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ControllerContext } from "../hooks.ts";
import { MockServer } from "../mock/server.ts";
import { Controller } from "../state/controller.ts";
import { ApprovalPrompt } from "./ApprovalPrompt.tsx";

const card = (extra: Partial<FirstContactApproval> = {}): FirstContactApproval => ({
	target: "root@192.168.1.2:22",
	user: "root",
	address: "192.168.1.2",
	port: 22,
	tier: "unclassified",
	keys: [{ keyType: "ED25519", fingerprint: "SHA256:abc" } as FirstContactApproval["keys"][number]],
	keyKnown: false,
	credentials: [{ id: "vault-key:k1", label: 'vault SSH key "ssh-home-infra" (named by the agent)' }, { id: "agent-key", label: "Jeffi's own SSH key" }],
	...extra,
});

const request = (first: FirstContactApproval): ApprovalRequest =>
	({
		id: "a1",
		conversationId: "1",
		callId: "c1",
		tool: "bash",
		host: first.target,
		tier: first.tier,
		summary: "uname -a",
		arguments: {},
		verdict: { action: "ask", class: "read", rule: "host.first_contact", reason: "first contact" },
		createdAt: Date.now(),
		expiresAt: Date.now() + 600_000,
		firstContact: first,
	}) as unknown as ApprovalRequest;

function render(first: FirstContactApproval): string {
	const server = new MockServer({});
	const ctl = new Controller({ createSocket: () => server.connect() });
	return renderToStaticMarkup(createElement(ControllerContext.Provider, { value: ctl }, createElement(ApprovalPrompt, { approval: request(first), active: false })));
}

describe("first-contact card: title and target", () => {
	it("shows the target and the title", () => {
		expect(render(card())).toContain('data-testid="first-contact-target">root@192.168.1.2:22</code>');
		expect(render(card())).toContain("First contact");
	});

	it("Yes is enabled on a first-contact card", () => {
		expect(render(card())).not.toMatch(/<button[^>]*class="choice choice-allow_once[^"]*"[^>]*disabled=""/);
	});
});

describe("first-contact card: credential named by the agent", () => {
	it("shows 'credential: <item> (named by the agent)' beside the fingerprints", () => {
		const html = render(card({ agentCredential: "ssh-home-infra" }));
		expect(html).toMatch(/data-testid="first-contact-agent-credential">credential: <code>ssh-home-infra<\/code> <span class="dim">\(named by the agent\)<\/span>/);
		expect(html).toContain("SHA256:abc");
		expect(html).toContain('vault SSH key &quot;ssh-home-infra&quot; (named by the agent)');
	});

	it("no credential line when the agent named none", () => {
		expect(render(card())).not.toContain("first-contact-agent-credential");
	});
});
