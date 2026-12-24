/**
 * What the agent does to a page over CDP: find an element's box, click, focus, press keys, pick an option, hand a file to
 * an input, start a download, run a script. Each takes the connection and the tab it acts on and holds no session state
 * (the fence, the owner's control, settling and the current tab belong to src/browser/session.ts, which calls these).
 */
import { type CdpConnection, type CdpError } from "./cdp.ts";
import { parseKeyCombo } from "./keys.ts";
import { backendIdOf } from "./snapshot.ts";
import type { Tab } from "./tabs.ts";

/** A refusal the model should read as-is (bad URL, bad ref, no such tab). */
export class BrowserRefusal extends Error {
	override name = "BrowserRefusal";
}

/** A fresh isolated JavaScript world in the tab's main frame (page scripts cannot see or patch it). */
export async function isolatedWorld(conn: CdpConnection, tab: Tab): Promise<number> {
	const { frameTree } = await conn.send("Page.getFrameTree", {}, tab.sessionId);
	const { executionContextId } = await conn.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "jeffi" }, tab.sessionId);
	return executionContextId;
}

function backendId(ref: string): number {
	const id = backendIdOf(ref);
	if (id === undefined) throw new BrowserRefusal(`"${ref}" is not an element ref; take a snapshot and use a ref like e42`);
	return id;
}

/** The middle of an element's box, scrolled into view. */
export async function centerOf(conn: CdpConnection, tab: Tab, ref: string): Promise<{ x: number; y: number }> {
	const backendNodeId = backendId(ref);
	try {
		await conn.send("DOM.scrollIntoViewIfNeeded", { backendNodeId }, tab.sessionId);
		const { quads } = await conn.send("DOM.getContentQuads", { backendNodeId }, tab.sessionId);
		const quad = (quads as number[][] | undefined)?.find((q) => q.length >= 8);
		if (quad === undefined) throw new BrowserRefusal(`${ref} is not visible (no box); take a fresh snapshot`);
		return { x: (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4, y: (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4 };
	} catch (error) {
		if (error instanceof BrowserRefusal) throw error;
		throw new BrowserRefusal(`${ref} is not on the page any more; take a fresh snapshot`);
	}
}

export async function clickAt(conn: CdpConnection, tab: Tab, x: number, y: number): Promise<void> {
	await conn.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, tab.sessionId);
	await conn.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, tab.sessionId);
	await conn.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, tab.sessionId);
}

/** Focus an element, and select its text when `select`. */
export async function focusElement(conn: CdpConnection, tab: Tab, ref: string, select: boolean): Promise<void> {
	const backendNodeId = backendId(ref);
	try {
		await conn.send("DOM.scrollIntoViewIfNeeded", { backendNodeId }, tab.sessionId).catch(() => undefined);
		await conn.send("DOM.focus", { backendNodeId }, tab.sessionId);
		if (select) {
			const { object } = await conn.send("DOM.resolveNode", { backendNodeId, executionContextId: await isolatedWorld(conn, tab) }, tab.sessionId);
			await conn.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: "function(){ if (typeof this.select === 'function') this.select(); }" }, tab.sessionId);
		}
	} catch {
		throw new BrowserRefusal(`${ref} cannot take input (not on the page or not focusable); take a fresh snapshot`);
	}
}

/** One key or key combination, down and up. */
export async function pressKey(conn: CdpConnection, tab: Tab, combo: string): Promise<void> {
	const key = parseKeyCombo(combo);
	if (typeof key === "string") throw new BrowserRefusal(key);
	await conn.send("Input.dispatchKeyEvent", { type: key.event.text ? "keyDown" : "rawKeyDown", modifiers: key.modifiers, ...key.event }, tab.sessionId);
	await conn.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers: key.modifiers, ...key.event, text: undefined }, tab.sessionId);
}

/** Choose an option of a <select> by value or label; the label chosen. */
export async function selectOption(conn: CdpConnection, tab: Tab, ref: string, value: string): Promise<string> {
	const backendNodeId = backendId(ref);
	let objectId: string;
	try {
		({ object: { objectId } } = await conn.send("DOM.resolveNode", { backendNodeId }, tab.sessionId));
	} catch {
		throw new BrowserRefusal(`${ref} is not on the page any more; take a fresh snapshot`);
	}
	const result = await conn.send(
		"Runtime.callFunctionOn",
		{
			objectId,
			returnByValue: true,
			arguments: [{ value }],
			functionDeclaration: `function(wanted){
				if (!(this instanceof HTMLSelectElement)) return { error: "not a <select> element" };
				const options = [...this.options];
				const option = options.find(o => o.value === wanted) || options.find(o => o.label.trim() === wanted.trim()) || options.find(o => o.label.trim().toLowerCase() === wanted.trim().toLowerCase());
				if (!option) return { error: "no option " + JSON.stringify(wanted) + "; options: " + options.map(o => o.label.trim()).slice(0, 30).join(" | ") };
				this.value = option.value;
				option.selected = true;
				this.dispatchEvent(new Event("input", { bubbles: true }));
				this.dispatchEvent(new Event("change", { bubbles: true }));
				return { label: option.label.trim() };
			}`,
		},
		tab.sessionId,
	);
	const picked = result.result?.value as { error?: string; label?: string } | undefined;
	if (picked?.error !== undefined) throw new BrowserRefusal(picked.error);
	return picked?.label ?? value;
}

/** Give a file input a file of the session's files directory. */
export async function setInputFile(conn: CdpConnection, tab: Tab, ref: string, file: string): Promise<void> {
	const backendNodeId = backendId(ref);
	try {
		await conn.send("DOM.setFileInputFiles", { files: [file], backendNodeId }, tab.sessionId);
	} catch (error) {
		throw new BrowserRefusal(`${ref} did not take the file (${(error as CdpError).message.replace(/^DOM\.setFileInputFiles: /, "")}); it must be an <input type=file>`);
	}
}

/** Click an `<a download>` for `url` in an isolated world: the page's own scripts cannot see or redirect it. */
export async function clickDownloadLink(conn: CdpConnection, tab: Tab, url: string): Promise<void> {
	const world = await isolatedWorld(conn, tab);
	await conn.send(
		"Runtime.evaluate",
		{ contextId: world, expression: `(() => { const a = document.createElement("a"); a.href = ${JSON.stringify(url)}; a.download = ""; (document.body || document.documentElement).appendChild(a); a.click(); a.remove(); return true; })()`, userGesture: true },
		tab.sessionId,
	);
}

/** Run a script in the page and say what it returned. */
export async function evaluateIn(conn: CdpConnection, tab: Tab, expression: string, timeoutMs: number): Promise<string> {
	const result = await conn.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, timeout: timeoutMs, userGesture: true }, tab.sessionId, timeoutMs + 5_000);
	if (result.exceptionDetails !== undefined) {
		throw new BrowserRefusal(`the script threw: ${String(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "error").slice(0, 2000)}`);
	}
	const value = result.result?.value;
	if (value === undefined) return result.result?.type === "undefined" ? "undefined" : String(result.result?.description ?? result.result?.type ?? "");
	return typeof value === "string" ? value : JSON.stringify(value, null, 1);
}

/** Whether the page text includes `text` (in an isolated world). */
export async function pageHasText(conn: CdpConnection, tab: Tab, world: number, text: string): Promise<boolean> {
	const r = await conn.send("Runtime.evaluate", { expression: `(document.body ? document.body.innerText : "").includes(${JSON.stringify(text)})`, contextId: world, returnByValue: true }, tab.sessionId).catch(() => undefined);
	return r?.result?.value === true;
}
