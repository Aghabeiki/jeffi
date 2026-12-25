/**
 * Base path prefix where Jeffi is mounted: `""` at `/` (standalone / direct port 7420), or e.g.
 * `"/api/hassio_ingress/<token>"` inside Home Assistant Ingress. Safe in Node tests where `location` is undefined.
 */
export function basePrefix(loc: { pathname?: string } | undefined = typeof location === "undefined" ? undefined : location): string {
	const raw = loc?.pathname ?? "/";
	const dir = raw.endsWith("/") ? raw.slice(0, -1) : raw.replace(/\/[^/]*$/, "");
	return dir === "" || dir === "/" ? "" : dir;
}

/** Whether Home Assistant Ingress serves this page: its sign-in stands in front of every call. */
export function isIngressPage(loc?: { pathname?: string }): boolean {
	return basePrefix(loc).startsWith("/api/hassio_ingress/");
}

export function appPath(path: `/${string}`, loc?: { pathname?: string }): string {
	return `${basePrefix(loc)}${path}`;
}

export function appWsUrl(path: `/${string}`, loc: { protocol: string; host: string; pathname?: string }): string {
	const scheme = loc.protocol === "https:" ? "wss:" : "ws:";
	return `${scheme}//${loc.host}${basePrefix(loc)}${path}`;
}
