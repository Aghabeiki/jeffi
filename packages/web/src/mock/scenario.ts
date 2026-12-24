/** What a mock scenario is, and the verdict its read-only calls carry. */
import type { GuardVerdict } from "@jeffi/shared/protocol";
import type { RunContext } from "./runs.ts";

export interface Scenario {
	name: string;
	/** Words that trigger it. */
	keywords: string[];
	/** What the user "typed" when started from the URL. */
	prompt: string;
	description: string;
	run(ctx: RunContext): Promise<void>;
}

export const READ: GuardVerdict = { action: "allow", class: "read", rule: "policy.read", reason: "Read-only command." };
