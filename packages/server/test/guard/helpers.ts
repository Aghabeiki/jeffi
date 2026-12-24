import { readFileSync } from "node:fs";
import type { CommandClass } from "@jeffi/shared/protocol";

export function loadJsonl<T>(name: string): T[] {
	return readFileSync(new URL(`./data/${name}`, import.meta.url), "utf8")
		.split("\n")
		.filter((l) => l.trim())
		.map((l, i) => {
			try {
				return JSON.parse(l) as T;
			} catch (e) {
				throw new Error(`${name}:${i + 1}: invalid JSON`, { cause: e });
			}
		});
}

export interface OpsRow {
	command: string;
	class: CommandClass;
	category: string;
}

/** Classes that mean "this is not provably read-only". */
export const NOT_READ: readonly CommandClass[] = ["write", "destructive", "dynamic", "unknown"];
