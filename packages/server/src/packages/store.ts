/**
 * The `packages` settings section (the owner's installed Pi packages) and the one parser of a package source the owner
 * types: `npm:<name>[@version]`, `git:github.com/owner/repo[@ref]` or `https://host/path[#ref]`.
 * A source never reaches a shell or a CLI flag: leading dashes, whitespace, credentials, query strings, plain http,
 * `file://` and internal hosts are refused here.
 *
 * Ids: `npm-<name with every run of other characters as one dash>` (`@scope/name` is `npm-scope-name`, which an unscoped
 * `scope-name` shares: the manager gives the second one `disambiguatedId`), a name too long for an id ends in a hash of the name.
 */
import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { PackagesValues, StoredPackage } from "@jeffi/shared/protocol";
import { internalReason } from "../net/ssrf.ts";
import { defineSection, SettingsError } from "../store/settings.ts";

const MAX_SOURCE = 500;
const MAX_PACKAGES = 100;
const NPM_SPEC = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:@[A-Za-z0-9._^~>=<|-]+)?$/;
const GIT_REF = /^[A-Za-z0-9._/-]{1,120}$/;
const PACKAGE_ID = /^(?:npm|git)-[a-z0-9-]{1,80}$/;
const MAX_ID_SLUG = 76;

export class PackageSourceError extends Error {
	override name = "PackageSourceError";
}

export type ParsedPackageSource =
	| { kind: "npm"; id: string; source: string; spec: string; pkgName: string }
	| { kind: "git"; id: string; source: string; url: string; ref?: string };

export const PACKAGES_SECTION = defineSection<PackagesValues>({
	id: "packages",
	defaults: () => ({ packages: [] }),
	parse(raw) {
		const list = (raw as { packages?: unknown } | null)?.packages ?? [];
		if (!Array.isArray(list)) throw new SettingsError("packages must be a list");
		if (list.length > MAX_PACKAGES) throw new SettingsError(`at most ${MAX_PACKAGES} packages`);
		const seen = new Set<string>();
		const packages = list.map((item): StoredPackage => {
			if (item === null || typeof item !== "object" || Array.isArray(item)) throw new SettingsError("a package must be an object");
			const r = item as Record<string, unknown>;
			const id = typeof r.id === "string" ? r.id : "";
			if (!PACKAGE_ID.test(id)) throw new SettingsError(`package id "${id}" is not valid`);
			if (seen.has(id)) throw new SettingsError(`two packages have the id ${id}`);
			seen.add(id);
			const source = typeof r.source === "string" ? r.source : "";
			try {
				parsePackageSource(source);
			} catch (error) {
				throw new SettingsError(`package ${id}: ${(error as Error).message}`);
			}
			return { id, source, enabled: r.enabled !== false, installedAt: typeof r.installedAt === "number" ? r.installedAt : 0 };
		});
		return { packages };
	},
});

/** Validate and normalize a package source; throws PackageSourceError with a message for the owner. */
export function parsePackageSource(raw: string): ParsedPackageSource {
	const text = raw.trim();
	if (text === "") throw new PackageSourceError("the package source is empty");
	if (/\s/.test(text)) throw new PackageSourceError("the package source must not contain spaces");
	if (text.length > MAX_SOURCE) throw new PackageSourceError(`the package source is longer than ${MAX_SOURCE} characters`);
	if (text.startsWith("-")) throw new PackageSourceError("the package source must not start with a dash");
	if (text.startsWith("npm:")) return parseNpm(text.slice(4));
	if (text.startsWith("git:")) return parseGitShorthand(text.slice(4));
	return parseUrl(text);
}

function parseNpm(spec: string): ParsedPackageSource {
	if (spec.startsWith("-") || !NPM_SPEC.test(spec)) throw new PackageSourceError(`"${spec}" is not an npm package name (npm:<name> or npm:<name>@<version>)`);
	const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
	const pkgName = at === -1 ? spec : spec.slice(0, at);
	const slug = pkgName.replace(/^@/, "").replace(/[^a-z0-9]+/gi, "-").toLowerCase();
	const id = slug.length <= MAX_ID_SLUG ? `npm-${slug}` : `npm-${slug.slice(0, MAX_ID_SLUG - 9)}-${hash8(pkgName)}`;
	return { kind: "npm", id, source: `npm:${spec}`, spec, pkgName };
}

/** The id of an npm package whose plain id another package holds (`@foo/bar` and `foo-bar` are both `npm-foo-bar`). */
export function disambiguatedId(parsed: Extract<ParsedPackageSource, { kind: "npm" }>): string {
	return `${parsed.id.slice(0, 80 - 9)}-${hash8(parsed.pkgName)}`;
}

const hash8 = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 8);

function parseGitShorthand(rest: string): ParsedPackageSource {
	const m = /^([a-z0-9.-]+\.[a-z]{2,}\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)(?:@([^@/][^@]*))?$/i.exec(rest);
	if (m === null) throw new PackageSourceError(`"git:${rest}" must look like git:github.com/owner/repo or git:github.com/owner/repo@ref`);
	const url = `https://${m[1]!}${m[2] === undefined ? "" : `#${encodeURIComponent(m[2])}`}`;
	const parsed = parseUrl(url);
	return { ...parsed, source: `git:${rest}` };
}

function parseUrl(urlStr: string): ParsedPackageSource {
	let u: URL;
	try {
		u = new URL(urlStr);
	} catch {
		throw new PackageSourceError(`"${urlStr}" is not npm:<name>, git:<host>/<owner>/<repo> or an https:// git URL`);
	}
	let ref: string | undefined;
	try {
		ref = u.hash ? decodeURIComponent(u.hash.slice(1)) : undefined;
	} catch {
		throw new PackageSourceError("the git branch or tag in the URL is not valid text");
	}
	if (ref !== undefined && (!GIT_REF.test(ref) || ref.startsWith("-") || ref.includes(".."))) throw new PackageSourceError(`"${ref}" is not a valid git branch or tag`);
	u.hash = "";
	if (u.username !== "" || u.password !== "") throw new PackageSourceError("the git URL must not contain credentials");
	if (u.search !== "") throw new PackageSourceError("the git URL must not contain a query string");
	if (u.protocol !== "https:") throw new PackageSourceError("only https:// git URLs are allowed");
	const host = u.hostname.toLowerCase();
	const reason = internalReason(host);
	if (reason !== undefined && reason !== "not an IP address") throw new PackageSourceError(`the git host is internal (${reason})`);
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) throw new PackageSourceError("the git host is internal");
	const url = u.toString();
	const stem = basename(u.pathname).replace(/\.git$/, "").replace(/[^a-z0-9]+/gi, "-").toLowerCase().slice(0, 32).replace(/^-+|-+$/g, "") || "repo";
	const id = `git-${stem}-${createHash("sha256").update(url).digest("hex").slice(0, 8)}`;
	return { kind: "git", id, source: ref === undefined ? url : `${url}#${ref}`, url, ...(ref === undefined ? {} : { ref }) };
}
