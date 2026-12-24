import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { HostConfig } from "../src/config/index.ts";
import { HostManager } from "../src/hosts/manager.ts";
import { agentKeyPath, ensureAgentKey, HostStore } from "../src/hosts/store.ts";
import { TrustStore } from "../src/hosts/trust.ts";
import { SettingsDb } from "../src/store/db.ts";
import { removeDir, tempDir } from "./helpers.ts";

let dir: string;
const path = process.env.PATH;
beforeEach(async () => {
	dir = await tempDir("jeffi-agentkey-");
});
afterEach(async () => {
	process.env.PATH = path;
	await removeDir(dir);
});

/** A `ssh-keygen` that takes `seconds` and counts its runs. */
function slowKeygen(seconds: number): string {
	const bin = join(dir, "bin");
	mkdirSync(bin);
	const counter = join(dir, "runs");
	writeFileSync(
		join(bin, "ssh-keygen"),
		`#!/bin/sh\necho x >> "${counter}"\nsleep ${seconds}\nwhile [ $# -gt 0 ]; do [ "$1" = "-f" ] && f="$2"; shift; done\necho PRIVATE > "$f"\necho "ssh-ed25519 AAAA jeffi" > "$f.pub"\n`,
	);
	chmodSync(join(bin, "ssh-keygen"), 0o755);
	process.env.PATH = `${bin}:${path}`;
	return counter;
}

describe("Jeffi's own SSH key", () => {
	it("is made without blocking the event loop, once for concurrent callers", async () => {
		const counter = slowKeygen(0.4);
		let ticks = 0;
		const timer = setInterval(() => ticks++, 20);
		const [a, b] = await Promise.all([ensureAgentKey(dir), ensureAgentKey(dir)]);
		clearInterval(timer);
		expect(ticks).toBeGreaterThan(5); // the loop kept running while ssh-keygen slept
		expect(a).toEqual({ path: agentKeyPath(dir), publicKey: "ssh-ed25519 AAAA jeffi" });
		expect(b).toEqual(a);
		expect(readFileSync(counter, "utf8").trim().split("\n")).toHaveLength(1);
		expect(statSync(join(dir, "ssh")).mode & 0o777).toBe(0o700);
		expect(await ensureAgentKey(dir)).toEqual(a); // an existing key is not made again
		expect(readFileSync(counter, "utf8").trim().split("\n")).toHaveLength(1);
	});

	it("says why there is no key instead of throwing", async () => {
		process.env.PATH = join(dir, "empty");
		const key = await ensureAgentKey(dir);
		expect(key).toMatchObject({ path: agentKeyPath(dir), error: expect.stringContaining("cannot create Jeffi's SSH key") });
		expect(key.publicKey).toBeUndefined();
	});
});

describe("a host that logs in with Jeffi's key waits for the key", () => {
	it("the first connect on a fresh data dir does not start before ssh-keygen is done, and a failed key is a readable refusal", async () => {
		slowKeygen(0.3);
		const db = SettingsDb.open(dir);
		try {
			let started = false;
			const store = new HostStore(db.db);
			const host: HostConfig = { name: "web-1", host: "10.0.0.7", tier: "prod", tags: [], identityFile: agentKeyPath(dir) };
			const manager = new HostManager({
				hosts: [host],
				dataDir: dir,
				store,
				trust: new TrustStore(db.db),
				log: () => undefined,
				envFactory: async () => {
					started = existsSync(agentKeyPath(dir)) && existsSync(`${agentKeyPath(dir)}.pub`);
					return {} as ExecutionEnv;
				},
			});
			await manager.env("web-1");
			expect(started).toBe(true); // the key was on disk when the first connection began
			await manager.close();
		} finally {
			db.close();
		}
	});

	it("refuses with why when the key cannot be made", async () => {
		process.env.PATH = join(dir, "empty");
		const db = SettingsDb.open(dir);
		try {
			const manager = new HostManager({
				hosts: [{ name: "web-1", host: "10.0.0.7", tier: "prod", tags: [], identityFile: agentKeyPath(dir) }],
				dataDir: dir,
				store: new HostStore(db.db),
				trust: new TrustStore(db.db),
				log: () => undefined,
				envFactory: async () => ({}) as ExecutionEnv,
			});
			await expect(manager.env("web-1")).rejects.toThrow(/cannot create Jeffi's SSH key/);
			await manager.close();
		} finally {
			db.close();
		}
	});
});
