import type { HostInfo } from "@jeffi/shared/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ControllerContext } from "../hooks.ts";
import { hostLabel } from "../lib/tools.ts";
import { MockServer } from "../mock/server.ts";
import { Controller } from "../state/controller.ts";
import { HostBadge } from "./bits.tsx";

describe("a host's note is its display name", () => {
	it("a note shows; no note, an empty note or a blank note falls back to the name", () => {
		expect(hostLabel({ name: "10.0.0.1", notes: "Router" })).toBe("Router");
		expect(hostLabel({ name: "10.0.0.1" })).toBe("10.0.0.1");
		expect(hostLabel({ name: "10.0.0.1", notes: "" })).toBe("10.0.0.1");
		expect(hostLabel({ name: "10.0.0.1", notes: "  \n  " })).toBe("10.0.0.1");
	});

	it("only the first line shows, trimmed", () => {
		expect(hostLabel({ name: "h", notes: "  Router  \nOpenWrt on the shelf" })).toBe("Router");
	});

	it("a long note is cut to 40 characters with an ellipsis", () => {
		const label = hostLabel({ name: "h", notes: "x".repeat(80) });
		expect(label).toHaveLength(40);
		expect(label.endsWith("…")).toBe(true);
		expect(hostLabel({ name: "h", notes: "y".repeat(40) })).toBe("y".repeat(40));
	});
});

describe("HostBadge shows the label and keeps the name as the key", () => {
	function render(name: string): string {
		const server = new MockServer({});
		const ctl = new Controller({ createSocket: () => server.connect() });
		const hosts: HostInfo[] = [
			{ name: "10.0.0.1", target: "a@10.0.0.1:22", tier: "lab", tags: [], status: "connected", notes: "Router\nsecond line" },
			{ name: "10.0.0.2", target: "a@10.0.0.2:22", tier: "lab", tags: [], status: "connected" },
		];
		ctl.store.dispatch({ type: "frame", frame: { type: "hosts", hosts } });
		return renderToStaticMarkup(createElement(ControllerContext.Provider, { value: ctl }, createElement(HostBadge, { name, tier: "lab" })));
	}

	it("a noted host shows its note, with the real name as the title", () => {
		expect(render("10.0.0.1")).toContain('<span class="host-name" title="10.0.0.1">Router</span>');
	});

	it("an un-noted or unknown host shows the name as before", () => {
		expect(render("10.0.0.2")).toContain('title="10.0.0.2">10.0.0.2</span>');
		expect(render("elsewhere")).toContain('<span class="host-name">elsewhere</span>');
	});
});
