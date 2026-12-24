/** Mock approval answers for `dev:mock`: which parked calls one `approve` frame answers, and the standing approval it leaves. */
import type { ApprovalRequest, GrantInfo } from "@jeffi/shared/protocol";

const scopeOf = (r: ApprovalRequest) => /^mcp__(.+?)__/.exec(r.tool)?.[1] ?? r.host ?? r.tool;

/** The ids to answer: the frame's own, plus (for a standing approval) every other grantable call on the same host or MCP server in the conversation. */
export function answeredApprovalIds(pending: ReadonlyMap<string, { req: ApprovalRequest }>, lead: ApprovalRequest, listed: readonly string[], standing: boolean): Set<string> {
	const ids = new Set(listed);
	if (standing) for (const [id, q] of pending) if (q.req.grant && q.req.verdict.class !== "destructive" && q.req.conversationId === lead.conversationId && scopeOf(q.req) === scopeOf(lead)) ids.add(id);
	return ids;
}

export function standingGrant(id: string, r: ApprovalRequest, g: NonNullable<ApprovalRequest["grant"]>, now: number): GrantInfo {
	return { id, conversationId: r.conversationId, tool: r.tool, ...(r.host ? { host: r.host } : {}), class: r.verdict.class, createdAt: now, expiresAt: now + (g.idleMinutes ?? g.minutes) * 60_000, limitAt: now + g.minutes * 60_000, ...(g.idleMinutes === undefined ? {} : { idleMinutes: g.idleMinutes }), ...(g.scope === "run" ? { runOnly: true } : {}) };
}
