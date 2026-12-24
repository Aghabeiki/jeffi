/**
 * The browser's part of the durable approval gate (wired as its `browser` option):
 *
 * - Per action, not per tool: the call is also evaluated as the virtual tool `browser.<action>` (labels.ts), so
 *   each action has its own class (locked rows of the policy tools table: the server decides them, not the owner). The
 *   stricter of the `browser` and `browser.<action>` verdicts wins.
 * - Interacting (click, type, ...) is `write`: no host ⇒ the strictest tier ⇒ the owner is asked. The approval's scope
 *   is the conversation's current page origin, derived here from the live browser (never from the arguments), so
 *   "don't ask again" means "interact with <origin>" for the gate's standing-grant period, through the gate's own
 *   grant mechanism (the scope takes the place of the host). The tool refuses to act if the page moved to another
 *   origin between the approval and the action.
 * - fill_login / fill_totp use a vault secret: asked per use (no standing grant), wait for the unlocked vault.
 * - Unattended runs (read-only sub-agents) get no browser at all, unless
 *   `browser.allowUnattended` (then reads only: policy refuses writes unattended).
 */
import type { GuardVerdict, VaultApproval } from "@jeffi/shared/protocol";
import type { JsonObject } from "@earendil-works/pi-durable";
import type { GuardInput, Origin } from "../guard/types.ts";
import { notEncryptedNotice } from "../vault/logins.ts";
import { fillSiteText, type LocateOptions, locateLoginForm, type LoginForm } from "./fill.ts";
import type { BrowserManager } from "./manager.ts";
import { BrowserRefusal } from "./actions.ts";
import { FILL_ACTIONS, scopeFor, WRITE_ACTIONS } from "./tool.ts";

const RANK = { allow: 0, ask: 1, deny: 2 } as const;

function stricter(a: GuardVerdict, b: GuardVerdict): GuardVerdict {
	return RANK[b.action] > RANK[a.action] ? b : a;
}

export interface BrowserGateResult {
	verdict: GuardVerdict;
	/** Standing grants match this instead of a host (`browser <origin>`); memoized as `jeffi.approval.scope`. */
	scope?: string;
	/** Shown on the approval prompt for browser write actions. */
	browser?: { action: string; origin: string; target?: string };
	/** Present for `fill_login` / `fill_totp`: per-use vault approval + wait for unlocked vault. */
	vaultDetail?: VaultApproval;
	perUse?: boolean;
	needsVaultUnlock?: boolean;
}

export type BrowserGate = (input: {
	args: JsonObject;
	verdict: GuardVerdict;
	origin: Origin;
	conversationId: string;
	evaluate: (extra: Partial<GuardInput>) => GuardVerdict;
}) => Promise<BrowserGateResult>;

export function createBrowserGate(manager: BrowserManager, options: { vault: boolean | (() => boolean); locate?: (options: LocateOptions) => Promise<LoginForm> }): BrowserGate {
	const locate = options.locate ?? locateLoginForm;
	return async (input) => {
		const action = typeof input.args.action === "string" ? input.args.action : "";
		if (input.origin === "unattended" && !manager.config.allowUnattended) {
			return {
				verdict: {
					action: "deny",
					class: input.verdict.class,
					rule: "browser.unattended",
					reason: "The browser is not available to unattended runs.",
					hint: "Report what should be checked in the browser to the owner instead.",
				},
			};
		}
		const own = input.evaluate({ tool: `browser.${action}` });
		let verdict = stricter(input.verdict, own);
		verdict = { ...verdict, class: RANK[own.action] >= RANK[input.verdict.action] ? own.class : input.verdict.class };
		if (!WRITE_ACTIONS.has(action) || verdict.action === "deny") return { verdict };
		// Interacting with a page: the scope is the live page's origin.
		const session = manager.get(input.conversationId);
		const origin = session?.origin();
		if (session === undefined || origin === undefined) {
			return {
				verdict: { action: "deny", class: verdict.class, rule: "browser.no-session", reason: "No browser is running in this conversation (a restart ends browsers).", hint: "Navigate to the page again first, then take a snapshot." },
			};
		}
		const ref = typeof input.args.ref === "string" ? input.args.ref : undefined;
		const label = ref === undefined ? undefined : session.labels.get(ref);
		const browser = { action, origin, ...(ref === undefined ? {} : { target: label === undefined ? ref : `${ref} ${label}` }) };
		const scope = scopeFor(origin);
		if (FILL_ACTIONS.has(action)) {
			if (!(typeof options.vault === "function" ? options.vault() : options.vault)) {
				return { verdict: { action: "deny", class: verdict.class, rule: "browser.no-vault", reason: "The vault is not set up — the owner can enable it in Settings → Vault — so there is no saved login to fill." } };
			}
			// The card names the form that will be filled (the frame holding the password field, which may be another
			// site's frame inside this page), found now; the tool refuses to fill any other form.
			let formOrigin: string;
			try {
				const form = await locate({ session, codeOnly: action === "fill_totp", ...(ref === undefined ? {} : { ref }) });
				formOrigin = form.origin;
				await form.release();
			} catch (error) {
				const why = error instanceof BrowserRefusal ? error.message : "the page could not be looked at";
				return { verdict: { action: "deny", class: verdict.class, rule: "browser.no-form", reason: `Nothing to fill: ${why}.`, hint: "Take a snapshot, then pass the login field's ref." } };
			}
			const named = typeof input.args.item === "string" && input.args.item.trim() !== "" ? input.args.item.trim() : undefined;
			const item = named ?? "(no item)";
			const plain = formOrigin.startsWith("http:") ? ` ${notEncryptedNotice(new URL(formOrigin).host)}` : "";
			const text = `Fill ${action === "fill_totp" ? "a one-time code (TOTP)" : "the username and password"} of vault item "${item}" into ${fillSiteText(formOrigin, origin)}${input.args.submit === true ? " and submit" : ""}. The values go into the page only; the agent never sees them.${plain}`;
			const vaultDetail: VaultApproval = {
				action: "fill",
				text,
				items: [item],
				perUse: true,
			};
			const asked: GuardVerdict =
				verdict.action === "allow" ? { action: "ask", class: verdict.class, rule: "browser.fill", reason: `${verdict.reason.replace(/\.?$/, ".")} Using a vault login needs the owner's approval every time.` } : verdict;
			return { verdict: asked, scope: scopeFor(origin, formOrigin), browser: { ...browser, origin: formOrigin }, vaultDetail, perUse: true, needsVaultUnlock: true };
		}
		return { verdict, scope, browser, perUse: false, needsVaultUnlock: false };
	};
}
