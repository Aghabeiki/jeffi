/**
 * Login over HTTP (packages/server/src/auth/http.ts). The session lives in an HttpOnly cookie the page never sees;
 * these calls only ask the server what state it is in and send the forms. Same-origin JSON POSTs (the server refuses
 * anything else).
 */
import { createContext, useContext } from "react";
import type { ActorView, UserRole } from "@jeffi/shared/protocol";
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
		if (!res.ok) return { ok: false, status: res.status, error: `Jeffi answered ${res.status}` };
		return { ok: true, data: (await res.json()) as AuthState };
	} catch {
		return { ok: false, status: 0, error: "Can't reach Jeffi" };
	}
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
	/** Ask the server again (e.g. the socket keeps failing): a dead session shows the login screen. */
	recheck(): void;
}

/** Outside a signed-in shell nothing is granted: the fallback role is the least one (the server still enforces). */
export const AuthContext = createContext<AuthApi>({ username: "", role: "restricted", haAuthAvailable: false, ingress: false, mock: false, signOut: async () => undefined, recheck: () => undefined });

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
