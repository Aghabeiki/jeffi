/**
 * The one parser of the package source of an MCP server the owner types (Settings → MCP servers → install from a source):
 * `npm:<name>[@version]`, `pypi:<name>[==version]`, `git:github.com/owner/repo[@ref]` or an `https://` git URL. npm and git go
 * through `parsePackageSource` (src/packages/store.ts: no dashes, credentials, query strings, plain http or internal hosts);
 * only `pypi:` is new here. A source never reaches a shell: the installer passes it as one argument after `--`.
 */
import { PackageSourceError, parsePackageSource } from "../packages/store.ts";

export class McpSourceError extends Error {
	override name = "McpSourceError";
}

export type McpParsedSource =
	| { kind: "npm"; source: string; spec: string; pkgName: string }
	| { kind: "pypi"; source: string; name: string; spec: string; version?: string }
	| { kind: "git"; source: string; url: string; ref?: string };

const PYPI_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/;
const PYPI_VERSION = /^[A-Za-z0-9][A-Za-z0-9.!+_-]{0,63}$/;
const MAX_SOURCE = 500;

export function parseMcpSource(raw: string): McpParsedSource {
	const text = raw.trim();
	if (text.startsWith("pypi:")) return parsePypi(text);
	try {
		const parsed = parsePackageSource(text);
		if (parsed.kind === "npm") return { kind: "npm", source: parsed.source, spec: parsed.spec, pkgName: parsed.pkgName };
		return { kind: "git", source: parsed.source, url: parsed.url, ...(parsed.ref === undefined ? {} : { ref: parsed.ref }) };
	} catch (error) {
		if (error instanceof PackageSourceError) throw new McpSourceError(error.message);
		throw error;
	}
}

function parsePypi(text: string): McpParsedSource {
	if (/\s/.test(text)) throw new McpSourceError("the package source must not contain spaces");
	if (text.length > MAX_SOURCE) throw new McpSourceError(`the package source is longer than ${MAX_SOURCE} characters`);
	const body = text.slice("pypi:".length);
	const eq = body.indexOf("==");
	const name = eq === -1 ? body : body.slice(0, eq);
	const version = eq === -1 ? undefined : body.slice(eq + 2);
	if (!PYPI_NAME.test(name)) throw new McpSourceError(`"${name}" is not a PyPI package name (pypi:<name> or pypi:<name>==<version>)`);
	if (version !== undefined && !PYPI_VERSION.test(version)) throw new McpSourceError(`"${version}" is not a valid version (pypi:<name>==<version>)`);
	return { kind: "pypi", source: `pypi:${body}`, name, spec: version === undefined ? name : `${name}==${version}`, ...(version === undefined ? {} : { version }) };
}
