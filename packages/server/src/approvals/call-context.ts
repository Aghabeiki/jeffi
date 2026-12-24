/**
 * Durable per-call memo keys stored on each `pi-durable` `ToolTask` (`api.memo`, first-writer-wins in SQLite).
 *
 * Keeping every key in one zero-dependency leaf module lets the approval gate, host tools, browser tool, vault wait
 * tracker, and approval registry share the exact same durable keys without circular
 * imports or non-durable in-memory maps.
 */
export const CALL_MEMO = {
	verdict: "jeffi.verdict",
	decisionAudited: "jeffi.audit.decision",
	until: "jeffi.approval.until",
	untilCreated: "jeffi.approval.until.created",
	request: "jeffi.approval.request",
	approvalAudited: "jeffi.audit.approval",
	grant: "jeffi.approval.grant",
	outcomeAudited: "jeffi.audit.outcome",
	vaultUntil: "jeffi.vault.until",
	vaultUntilCreated: "jeffi.vault.until.created",
	vaultWait: "jeffi.vault.wait",
	/** "observer" | "privileged": which SSH identity the host tools use (written by the gate, read by tools/index.ts). */
	identity: "jeffi.vault.identity",
	/** The run (user message) the call belongs to, as a RunRef. */
	run: "jeffi.run",
	/** The scope an approval covered (`browser <origin>`, re-checked by browser/tool.ts when the call runs). */
	scope: "jeffi.approval.scope",
	/** The id `incident_log` gave an incident (one per call, so a rerun after a crash does not log it twice). */
	incidentId: "incident.id",
	/** The id of the memory entry a memory tool created (one per call). */
	memoryId: "memory.id",
	/** Canonical target when the call began as a first contact, else null. */
	targetFirst: "jeffi.target.first",
	/** `{ lines, fingerprints }` or `{ error }`: the first-contact scan the owner is shown (hosts/first-contact.ts). */
	targetScan: "jeffi.target.scan",
	/** The planned first-contact card (FirstContactApproval plus whether vault items still need looking up). */
	targetPlan: "jeffi.target.plan",
} as const;
