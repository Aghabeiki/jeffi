/**
 * The browser's open network : containers join `jeffi-browser-net`, an ordinary IPv4 bridge with
 * inter-container communication off; an `--internal` network is never reused; an image that is not the browser's is
 * refused by name. Hermetic: a scripted docker runner.
 */
import { describe, expect, it } from "vitest";
import { availability, BROWSER_NETWORK, createBrowserNetworkEnsurer, type DockerResult, type DockerRunner, IMAGE_NETWORK_LABEL, runArgs } from "../src/browser/docker.ts";
import { browserConfig } from "./browser-helpers.ts";

const ok = (stdout = ""): DockerResult => ({ code: 0, stdout, stderr: "" });
const missing: DockerResult = { code: 1, stdout: "", stderr: "Error: No such network" };
const network = (over: Record<string, unknown> = {}): string => JSON.stringify([{ Driver: "bridge", Internal: false, EnableIPv6: false, Options: { "com.docker.network.bridge.enable_icc": "false" }, ...over }]);

/** A runner that answers `network inspect` from `existing` (then from what `create` made), recording every call. */
function runner(existing: string | undefined, created = network()): { run: DockerRunner; calls: string[][] } {
	const calls: string[][] = [];
	let made = false;
	const run: DockerRunner = async (args) => {
		calls.push(args);
		if (args[1] === "create") {
			made = true;
			return ok();
		}
		if (args[1] === "inspect") return made ? ok(created) : existing === undefined ? missing : ok(existing);
		return ok();
	};
	return { run, calls };
}

describe("the browser network", () => {
	it("runArgs puts the container on the new open network, with the hardening unchanged", () => {
		const args = runArgs({ name: "n", instance: "i", conversationId: "1", config: browserConfig({}), socketDir: "/s", filesDir: "/f", user: "1000:1000", lifetimeS: 60, locale: { timeZone: "UTC", language: "en-US" } });
		expect(BROWSER_NETWORK).toBe("jeffi-browser-net");
		expect(args[args.indexOf("--network") + 1]).toBe("jeffi-browser-net");
		expect(args).toEqual(expect.arrayContaining(["--cap-drop", "ALL", "--read-only", "no-new-privileges", "--pids-limit"]));
		expect(args).not.toContain("none");
	});

	it("creates it as a plain bridge with icc off (no --internal, no IPv6) when missing", async () => {
		const { run, calls } = runner(undefined);
		await createBrowserNetworkEnsurer(run)();
		const create = calls.find((c) => c[1] === "create")!;
		expect(create).toEqual(["network", "create", "--driver", "bridge", "-o", "com.docker.network.bridge.enable_icc=false", BROWSER_NETWORK]);
		expect(create).not.toContain("--internal");
		expect(create).not.toContain("--ipv6");
	});

	it("accepts the expected shape without creating anything", async () => {
		const { run, calls } = runner(network());
		await createBrowserNetworkEnsurer(run)();
		expect(calls.some((c) => c[1] === "create")).toBe(false);
	});

	it.each([
		["an --internal network", network({ Internal: true })],
		["a network with IPv6", network({ EnableIPv6: true })],
		["a network that lets containers talk to each other", network({ Options: { "com.docker.network.bridge.enable_icc": "true" } })],
		["another driver", network({ Driver: "overlay" })],
	])("refuses %s of the same name", async (_what, shape) => {
		await expect(createBrowserNetworkEnsurer(runner(shape).run)()).rejects.toThrow(/normal \(not --internal\) IPv4-only Docker bridge/);
	});

	it("refuses an image without the browser label by name, and accepts the browser image", async () => {
		const inspect = (label: string): DockerRunner => async (args) => {
			expect(args.join(" ")).toContain(IMAGE_NETWORK_LABEL);
			return ok(`${label}\n`);
		};
		expect(await availability(inspect(""), "nginx:latest")).toMatch(/nginx:latest is not a Jeffi browser image/);
		expect(await availability(inspect("open"), "jeffi-browser:1")).toBeUndefined();
	});
});
