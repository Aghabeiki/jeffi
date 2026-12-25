/**
 * Login over HTTP (packages/server/src/auth/http.ts). The session lives in an HttpOnly cookie the page never sees;
 * these calls only ask the server what state it is in and send the forms. Same-origin JSON POSTs (the server refuses
 * anything else).
 */
import { createContext, useContext } from "react";
import { ACCOUNT_DISABLED, type ActorView, type UserRole } from "@jeffi/shared/protocol";
import { appPath } from "../lib/base-url.ts";

export interface AuthState {
	/** No admin account yet: show "Create admin". */
	needsSetup: boolean;
	/** Logged in as. */
	user?: Partial<ActorView> & { username: string };
	/** Sign in with Home Assistant is on offer. */
	haAuthAvailable?: boolean;
	/** The request came through Home Assistant Ingress: Home Assistant already signed the person in. */
	ingress?: boolean;
	/** Live sessions of the admin (this one included). */
	sessions?: number;
}

export type AuthResult<T = Record<string, unknown>> = { ok: true; data: T } | { ok: false; status: number; error: string };

export async function fetchAuthState(): Promise<AuthResult<AuthState>> {
	try {
		const res = await fetch(appPath("/api/auth/state"), { credentials: "same-origin", cache: "no-store" });
		if (!res.ok) {
			// What stands in front of Jeffi may answer with no JSON at all.
			const body = (await res.json().catch(() => undefined)) as { error?: unknown } | undefined;
			return { ok: false, status: res.status, error: body?.error === ACCOUNT_DISABLED ? ACCOUNT_DISABLED : "Jeffi could not answer" };
		}
		return { ok: true, data: (await res.json()) as AuthState };
	} catch {
		return { ok: false, status: 0, error: "Can't reach Jeffi" };
	}
}

/** The waits between the asks of a check that was refused or got no answer: about 10 s in all. */
const PATIENCE_MS = [500, 1000, 2000, 3000, 4000];

const refused = (status: number) => status === 401 || status === 403;
const away = (status: number) => status === 0 || (status >= 502 && status <= 504);

/** What the check needs of `document`. */
interface Page {
	readonly visibilityState: string;
	addEventListener(type: "visibilitychange", fn: () => void): void;
	removeEventListener(type: "visibilitychange", fn: () => void): void;
}

/** Resolves once the page is shown: a hidden tab asks nothing. */
function shown(page: Page): Promise<void> {
	if (page.visibilityState !== "hidden") return Promise.resolve();
	return new Promise((resolve) => {
		const onChange = () => {
			if (page.visibilityState === "hidden") return;
			page.removeEventListener("visibilitychange", onChange);
			resolve();
		};
		page.addEventListener("visibilitychange", onChange);
	});
}

/**
 * The state check that sits out what may still pass: a refusal in front of Jeffi (Home Assistant renews the Ingress
 * session at the moment a page is shown again) or a server that is restarting. Behind Ingress every failure may pass.
 */
export async function fetchAuthStatePatiently(ingress: boolean, page: Page = document): Promise<AuthResult<AuthState>> {
	for (let attempt = 0; ; attempt++) {
		await shown(page);
		const r = await fetchAuthState();
		const wait = PATIENCE_MS[attempt];
		if (r.ok || wait === undefined || r.error === ACCOUNT_DISABLED || !(ingress || refused(r.status) || away(r.status))) return r;
		await new Promise((resolve) => setTimeout(resolve, wait));
	}
}

/** What the card says once patience ran out, and whether only loading the page again can help. */
export function noAnswerCard({ status, error }: { status: number; error: string }, ingress: boolean): { text: string; reload: boolean } {
	if (error === ACCOUNT_DISABLED) return { text: "This account is turned off. An admin can turn it on again.", reload: false };
	if (refused(status)) return { text: ingress ? "Home Assistant needs to sign you in again." : "Something in front of Jeffi refused this page.", reload: true };
	return { text: away(status) ? "Can't reach Jeffi. It may be restarting." : "Jeffi could not answer.", reload: false };
}

const signOutHooks = new Set<() => void>();

/** Per-person browser state (prompt history, undone cards) registers its reset here; it runs whenever this browser signs out. */
export function onSignOut(fn: () => void): void {
	signOutHooks.add(fn);
}

/** This browser is signed out, by the owner or because the session ended: forget the per-person state. */
export function signedOut(): void {
	for (const fn of signOutHooks) fn();
}

/** The session check found nobody signed in (a session that ended while no tab was open counts too): the previous person's state goes. */
export function forgetIfNoUser(r: AuthResult<AuthState>): void {
	if (r.ok && !r.data.user) signedOut();
}

export async function authPost<T = Record<string, unknown>>(path: "setup" | "login" | "logout" | "logout-others" | "password", body: Record<string, unknown> = {}): Promise<AuthResult<T>> {
	if (path === "logout") signedOut();
	try {
		const res = await fetch(appPath(`/api/auth/${path}`), {
			method: "POST",
			credentials: "same-origin",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		const data = (await res.json().catch(() => ({}))) as T & { error?: string };
		if (!res.ok) return { ok: false, status: res.status, error: data.error ?? `Jeffi answered ${res.status}` };
		return { ok: true, data };
	} catch {
		return { ok: false, status: 0, error: "Can't reach Jeffi" };
	}
}

/** What the signed-in shell knows about the account (components/App.tsx provides it). */
export interface AuthApi {
	username: string;
	/** The signed-in person as the server sees them (absent in mock mode). */
	user?: Partial<ActorView> & { username: string };
	/** `admin` only for the in-browser mock (no account); a signed-in person the server sent no role for is `restricted`. */
	role: UserRole;
	haAuthAvailable: boolean;
	ingress: boolean;
	/** The in-browser mock agent: no server, nothing to sign in to. */
	mock: boolean;
	/** Sign out of this browser, back to the login screen. */
	signOut(): Promise<void>;
	/** Ask the server again (e.g. the socket was refused): a dead session shows the login screen. True: still signed in. */
	recheck(): Promise<boolean>;
}

/** Outside a signed-in shell nothing is granted: the fallback role is the least one (the server still enforces). */
export const AuthContext = createContext<AuthApi>({ username: "", role: "restricted", haAuthAvailable: false, ingress: false, mock: false, signOut: async () => undefined, recheck: async () => false });

export function useAuth(): AuthApi {
	return useContext(AuthContext);
}

export const PASSWORD_MIN = 8;

/** Client-side checks of a new password (the server checks again). */
export function newPasswordProblem(password: string, repeat: string): string | undefined {
	if (password.length < PASSWORD_MIN) return `At least ${PASSWORD_MIN} characters.`;
	if (password.length > 1024) return "At most 1024 characters.";
	if (password !== repeat) return "The two passwords differ.";
	return undefined;
}
