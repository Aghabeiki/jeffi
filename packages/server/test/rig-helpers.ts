/**
 * The Docker sshd rig for the opt-in real-SSH tests: `rig/up.sh` writes rig/.state/rig-seed.json (hosts, ports, keys);
 * set RIG_SEED to it. Hosts are seeded into the test daemon's hosts database (testConfig) and the rig's `ops` key is
 * installed as the server's own SSH key (<data>/ssh/id_ed25519), which is what identity `none` logs in with.
 */
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HostConfig } from "../src/config/index.ts";
import { agentKeyPath } from "../src/hosts/store.ts";

export const RIG_SEED = process.env.RIG_SEED;

type Seed = { key: string; adminKey: string; hosts: { name: string; address: string; port: number; user: string; tier: HostConfig["tier"]; cwd?: string; tags?: string[] }[] };

export function rigSeed(file: string = RIG_SEED!): Seed {
	return JSON.parse(readFileSync(file, "utf8")) as Seed;
}

/** The rig hosts as code-built configs; `vault`: the two-tier split (reads as ops, approved writes as admin via vault item rig-admin). */
export function rigHosts(dataDir: string, options: { vault?: boolean; file?: string } = {}): HostConfig[] {
	const seed = rigSeed(options.file);
	mkdirSync(join(dataDir, "ssh"), { recursive: true, mode: 0o700 });
	copyFileSync(seed.key, agentKeyPath(dataDir));
	copyFileSync(`${seed.key}.pub`, `${agentKeyPath(dataDir)}.pub`);
	return seed.hosts.map((h) => ({
		name: h.name,
		host: h.address,
		port: h.port,
		user: h.user,
		tier: h.tier,
		tags: h.tags ?? [],
		...(h.cwd === undefined ? {} : { cwd: h.cwd }),
		identityFile: agentKeyPath(dataDir),
		...(options.vault ? { vaultIdentity: "rig-admin", privilegedUser: "admin" } : {}),
	}));
}
