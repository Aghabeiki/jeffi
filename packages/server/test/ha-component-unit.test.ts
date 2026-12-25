/**
 * The Home Assistant integration (Python, deploy/ha-custom-component) cannot run here: pytest and
 * pytest-homeassistant-custom-component are not part of the toolchain. This pins what the server relies on, by reading
 * the component's source: the copy the setup skill ships is byte-identical, the config flow probes the one route the
 * server serves for it (ha-ping-unit.test.ts), and it asks the applet routes (applets-ha-unit.test.ts) for what they
 * serve. Its behaviour is tested in deploy/ha-custom-component/tests (`npm run test:ha-component`).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { VERSION } from "../src/api/server.ts";
import { SkillsLibrary } from "../src/memory/skills.ts";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const SOURCE = join(ROOT, "deploy", "ha-custom-component", "custom_components", "jeffi");
const SHIPPED = join(ROOT, "packages", "server", "skills", "jeffi-setup", "custom_components", "jeffi");

const files = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => statSync(join(dir, f)).isFile()).sort();
const read = (name: string): string => readFileSync(join(SOURCE, name), "utf8");

describe("the shipped copy of the component", () => {
	it("is byte-identical to deploy/ha-custom-component, file for file", () => {
		expect(files(SHIPPED)).toEqual(files(SOURCE));
		for (const file of files(SOURCE)) expect(readFileSync(join(SHIPPED, file)).equals(readFileSync(join(SOURCE, file))), relative(ROOT, join(SHIPPED, file))).toBe(true);
	});
});

describe("the install runbook", () => {
	it("has the agent copy every file skill_read lists, which is the whole folder, and keeps no list of its own", async () => {
		const skills = new SkillsLibrary();
		const runbook = await skills.read("jeffi-setup");
		const listed = runbook.files.filter((f) => f !== "SKILL.md");
		expect([...listed].sort()).toEqual(files(SHIPPED).map((f) => `custom_components/jeffi/${f}`));
		for (const file of listed) expect((await skills.read("jeffi-setup", file)).text).toBe(read(relative("custom_components/jeffi", file)));
		for (const file of files(SHIPPED)) expect(runbook.text).not.toContain(basename(file));
		expect(runbook.text).toContain("Copy EVERY file");
		expect(runbook.text).toContain("Other files in this skill");
	});
});

describe("the server version the component insists on", () => {
	it("is served by the daemon, in the add-on config and in the package, so setup never aborts with version_mismatch", () => {
		const minimum = /MIN_SERVER_VERSION = \((\d+), (\d+), (\d+)\)/.exec(read("const.py"))!.slice(1).map(Number) as [number, number, number];
		const served = VERSION.split(".").map(Number) as [number, number, number];
		expect(served[0] * 1e6 + served[1] * 1e3 + served[2]).toBeGreaterThanOrEqual(minimum[0] * 1e6 + minimum[1] * 1e3 + minimum[2]);
		for (const file of ["package.json", "package-lock.json"]) expect(JSON.parse(readFileSync(join(ROOT, file), "utf8")).version).toBe(VERSION);
		expect(/^## (\S+)$/m.exec(readFileSync(join(ROOT, "CHANGELOG.md"), "utf8"))?.[1]).toBe(VERSION);
		expect(readFileSync(join(ROOT, "jeffi", "config.yaml"), "utf8")).toContain(`version: "${VERSION}"`);
		expect(readFileSync(join(ROOT, "docs", "DEVELOPING.md"), "utf8")).toContain(`jeffi:${VERSION} --push`);
	});

	it("is this release: a new daemon minor raises the minimum, the manifest, the two texts that name it and the setup guide", () => {
		const minimum = /MIN_SERVER_VERSION = \((\d+), (\d+), (\d+)\)/.exec(read("const.py"))!.slice(1);
		const release = VERSION.split(".").slice(0, 2);
		expect(minimum.slice(0, 2)).toEqual(release);
		expect((JSON.parse(read("manifest.json")) as { version: string }).version.split(".").slice(0, 2)).toEqual(release);
		for (const file of ["strings.json", "translations/en.json"]) expect(read(file)).toContain(`version ${minimum.join(".")} or newer`);
		expect(readFileSync(join(SHIPPED, "..", "..", "SKILL.md"), "utf8")).toContain(`older than ${minimum.join(".")}`);
	});
});

describe("what the component sends", () => {
	it("probes GET /api/ha/ping and /api/health in the config flow, not the Assist endpoint", () => {
		const flow = read("config_flow.py");
		expect(flow).toContain("/api/ha/ping");
		expect(flow).toContain("/api/health");
		expect(flow).not.toContain("/api/assist/process");
		expect(flow).toContain("version_mismatch");
	});
});

describe("what Home Assistant needs from it", () => {
	it("loads the conversation agent and one platform for every kind of applet entity, and names both services", () => {
		const init = read("__init__.py");
		for (const platform of ["CONVERSATION", "SENSOR", "BINARY_SENSOR", "NUMBER", "TEXT", "SELECT", "BUTTON"]) {
			expect(init).toContain(`Platform.${platform},`);
			expect(files(SOURCE)).toContain(`${platform.toLowerCase()}.py`);
		}
		for (const service of ["run_applet", "get_applet_result"]) expect(read("services.yaml")).toContain(`${service}:`);
		// The event the server never starts an applet on for its own runs (src/applets/triggers.ts).
		expect(read("applets.py")).toContain('EVENT_FINISHED = "jeffi_applet_finished"');
	});

	it("is one entry, and describes every error and service in both string files", () => {
		expect(JSON.parse(read("manifest.json"))).toMatchObject({ single_config_entry: true });
		const strings = JSON.parse(read("strings.json")) as { config: { error: Record<string, string> }; services: Record<string, { fields: object }> };
		const translated = JSON.parse(read("translations/en.json")) as typeof strings;
		expect(translated).toEqual(strings);
		expect(Object.keys(strings.services.run_applet!.fields)).toEqual(["applet", "input", "wait", "timeout"]);
		expect(Object.keys(strings.services.get_applet_result!.fields)).toEqual(["run_id"]);
		expect(Object.keys(strings.config.error)).toEqual(expect.arrayContaining(["version_mismatch", "ha_disabled", "invalid_auth", "cannot_connect"]));
	});
});
