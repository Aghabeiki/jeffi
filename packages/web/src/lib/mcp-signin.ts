/** Starting an MCP OAuth sign-in from the browser (Settings → Account → Connected services, and the chat's "Sign in to <server>"). */
import type { AckOf } from "../state/client.ts";
import { basePrefix } from "./base-url.ts";

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * Where to send the browser for a start route the server returned: only a same-origin path of this app (never another site),
 * under the base the app is mounted at (Home Assistant Ingress adds a token prefix), without doubling a prefix the server added.
 */
export function resolveStartPath(startPath: string, loc?: { pathname?: string; origin?: string }): string | undefined {
	if (CONTROL_CHARS.test(startPath) || !startPath.startsWith("/") || startPath.startsWith("//") || startPath.includes("\\")) return undefined;
	const base = basePrefix(loc);
	const candidate = base !== "" && (startPath === base || startPath.startsWith(`${base}/`) || startPath.startsWith(`${base}?`) || startPath.startsWith(`${base}#`)) ? startPath : `${base}${startPath}`;
	const realOrigin =
		loc?.origin && /^https?:\/\//i.test(loc.origin)
			? loc.origin
			: typeof location !== "undefined" && typeof location.origin === "string" && /^https?:\/\//i.test(location.origin)
				? location.origin
				: undefined;
	const origin = loc?.origin ?? realOrigin ?? "http://localhost";
	let u: URL;
	try {
		u = new URL(candidate, origin);
	} catch {
		return undefined;
	}
	if (u.origin !== origin || !u.pathname.startsWith("/") || u.pathname.startsWith("//")) return undefined;
	let decoded: string;
	try {
		decoded = decodeURIComponent(u.pathname);
	} catch {
		return undefined;
	}
	if (CONTROL_CHARS.test(decoded) || decoded.includes("\\") || decoded.startsWith("//")) return undefined;
	if (realOrigin !== undefined && u.pathname.endsWith("/api/mcp/oauth/start") && !u.searchParams.has("origin")) {
		u.searchParams.set("origin", realOrigin);
	}
	const out = `${u.pathname}${u.search}${u.hash}`;
	try {
		if (new URL(out, origin).origin !== origin) return undefined;
	} catch {
		return undefined;
	}
	return out;
}

export interface PopupHandle {
	opener: unknown;
	location: { href: string };
	close(): void;
}

export interface StartMcpSignInOptions {
	/** Open in a new tab (opened synchronously before awaiting) and ask the server for the loopback paste flow (`paste: true`). */
	paste?: boolean;
	loc?: { pathname?: string; origin?: string };
	go?: (url: string) => void;
	openPopup?: () => PopupHandle | null;
	onPasteStarted?: () => void;
}

/**
 * Ask the server to start the sign-in and send this tab (or, for paste mode, a synchronously opened tab) to the provider.
 * Resolves with an error to show, or undefined when the browser is on its way (or the person is signed in already).
 */
export async function startMcpSignIn(
	signIn: (server: string, options?: { paste?: boolean }) => Promise<AckOf<"mcp_signin">>,
	server: string,
	options: StartMcpSignInOptions = {},
): Promise<string | undefined> {
	const paste = options.paste === true;
	const openPopup = options.openPopup ?? (() => (typeof window === "undefined" ? null : window.open("about:blank", "_blank")));
	const go = options.go ?? ((url: string) => location.assign(url));
	const popup = paste ? openPopup() : null;
	const closePopup = () => {
		if (popup) {
			popup.opener = null;
			popup.close();
		}
	};
	let r: AckOf<"mcp_signin">;
	try {
		r = await signIn(server, paste ? { paste: true } : undefined);
	} catch (err) {
		closePopup();
		return err instanceof Error ? err.message : "Sign-in failed.";
	}
	if (!r.ok) {
		closePopup();
		return r.error;
	}
	const data = r.data;
	if (data?.signedIn) {
		closePopup();
		return undefined;
	}
	const target = data?.startPath === undefined ? undefined : resolveStartPath(data.startPath, options.loc);
	if (target === undefined) {
		closePopup();
		return "The server did not give a sign-in address that can be opened.";
	}
	if (paste) {
		if (!popup) return "Your browser blocked the sign-in tab. Allow pop-ups for this site and try again.";
		const baseOrigin =
			options.loc?.origin && /^https?:\/\//i.test(options.loc.origin)
				? options.loc.origin
				: typeof location !== "undefined" && typeof location.origin === "string" && /^https?:\/\//i.test(location.origin)
					? location.origin
					: undefined;
		popup.location.href = baseOrigin ? new URL(target, baseOrigin).href : target;
		popup.opener = null;
		options.onPasteStarted?.();
		return undefined;
	}
	go(target);
	return undefined;
}
