/** Pure helpers of Settings → Account → Connected services (ConnectedServices.tsx). */
import type { HostInfo, McpConnectedService, UserRole } from "@jeffi/shared/protocol";

const STATUS_LABEL: Record<McpConnectedService["status"], string> = { signed_in: "Signed in", needs_sign_in: "Needs sign-in", expired: "Expired" };

export function serviceStatusLabel(service: Pick<McpConnectedService, "status">): string {
	return STATUS_LABEL[service.status];
}

/** A calm dot: green when signed in, a hollow amber ring when the sign-in lapsed, faint when there never was one. */
export function serviceDot(service: Pick<McpConnectedService, "status">): HostInfo["status"] {
	return service.status === "signed_in" ? "connected" : service.status === "expired" ? "untrusted" : "unknown";
}

/** Admins and members sign in to services; a restricted account has no tools of its own. Nothing to show without a list. */
export function showConnectedServices(role: UserRole, services: readonly McpConnectedService[] | undefined): boolean {
	return (role === "admin" || role === "member") && services !== undefined && services.length > 0;
}

/** The button's words: signing in again after a lapse says so. */
export function signInLabel(service: Pick<McpConnectedService, "status">): string {
	return service.status === "signed_in" ? "Sign in again" : "Sign in";
}

/** When a signed-in service's access lapses ("renews itself" while a refresh token works), or undefined. */
export function expiresNote(service: Pick<McpConnectedService, "status" | "expiresAt">, now: number): string | undefined {
	if (service.status !== "signed_in" || service.expiresAt === undefined) return undefined;
	const minutes = Math.round((service.expiresAt - now) / 60_000);
	if (minutes <= 0) return "renewing";
	return minutes < 90 ? `renews within ${minutes} min` : `renews within ${Math.round(minutes / 60)} h`;
}

/** Why a pasted address is not the one a sign-in ends on (the server checks it again), or undefined. */
export function redirectProblem(text: string): string | undefined {
	const t = text.trim();
	if (t === "") return "Paste the address first";
	let url: URL;
	try {
		url = new URL(t);
	} catch {
		return "That is not an address. Copy the whole address from the page the sign-in ended on.";
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return "The address starts with http://127.0.0.1/callback";
	if (!url.searchParams.has("code") && !url.searchParams.has("error")) return "That address has no code=… in it: copy it from the page the sign-in ended on, after you approved.";
	return undefined;
}
