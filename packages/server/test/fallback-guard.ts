/**
 * Test double for the guard: `createScriptedGuard()` lets a test script the verdicts. The server itself always runs the
 * real guard (src/guard, wired in main.ts).
 */
import type { GuardVerdict } from "@jeffi/shared/protocol";
import type { AuditRecord, Guard, GuardInput } from "../src/guard/types.ts";

const SECRET_PATTERNS: readonly [RegExp, string][] = [
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[REDACTED PRIVATE KEY]"],
	[/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED AWS KEY]"],
	[/\b(gh[pousr]_[A-Za-z0-9]{30,}|sk-[A-Za-z0-9_-]{20,}|xox[abpr]-[A-Za-z0-9-]{10,})\b/g, "[REDACTED TOKEN]"],
	[/(\bBearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED]"],
	[/((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s"',;]+)/gi, "$1[REDACTED]"],
];

export function basicRedact(text: string): string {
	let out = text;
	for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
	return out;
}

export interface ScriptedGuard extends Guard {
	readonly records: AuditRecord[];
	readonly inputs: GuardInput[];
	/** Replace the decision function. */
	decide: (input: GuardInput) => GuardVerdict;
}

/** A test guard: `decide` scripts verdicts (default: allow everything as read). Records inputs and audit records. */
export function createScriptedGuard(decide?: (input: GuardInput) => GuardVerdict): ScriptedGuard {
	const guard: ScriptedGuard = {
		records: [],
		inputs: [],
		decide: decide ?? (() => ({ action: "allow", class: "read", rule: "test.allow", reason: "allowed in tests" })),
		evaluate(input) {
			guard.inputs.push(input);
			return guard.decide(input);
		},
		redact: basicRedact,
		redactCode: basicRedact,
		audit(record) {
			guard.records.push(record);
		},
	};
	return guard;
}
