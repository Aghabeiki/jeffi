import { execFileSync } from "node:child_process";

export const CONTAINER: Record<string, string> = { "rig-lab": "jeffi-rig-lab", "rig-prod": "jeffi-rig-prod" };

/** Run a command inside a rig container as ops; returns stdout, or null when it exits non-zero. */
export function onRig(host: string, command: string): string | null {
	try {
		return execFileSync("docker", ["exec", "-u", "ops", CONTAINER[host]!, "sh", "-c", command], { stdio: ["ignore", "pipe", "ignore"] }).toString();
	} catch {
		return null;
	}
}

export const uniq = (): string => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
