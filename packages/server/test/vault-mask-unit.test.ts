import { describe, expect, it } from "vitest";
import type { AuditRecord, Guard } from "../src/guard/types.ts";
import { MASK, maskingGuard, SecretMask } from "../src/vault/mask.ts";

function recordingGuard() {
	const audited: AuditRecord[] = [];
	const guard: Guard = {
		evaluate: () => ({ action: "allow", class: "read", rule: "t", reason: "t" }),
		redact: (t) => t,
		redactCode: (t) => t,
		audit: (r) => void audited.push(r),
	};
	return { guard, audited };
}
const record = (note: string): AuditRecord => ({ kind: "approval", at: 1, callId: "c", conversationId: "1", decision: "deny", note });

describe("maskingGuard audit", () => {
	it("masks a secret that ends in a backslash or holds a quote without breaking the record", () => {
		const mask = new SecretMask();
		mask.add(["pa55word\\", 'qu"ote-secret']);
		const { guard, audited } = recordingGuard();
		const g = maskingGuard(guard, mask);
		g.audit(record("a pa55word\\ b"));
		g.audit(record('x qu"ote-secret y'));
		expect(audited.map((r) => (r as { note: string }).note)).toEqual([`a ${MASK} b`, `x ${MASK} y`]);
	});
});

describe("known literals", () => {
	it("scrubs literals in redact() and audit records, ignoring short values", () => {
		const mask = new SecretMask();
		mask.setKnown(["zz-literal-model-key-42", "short"]);
		const { guard, audited } = recordingGuard();
		const g = maskingGuard(guard, mask);
		expect(g.redact("key=zz-literal-model-key-42 short")).toBe(`key=${MASK} short`);
		g.audit(record("zz-literal-model-key-42"));
		expect(JSON.stringify(audited)).not.toContain("zz-literal-model-key-42");
	});

	it("replaces the known set as a whole, keeps vault values, and masks JSON-escaped forms", () => {
		const mask = new SecretMask();
		mask.add(["vault-secret-1"]);
		mask.setKnown(['old-key-"quoted"-1']);
		expect(mask.apply('{"k":"old-key-\\"quoted\\"-1"}')).toBe(`{"k":"${MASK}"}`);
		mask.setKnown(["new-key-value-2"]);
		expect(mask.apply('old-key-"quoted"-1 new-key-value-2 vault-secret-1')).toBe(`old-key-"quoted"-1 ${MASK} ${MASK}`);
	});
});
