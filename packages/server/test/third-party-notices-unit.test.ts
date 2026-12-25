/** THIRD_PARTY_NOTICES.md (`npm run notices`) names everything the image ships. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string): string => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const notices = read("THIRD_PARTY_NOTICES.md");
const lock = JSON.parse(read("package-lock.json")) as { packages: Record<string, { version?: string; dev?: boolean; link?: boolean; os?: string[]; cpu?: string[] }> };
const listed = new Set(notices.split("\n").map((line) => /^- (\S+ \S+) — /.exec(line)?.[1]));

describe("third-party notices", () => {
	it("list every production package of the lockfile", () => {
		const missing = Object.entries(lock.packages)
			.filter(([path, entry]) => path.includes("node_modules/") && !entry.dev && !entry.link && (entry.os?.includes("linux") ?? true) && (entry.cpu?.some((c) => c === "x64" || c === "arm64") ?? true))
			.map(([path, entry]) => `${path.split("node_modules/").at(-1)} ${entry.version}`)
			.filter((id) => !listed.has(id));
		expect(missing, "run `npm run notices`").toEqual([]);
	});

	it("list every production dependency of the server and the web app", () => {
		for (const workspace of ["server", "web"]) {
			const { dependencies } = JSON.parse(read(`packages/${workspace}/package.json`)) as { dependencies: Record<string, string> };
			for (const name of Object.keys(dependencies).filter((n) => !n.startsWith("@jeffi/"))) expect(notices, "run `npm run notices`").toContain(`\n- ${name} `);
		}
	});

	it("leaves the license file of every Debian package in the published images", () => {
		for (const file of ["Dockerfile", "docker/browser/Dockerfile", "gatekeeper/Dockerfile"]) expect(read(file), file).not.toMatch(/rm -r?f[^\n&]* \/usr\/share\/doc\b/);
		expect(read("docker/browser/Dockerfile")).toContain("find /usr/share/doc -type f ! -name copyright -delete");
	});

	it("name the pinned programs at the versions the Dockerfile installs", () => {
		for (const [arg, label] of [["BW_CLI_VERSION", "Bitwarden CLI"], ["UV_VERSION", "uv"], ["PI_WEB_ACCESS_VERSION", "pi-web-access"]]) {
			const version = new RegExp(`^ARG ${arg}=(\\S+)$`, "m").exec(read("Dockerfile"))?.[1];
			expect(notices).toContain(`**${label} ${version}**`);
		}
		expect(read("Dockerfile")).not.toMatch(/^RUN.*@bitwarden\/cli|npm install.*@bitwarden/m);
	});
});
