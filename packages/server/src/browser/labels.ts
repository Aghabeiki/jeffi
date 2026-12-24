/**
 * Guard classes of the browser's actions, as virtual tool names `browser.<action>` (gate.ts evaluates each call under
 * both `browser` and `browser.<action>`). In production they are locked rows of the policy's tools table
 * (src/config/policy.ts).
 *
 * Reading (navigate, snapshot, screenshot, scroll, wait, tabs, downloads) is `read`; acting on a page (click, type,
 * press, select, upload, eval, dialog, vault fills) is `write`, which asks the owner (no host ⇒ the strictest tier).
 */
import type { CommandClass } from "@jeffi/shared/protocol";
import { BROWSER_ACTIONS, WRITE_ACTIONS } from "./tool.ts";

export const BROWSER_TOOL_CLASSES: Readonly<Record<string, CommandClass>> = {
	browser: "read",
	...Object.fromEntries(BROWSER_ACTIONS.map((action) => [`browser.${action}`, WRITE_ACTIONS.has(action) ? "write" : "read"])),
};
