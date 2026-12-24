/** Settings → Packages: the pure helpers of the screen (source check, status, summaries, the enable switch). */
import type { InstalledPackageInfo, McpServerDraft, PackagesMeta, PackagesValues, SettingsView } from "@jeffi/shared/protocol";
import { nameFromSource, sanitizeName, sourceProblem } from "./mcp-lib.ts";

export type PackagesSettings = SettingsView<PackagesValues> & { meta?: PackagesMeta };

const NPM_SPEC = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:@[A-Za-z0-9._^~>=<|-]+)?$/;
const GIT_SPEC = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*(?:@[A-Za-z0-9._/-]+)?$/;

/** Why `raw` is not an installable source (`npm:<pkg>[@ver]`, `git:<host>/<path>[@ref]`, `https://<host>/<path>[#ref]`), or undefined. */
export function validatePackageSource(raw: string): string | undefined {
	const s = raw.trim();
	if (s === "") return "enter an npm: package or an https:// git repository";
	if (/\s/.test(s)) return "a source has no spaces";
	if (s.startsWith("-")) return "a source cannot start with -";
	if (s.startsWith("npm:")) return NPM_SPEC.test(s.slice(4)) ? undefined : "not an npm package name (npm:<package>[@version])";
	if (s.startsWith("git:")) return GIT_SPEC.test(s.slice(4)) ? undefined : "not a git source (git:<host>/<path>[@ref])";
	if (s.startsWith("https://")) {
		let url: URL;
		try {
			url = new URL(s);
		} catch {
			return "not a valid https:// URL";
		}
		if (url.username !== "" || url.password !== "") return "leave user names and passwords out of the URL";
		if (url.search !== "") return "a repository URL has no query string";
		if (!url.hostname.includes(".") || url.pathname.replace(/\/+$/, "").split("/").filter(Boolean).length === 0) return "the URL needs a host and a repository path";
		return undefined;
	}
	return "start with npm:, git: or https://";
}

export function packageStatus(pkg: InstalledPackageInfo): { dot: "ok" | "warn" | "off"; label: string } {
	if (!pkg.enabled) return { dot: "off", label: "off" };
	if (pkg.error !== undefined) return { dot: "warn", label: "error" };
	if (pkg.providers.some((p) => !p.ready)) return { dot: "warn", label: "login needed" };
	return { dot: "ok", label: "active" };
}

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** One line of what the package brings, e.g. "provider: claude-code (ready), 2 skills, 1 tool". */
export function packageContributions(pkg: InstalledPackageInfo): string {
	const parts: string[] = [];
	if (pkg.providers.length > 0) parts.push(`${pkg.providers.length === 1 ? "provider" : "providers"}: ${pkg.providers.map((p) => `${p.id} (${p.ready ? "ready" : "login needed"})`).join(", ")}`);
	if (pkg.skills.length > 0) parts.push(count(pkg.skills.length, "skill", "skills"));
	if (pkg.tools.length > 0) parts.push(count(pkg.tools.length, "tool", "tools"));
	if (pkg.commands.length > 0) parts.push(count(pkg.commands.length, "command", "commands"));
	return parts.length === 0 ? "no skills or extensions found" : parts.join(", ");
}

/** The menu entry's state: how many packages are on, amber when one of them needs attention. */
export function packagesSummary(view: PackagesSettings | undefined): { text: string; tone?: "amber" } {
	if (view === undefined || view.meta === undefined) return { text: "…" };
	const list = view.meta.packages;
	if (list.length === 0) return { text: "none" };
	const warn = list.some((p) => p.enabled && (p.error !== undefined || p.providers.some((pr) => !pr.ready)));
	return { text: String(list.filter((p) => p.enabled).length || list.length), ...(warn ? { tone: "amber" as const } : {}) };
}

export function togglePackageValues(values: PackagesValues, id: string, enabled: boolean): PackagesValues {
	return { packages: values.packages.map((p) => (p.id === id ? { ...p, enabled } : p)) };
}

/** Offer MCP conversion only when a provider-less package failed to load cleanly or contributed nothing as a Pi package. */
export function packageOffersMcp(pkg: InstalledPackageInfo): boolean {
	return (
		pkg.mcpBin !== undefined &&
		pkg.providers.length === 0 &&
		(pkg.error !== undefined || (pkg.skills.length === 0 && pkg.tools.length === 0 && pkg.commands.length === 0))
	);
}

/**
 * `mcp_save` for "Install as MCP server": converts `npm:`, `git:` and `https://` package sources accepted by `parseMcpSource`.
 * Working Pi packages and provider packages never convert.
 */
export function mcpServerFromPackage(pkg: InstalledPackageInfo): McpServerDraft | undefined {
	if (!packageOffersMcp(pkg)) return undefined;
	const src = pkg.source.trim();
	if ((!src.startsWith("npm:") && !src.startsWith("git:") && !src.startsWith("https://")) || sourceProblem(src) !== undefined) return undefined;
	const rawName = pkg.name !== "" && pkg.name !== pkg.id ? pkg.name.replace(/^@[^/]+\//, "") : "";
	const name = sanitizeName(rawName) || nameFromSource(src);
	if (name === "") return undefined;
	return { name, transport: "stdio", command: pkg.mcpBin!, source: { source: src, bin: pkg.mcpBin! }, enabled: true, trust: "ask" };
}
