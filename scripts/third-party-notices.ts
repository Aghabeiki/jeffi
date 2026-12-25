/**
 * Writes THIRD_PARTY_NOTICES.md: `npm run notices`, after `npm ci`, whenever a dependency or a pinned program changes.
 * The npm packages come from package-lock.json (what `npm ci --omit=dev` installs on linux x64/arm64), their license
 * texts from node_modules, the gatekeeper's crates from `cargo metadata`, the pinned versions from the Dockerfile.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");

type LockEntry = { version?: string; license?: string; dev?: boolean; link?: boolean; os?: string[]; cpu?: string[] };

/** Whether an `os` or `cpu` list of package-lock.json admits one of `wanted`. */
function admits(list: string[] | undefined, wanted: string[]): boolean {
	if (list === undefined) return true;
	return wanted.some((w) => !list.includes(`!${w}`) && (list.includes(w) || list.every((v) => v.startsWith("!"))));
}

/** License and notice files of a package folder (and, for noVNC, the license texts its docs/ holds). */
function licenseTexts(dir: string): string[] {
	const files: string[] = [];
	for (const folder of [dir, join(dir, "docs")]) {
		if (!existsSync(folder)) continue;
		for (const name of readdirSync(folder).sort()) {
			const file = join(folder, name);
			if (/^(licen[cs]e|copying|notice|third[-_]party)/i.test(name) && !/\.(js|ts|json)$/i.test(name) && statSync(file).isFile()) files.push(file);
		}
	}
	return files.map((file) => readFileSync(file, "utf8"));
}

/** Equal texts (whitespace aside) once, each with everything it covers. */
class Texts {
	readonly #byKey = new Map<string, { text: string; of: string[] }>();

	add(of: string, text: string): void {
		const key = text.replace(/\s+/g, " ").trim();
		if (key === "") return;
		const known = this.#byKey.get(key);
		if (known === undefined) this.#byKey.set(key, { text: text.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").trim(), of: [of] });
		else if (!known.of.includes(of)) known.of.push(of);
	}

	render(): string {
		return [...this.#byKey.values()].map((t) => `### ${t.of.join(", ")}\n\n\`\`\`\`text\n${t.text}\n\`\`\`\``).join("\n\n");
	}
}

function npmPackages(texts: Texts): string[] {
	const lock = JSON.parse(read("package-lock.json")) as { packages: Record<string, LockEntry> };
	const lines = new Set<string>();
	for (const [path, entry] of Object.entries(lock.packages).sort(([a], [b]) => (a < b ? -1 : 1))) {
		if (!path.includes("node_modules/") || entry.dev || entry.link || !admits(entry.os, ["linux"]) || !admits(entry.cpu, ["x64", "arm64"])) continue;
		const name = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
		const manifest = join(root, path, "package.json");
		const installed = existsSync(manifest) ? (JSON.parse(readFileSync(manifest, "utf8")) as { license?: string }) : undefined;
		const license = entry.license ?? installed?.license;
		if (license === undefined) throw new Error(`${name} ${entry.version}: no license named; find out what it is`);
		lines.add(`- ${name} ${entry.version} — ${license}`);
		for (const text of licenseTexts(join(root, path))) texts.add(`${name} ${entry.version}`, text);
	}
	return [...lines];
}

type Crates = {
	packages: { id: string; name: string; version: string; license: string | null; manifest_path: string }[];
	resolve: { root: string; nodes: { id: string; deps: { pkg: string; dep_kinds: { kind: string | null }[] }[] }[] };
};

/** The crates compiled into the gatekeeper (no build or test dependencies). */
function crates(texts: Texts): string[] {
	const local = join(homedir(), ".cargo/bin/cargo");
	const output = execFileSync(existsSync(local) ? local : "cargo", ["metadata", "--format-version", "1", "--locked", "--filter-platform", "x86_64-unknown-linux-musl"], { cwd: join(root, "gatekeeper"), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	const meta = JSON.parse(output) as Crates;
	const wanted = new Set([meta.resolve.root]);
	for (const id of wanted) {
		for (const dep of meta.resolve.nodes.find((n) => n.id === id)?.deps ?? []) {
			if (dep.dep_kinds.some((k) => k.kind === null)) wanted.add(dep.pkg);
		}
	}
	wanted.delete(meta.resolve.root);
	return meta.packages
		.filter((p) => wanted.has(p.id))
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((p) => {
			for (const text of licenseTexts(join(p.manifest_path, ".."))) texts.add(`${p.name} ${p.version}`, text);
			return `- ${p.name} ${p.version} — ${p.license ?? "see its license text"}`;
		});
}

function notices(): string {
	const dockerfile = read("Dockerfile");
	const pinned = (name: string): string => {
		const value = new RegExp(`^ARG ${name}=(\\S+)$`, "m").exec(dockerfile)?.[1];
		if (value === undefined) throw new Error(`Dockerfile has no ARG ${name}`);
		return value;
	};
	const [bw, uv, web] = [pinned("BW_CLI_VERSION"), pinned("UV_VERSION"), pinned("PI_WEB_ACCESS_VERSION")];
	const texts = new Texts();
	const npm = npmPackages(texts);
	const rust = crates(texts);
	texts.add(`Bitwarden CLI ${bw}`, read("scripts/notices/GPL-3.0.txt"));
	texts.add(`uv ${uv} (also offered under Apache-2.0)`, read("scripts/notices/uv-LICENSE-MIT.txt"));
	texts.add(`uv ${uv}`, read("LICENSE"));
	texts.add(`pi-web-access ${web}`, read("scripts/notices/pi-web-access-LICENSE.txt"));
	texts.add("unbash (vendored)", read("packages/server/src/guard/vendor/unbash/LICENSE"));
	const novnc = (JSON.parse(read("node_modules/@novnc/novnc/package.json")) as { version: string }).version;

	return `# Third-party notices

Jeffi is under the Apache License 2.0 (\`LICENSE\`, \`NOTICE\`). Its images also carry the work of others, listed here
with their licenses. Generated by \`scripts/third-party-notices.ts\`; do not edit by hand.

## Programs and copied code

- **Bitwarden CLI ${bw}** (\`bw\`, the official open-source build, unchanged) — GPL-3.0. Source:
  <https://github.com/bitwarden/clients/tree/cli-v${bw}>
- **uv ${uv}** — MIT or Apache-2.0. Source: <https://github.com/astral-sh/uv/tree/${uv}>
- **pi-web-access ${web}** — MIT. Its own dependencies keep their license files in
  \`/opt/pi-web-access/node_modules\` of the image.
- **unbash** (vendored in \`packages/server/src/guard/vendor/unbash\`) — ISC. <https://github.com/webpro-nl/unbash>
- **JetBrains Mono** (the web app's font) — SIL Open Font License 1.1.
- **noVNC ${novnc}** (the live browser view) — MPL-2.0. Source: <https://github.com/novnc/noVNC/tree/v${novnc}>
- The base image's Node.js and Debian packages (OpenSSH, git and the rest) keep their license files in the image
  (\`/usr/local/LICENSE\`, \`/usr/share/doc\`).

## npm packages (server and web app)

${npm.join("\n")}

## Rust crates (the gatekeeper)

${rust.join("\n")}

## License texts

A package listed above without a text here ships none; the license named on its line applies.

${texts.render()}
`;
}

writeFileSync(join(root, "THIRD_PARTY_NOTICES.md"), notices());
