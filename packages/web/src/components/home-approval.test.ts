import type { ApprovalRequest, HomeApproval } from "@jeffi/shared/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ControllerContext } from "../hooks.ts";
import { MockServer } from "../mock/server.ts";
import { Controller } from "../state/controller.ts";
import { ApprovalBatchPrompt } from "./ApprovalBatchPrompt.tsx";
import { ApprovalPrompt } from "./ApprovalPrompt.tsx";

const entity_id = Array.from({ length: 30 }, (_, i) => `lock.door_number_${i}`);

function render(home: HomeApproval | undefined): string {
	const approval: ApprovalRequest = {
		id: "a1",
		conversationId: "1",
		callId: "c1",
		tool: "ha_control",
		summary: 'ha_control {"service":"lock.unlock"…',
		arguments: { service: "lock.unlock", entity_id },
		verdict: { action: "ask", class: "destructive", rule: "tool.ha_control.destructive", reason: "the policy's reason" },
		createdAt: Date.now(),
		expiresAt: Date.now() + 600_000,
		...(home === undefined ? {} : { home }),
	};
	const server = new MockServer({});
	const ctl = new Controller({ createSocket: () => server.connect() });
	return renderToStaticMarkup(createElement(ControllerContext.Provider, { value: ctl }, createElement(ApprovalPrompt, { approval, active: false })));
}

describe("approval card of a Home Assistant call", () => {
	it("says the plain line first, names the card with it, and shows the whole call below", () => {
		const html = render({ line: "Unlock Front door (Hallway)", always: "security" });
		const line = /<div id="([^"]+)" class="approval-line"[^>]*>Unlock Front door \(Hallway\)<\/div>/.exec(html);
		expect(line).not.toBeNull();
		expect(html).toContain(`aria-labelledby="${line![1]} `);
		expect(html.indexOf("approval-line")).toBeLessThan(html.indexOf("approval-head"));
		expect(html.indexOf("approval-head")).toBeLessThan(html.indexOf("lock.door_number_29"));
		expect(html).toContain("Always asks");
		expect(html).toContain("Locks, alarms and doors are asked about every time.");
		expect(html).not.toContain("the policy&#x27;s reason");
		expect(html).toContain("tool.ha_control.destructive");
	});

	it("shows a deletion as one, also without a line", () => {
		const html = render({ always: "delete" });
		expect(html).not.toContain("approval-line");
		expect(html).toContain("Deletes");
		expect(html).toContain("Deletions are asked about every time.");
		expect(html).toContain("lock.door_number_29");
	});

	it("says of a message to a phone that each one is asked about", () => {
		const html = render({ line: "Send a notification to the phone “pixel” (notify.mobile_app_pixel)", always: "message" });
		expect(html).toContain("Always asks");
		expect(html).toContain("Messages to phones are asked about every time.");
		expect(html).not.toContain("Locks");
		expect(html).not.toContain("Deletions");
	});

	it("shows a request without the field as before", () => {
		const html = render(undefined);
		expect(html).not.toContain("approval-line");
		expect(html).not.toContain("approval-home");
		expect(html).toContain("destructive");
		expect(html).toContain("the policy&#x27;s reason");
		expect(html).not.toContain("lock.door_number_29");
	});
});

describe("batch card with Home Assistant calls", () => {
	const batch = (home: boolean): string => {
		const approvals: ApprovalRequest[] = Array.from({ length: 6 }, (_, i) => ({
			id: `a${i}`,
			conversationId: "1",
			callId: `c${i}`,
			tool: "ha_control",
			summary: `ha_control light ${i}`,
			arguments: { service: "light.turn_on", entity_id: `light.number_${i}` },
			verdict: { action: "ask", class: "write", rule: "r", reason: "r" },
			createdAt: Date.now(),
			expiresAt: Date.now() + 600_000,
			...(home ? { home: { line: `Turn on Lamp number ${i}` } } : {}),
		}));
		const ctl = new Controller({ createSocket: () => new MockServer({}).connect() });
		return renderToStaticMarkup(createElement(ControllerContext.Provider, { value: ctl }, createElement(ApprovalBatchPrompt, { approvals, active: false })));
	};

	it("shows the line and the call of every row, and folds none away", () => {
		const html = batch(true);
		for (let i = 0; i < 6; i++) {
			expect(html).toContain(`>Turn on Lamp number ${i}</span>`);
			expect(html).toContain(`light.number_${i}&quot;}</code>`);
		}
		expect(html).not.toContain("more calls");
	});

	it("folds other batches as before", () => {
		const html = batch(false);
		expect(html).toContain("+2 more calls");
		expect(html).not.toContain("ha_control light 5");
	});
});
