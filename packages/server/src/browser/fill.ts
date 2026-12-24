/**
 * Type a vault login into the page without the model, transcript, live output, UI or audit ever seeing it.
 * Two callers share this one path: the agent's fill_login / fill_totp (the
 * durable gate has already asked the owner for this one use and waited for the unlocked vault, gate.ts; this runs inside
 * the tool) and the owner's "Fill from vault" in the live view (owner-fill.ts, which asked the owner itself).
 *
 * - The field and its frame are found by CDP in an isolated world (page scripts cannot fake or intercept the lookup);
 *   the origin is the frame's URL as CDP reports it, never a URL from the model or the page.
 * - The vault item must be saved for that origin (Bitwarden URI rules, vault/logins.ts), and the page must be https (or http
 *   that the owner approved on a card saying it is not encrypted, fillableOrigin): a page that talked the model into "fill prod-admin here" gets nothing.
 * - Values go to the page with Input.insertText only; they are added to the vault mask first, so anything that echoes
 *   them back (snapshot, eval, console) is masked as `***`. The username is not masked (it is not a secret and is shown
 *   on the page anyway). The password and TOTP secret and code are.
 * - Afterwards the document is fenced: eval is refused until it navigates away.
 */
import type { VaultService } from "../vault/service.ts";
import { fillableOrigin, loginFitsOrigin } from "../vault/logins.ts";
import { BrowserRefusal } from "./actions.ts";
import { type BrowserSession } from "./session.ts";
import { attachTarget } from "./cdp.ts";
import type { Tab } from "./tabs.ts";
import { backendIdOf } from "./snapshot.ts";
import { parseTotp, totpCode } from "./totp.ts";

/** How long a filled one-time code stays masked. */
const CODE_MASK_MS = 120_000;

type Frame = { id: string; url: string; loaderId: string };

/** Every <input> under `root`, open shadow roots included (Home Assistant's own login form is built from them). */
const DEEP = `const deep = root => { const out = []; const walk = n => { for (const e of n.querySelectorAll('*')) { if (e instanceof HTMLInputElement) out.push(e); if (e.shadowRoot) walk(e.shadowRoot); } }; walk(root); return out; };
const visible = e => !e.disabled && !e.readOnly && e.getClientRects().length > 0;
const isCode = e => e.autocomplete === 'one-time-code' || (e.type !== 'password' && /otp|totp|2fa|one.?time|(^|[^a-z])code/i.test(e.name + ' ' + e.id));`;

/**
 * The login field of the page: the focused input when its own form has a login field (a password, or a code on a code
 * page); otherwise (an autofocused search box, a cookie banner) the first visible password / code input.
 */
const FIND = (codeOnly: boolean) => `(() => {
	${DEEP}
	const wanted = e => ${codeOnly ? "isCode(e)" : "e.type === 'password'"};
	let a = document.activeElement;
	while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
	if (a instanceof HTMLInputElement && visible(a) && (wanted(a) || (a.form && deep(a.form).some(e => visible(e) && wanted(e))))) return a;
	return deep(document).find(e => visible(e) && wanted(e)) || null;
})()`;

const GROUP = (codeOnly: boolean) => `function(){
	${DEEP}
	if (!(this instanceof HTMLInputElement)) return { error: 'field' };
	const inputs = deep(this.form || this.ownerDocument).filter(visible);
	if (this.autocomplete === 'new-password' || (!${codeOnly} && inputs.some(e => e.autocomplete === 'new-password'))) return { error: 'new-password' };
	const code = isCode(this) ? this : inputs.find(isCode);
	const password = this.type === 'password' && this !== code ? this : inputs.find(e => e.type === 'password' && e !== code);
	const username = inputs.find(e => e.autocomplete === 'username') || inputs.find(e => e.type === 'email') || inputs.find(e => (e.type === 'text' || e.type === '') && e !== password && e !== code);
	if (${codeOnly} ? !code : !password) return { error: 'missing' };
	return { username, password, code };
}`;

/** Right before typing: still a focused, enabled, writable input of the expected kind, and not a new-password field. */
const STILL_FIELD = `function(isPassword){
	// Focused in its own root and every shadow host above it. Not document.hasFocus(): it is false in the headed browser container.
	const focused = e => { for (;;) { const r = e.getRootNode(); if (r.activeElement !== e) return false; if (!r.host) return true; e = r.host; } };
	return this instanceof HTMLInputElement && this.isConnected && !this.disabled && !this.readOnly && this.autocomplete !== 'new-password'
		&& (isPassword ? this.type === 'password' : this.type !== 'password') && focused(this);
}`;

/**
 * How a card names the page a login goes into: the form's own site, and the page that embeds it when that is another
 * site (a Google sign-in frame inside shop.com). The one owner of this text, for the agent's card and the owner's.
 */
export function fillSiteText(form: string, top: string | undefined): string {
	return top === undefined || top === form ? form : `${form}, inside ${top}`;
}

/** What a fill needs of the browser: the current tab, the CDP connection, the fence and the page settling. */
export type FillSession = Pick<BrowserSession, "tab" | "conn" | "armFence" | "settle">;

export interface LocateOptions {
	session: FillSession;
	/** An element ref from a snapshot, for a form the page's focus and password field do not single out. */
	ref?: string;
	codeOnly: boolean;
}

/** A login form found by CDP: where it is, its origin (the frame's, as the browser reports it) and its field handles. */
export interface LoginForm {
	tab: Tab;
	frame: Frame;
	/** The CDP session of the frame's process: the tab's own, or one of a cross-origin iframe. */
	sessionId: string;
	origin: string;
	/** The frame's full URL as CDP reports it (path and query count for Bitwarden's starts-with, exact and regex rules). */
	url: string;
	codeOnly: boolean;
	field: (kind: "username" | "password" | "code") => string | undefined;
	/** Let go of the iframe session this form was found in (call once the fill is over or given up). */
	release: () => Promise<void>;
}

export interface FillOptions extends LocateOptions {
	vault: Pick<VaultService, "login" | "mask">;
	item: string;
	submit: boolean;
	/** The origin of the form the card named (fillSiteText): a form found anywhere else is refused. Absent: no card (tests). */
	approvedOrigin?: string;
	/** The origin of an http page the owner approved on a card that said it is not encrypted (fillableOrigin); https needs none. */
	approvedPlainHttp?: string;
	now?: () => number;
	/** The owner asked for this fill from the live view and watches it: the live view stays open (fence.ts). */
	viewable?: boolean;
}

export interface FillResult {
	text: string;
	origin: string;
	/** Which values went in: "username", "password", "one-time code". */
	filled: string[];
}

async function framesOf(session: FillSession, sessionId: string): Promise<Frame[]> {
	const frames: Frame[] = [];
	const { frameTree } = await session.conn.send("Page.getFrameTree", {}, sessionId);
	const walk = (node: { frame?: Frame; childFrames?: unknown[] }) => {
		if (node.frame) frames.push(node.frame);
		for (const child of (node.childFrames ?? []) as { frame?: Frame }[]) walk(child);
	};
	walk(frameTree);
	return frames;
}

/** The tab's own session and one for each cross-origin iframe (an out-of-process frame has a target and session of its own). */
async function frameSessions(session: FillSession, tab: Tab): Promise<{ sessionId: string; own: boolean }[]> {
	const sessions = [{ sessionId: tab.sessionId, own: false }];
	try {
		const { targetInfos } = await session.conn.send("Target.getTargets");
		const allowed = new Set<string>([tab.targetId]);
		for (let changed = true; changed; ) {
			changed = false;
			for (const t of (targetInfos ?? []) as { type?: string; targetId: string; parentId?: string }[]) {
				if (t.type !== "iframe" || t.parentId === undefined || !allowed.has(t.parentId) || allowed.has(t.targetId)) continue;
				allowed.add(t.targetId);
				changed = true;
				const attached = await attachTarget(session.conn, t.targetId).catch(() => undefined);
				if (attached !== undefined) sessions.push({ sessionId: attached, own: true });
			}
		}
	} catch {
		// No target list: the tab's own frames only.
	}
	return sessions;
}

/**
 * Find the login form (or its one-time-code field) on the current tab, and the origin it lives on. Every frame is looked
 * at, cross-origin iframes included, and the one holding the focus wins. The origin is the frame's URL as CDP reports
 * it, never one from the model or the page. Whether the origin may be typed into is decided right before typing (typeLogin).
 */
export async function locateLoginForm(options: LocateOptions): Promise<LoginForm> {
	const { session } = options;
	const tab = session.tab();
	const conn = session.conn;
	const sessions = await frameSessions(session, tab);
	const detach = async (keep?: string) => {
		for (const s of sessions) if (s.own && s.sessionId !== keep) await conn.send("Target.detachFromTarget", { sessionId: s.sessionId }).catch(() => undefined);
	};
	try {
		const backendNodeId = options.ref === undefined ? undefined : backendIdOf(options.ref);
		if (options.ref !== undefined && backendNodeId === undefined) throw new BrowserRefusal(`"${options.ref}" is not an element ref; take a snapshot first`);

		type Found = { frame: Frame; sessionId: string; anchor: string; focused: boolean };
		const found: Found[] = [];
		for (const { sessionId } of sessions) {
			let frames: Frame[];
			try {
				frames = await framesOf(session, sessionId);
			} catch {
				continue;
			}
			for (const frame of frames) {
				try {
					const { executionContextId: contextId } = await conn.send("Page.createIsolatedWorld", { frameId: frame.id, worldName: "jeffi-vault" }, sessionId);
					let objectId: string | undefined;
					if (backendNodeId !== undefined) objectId = (await conn.send("DOM.resolveNode", { backendNodeId, executionContextId: contextId }, sessionId)).object?.objectId;
					else objectId = (await conn.send("Runtime.evaluate", { expression: FIND(options.codeOnly), contextId }, sessionId)).result?.objectId;
					if (objectId === undefined) continue;
					const here = await conn.send("Runtime.callFunctionOn", { objectId, returnByValue: true, functionDeclaration: "function(){ return this instanceof HTMLInputElement && this.ownerDocument === document ? { focused: this.getRootNode().activeElement === this } : null }" }, sessionId);
					if (here.result?.value !== null && typeof here.result?.value === "object") found.push({ frame, sessionId, anchor: objectId, focused: here.result.value.focused === true });
				} catch {
					// A frame that cannot be reached through this session: no secret goes there.
				}
			}
		}
		const chosen = found.find((f) => f.focused) ?? found[0];
		if (chosen === undefined) throw new BrowserRefusal(options.codeOnly ? "no one-time-code field found on the page (pass its ref from a fresh snapshot)" : "no password field found on the page (pass the password field's ref from a fresh snapshot)");
		let origin: string;
		try {
			origin = new URL(chosen.frame.url).origin;
		} catch {
			throw new BrowserRefusal("the login field's frame has no origin");
		}

		const group = await conn.send("Runtime.callFunctionOn", { objectId: chosen.anchor, functionDeclaration: GROUP(options.codeOnly) }, chosen.sessionId);
		const properties: { name: string; value?: { value?: unknown; objectId?: string } }[] = (await conn.send("Runtime.getProperties", { objectId: group.result?.objectId, ownProperties: true }, chosen.sessionId)).result ?? [];
		const error = properties.find((p) => p.name === "error")?.value?.value;
		if (error === "new-password") throw new BrowserRefusal("this is a new-password (sign-up or change) form; fill_login only fills existing logins");
		if (error !== undefined) throw new BrowserRefusal(options.codeOnly ? "no one-time-code field found" : "no password field found next to that field");
		await detach(chosen.sessionId);
		return { tab, frame: chosen.frame, sessionId: chosen.sessionId, origin, url: chosen.frame.url, codeOnly: options.codeOnly, field: (kind) => properties.find((p) => p.name === kind)?.value?.objectId, release: () => detach() };
	} catch (error) {
		await detach();
		throw error;
	}
}

/**
 * Type a vault login into a located form: the one fill path of the agent's `fill_login`/`fill_totp` and the owner's
 * "Fill from vault". The item must be saved for the form's origin; values go in with Input.insertText only, into fields
 * that took focus in the same document the form was found in.
 */
export async function fillLoginForm(form: LoginForm, options: Pick<FillOptions, "session" | "vault" | "item" | "submit" | "approvedOrigin" | "approvedPlainHttp" | "now" | "viewable">): Promise<FillResult> {
	try {
		return await typeLogin(form, options);
	} finally {
		await form.release();
	}
}

async function typeLogin(form: LoginForm, options: Pick<FillOptions, "session" | "vault" | "item" | "submit" | "approvedOrigin" | "approvedPlainHttp" | "now" | "viewable">): Promise<FillResult> {
	const { session, vault } = options;
	const { tab, origin } = form;
	const conn = session.conn;
	// The card named one form; the one found now must be that one (the page may have moved a frame in since).
	if (options.approvedOrigin !== undefined && origin !== options.approvedOrigin) {
		throw new BrowserRefusal(`the login form is now on ${origin}, not ${options.approvedOrigin} that was approved; nothing was filled. Take a snapshot and try again.`);
	}
	const notFillable = fillableOrigin(origin, options.approvedPlainHttp);
	if (notFillable !== undefined) throw new BrowserRefusal(notFillable);
	const login = await vault.login(options.item);
	if (!loginFitsOrigin(login.uris, form.url)) {
		throw new BrowserRefusal(`vault item "${login.name}" is not saved for ${origin}; nothing was filled. Add ${origin} to the item's URIs in Bitwarden if this is the right site.`);
	}
	const sameDocument = async (): Promise<boolean> => {
		const frame = (await framesOf(session, form.sessionId)).find((f) => f.id === form.frame.id);
		return frame !== undefined && frame.loaderId === form.frame.loaderId && new URL(frame.url).origin === origin;
	};
	const filled: string[] = [];
	const fill = async (objectId: string | undefined, value: string, what: string) => {
		if (objectId === undefined) return;
		if (!(await sameDocument())) throw new BrowserRefusal("the page changed while filling; nothing more was filled. Take a snapshot and try again.");
		const focused = await conn.send("Runtime.callFunctionOn", { objectId, returnByValue: true, functionDeclaration: "function(){ this.focus(); if (typeof this.select === 'function') this.select(); return this.getRootNode().activeElement === this }" }, form.sessionId);
		if (focused.result?.value !== true) throw new BrowserRefusal(`the ${what} field did not take focus; nothing more was filled`);
		// A frame of its own (a same-site iframe shares the tab's session): the outer page's replaceState cannot end the fence.
		session.armFence(tab, options.viewable === true, form.frame.id !== tab.frameId);
		// The page had time to change the field while the owner decided: check it is still what it was found as, right before typing.
		const ok = await conn.send("Runtime.callFunctionOn", { objectId, returnByValue: true, arguments: [{ value: what === "password" }], functionDeclaration: STILL_FIELD }, form.sessionId);
		if (ok.result?.value !== true) throw new BrowserRefusal(`the ${what} field changed (type, read-only, or a new-password field); nothing more was filled`);
		await conn.send("Input.insertText", { text: value }, form.sessionId);
		await conn.send("Runtime.callFunctionOn", { objectId, functionDeclaration: "function(){ this.dispatchEvent(new Event('change', { bubbles: true })); }" }, form.sessionId);
		filled.push(what);
	};
	try {
		if (!form.codeOnly) {
			if (login.username !== undefined) await fill(form.field("username"), login.username, "username");
			await fill(form.field("password"), login.password, "password");
		}
		const codeField = form.field("code");
		if (form.codeOnly && codeField === undefined) throw new BrowserRefusal("no one-time-code field found");
		if (codeField !== undefined && (form.codeOnly || login.totp !== undefined)) {
			if (login.totp === undefined) throw new BrowserRefusal(`vault item "${login.name}" has no TOTP secret`);
			let code: string;
			try {
				code = totpCode(parseTotp(login.totp), (options.now ?? Date.now)());
			} catch (error) {
				throw new BrowserRefusal(`vault item "${login.name}": ${(error as Error).message}`);
			}
			// Masked while the code is live (it is plain digits on a page for a minute or two), not for the daemon's lifetime.
			const release = vault.mask.lease([code]);
			setTimeout(release, CODE_MASK_MS).unref?.();
			await fill(codeField, code, "one-time code");
		}
		if (options.submit && filled.length > 0) {
			// Enter goes to the frame that was filled (a cross-origin iframe has a session of its own), and only while it is still that document.
			if (!(await sameDocument())) throw new BrowserRefusal("the page changed while filling; the form was not submitted. Take a snapshot and try again.");
			await submit(session, tab, form.sessionId);
		}
	} catch (error) {
		if (error instanceof BrowserRefusal) throw error;
		// Never the protocol's error text: it could carry a value.
		throw new BrowserRefusal(`could not fill the login safely${filled.length ? ` (filled: ${filled.join(", ")})` : ""}`);
	}
	return { text: `Filled ${filled.join(" and ") || "nothing"} of vault item "${login.name}" into ${origin}${options.submit ? " and submitted the form" : ""}. The values are not shown to you.`, origin, filled };
}

/** The agent's `fill_login` / `fill_totp`: find the form, then fill the named item into it. */
export async function fillLogin(options: FillOptions): Promise<FillResult> {
	return fillLoginForm(await locateLoginForm(options), options);
}

async function submit(session: FillSession, tab: Tab, sessionId: string): Promise<void> {
	await session.conn.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 }, sessionId);
	await session.conn.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, sessionId);
	await session.settle(tab);
}
