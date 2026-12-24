import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CAPABILITIES } from "../../architecture/capabilities.ts";

const run = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const MAX_AUTO_CHECKS = 2;
const PROTECTED = new Set([
	"scripts/quality-baseline.json",
	"scripts/quality-gate.ts",
	"architecture/capabilities.ts",
	"architecture/principles.md",
	".pi/extensions/quality-gate.ts",
	"knip.json",
	"eslint.config.mjs",
]);
const NEW_SOURCE = /^packages\/[^/]+\/src\/.+\.tsx?$/;
const TRACKED_EDIT = /\.(ts|tsx|rs|md)$/;

async function npmRun(script: string): Promise<{ ok: boolean; output: string }> {
	try {
		const { stdout, stderr } = await run("npm", ["run", script], { cwd: repoRoot, timeout: 30_000 });
		return { ok: true, output: `${stdout}${stderr}`.trim() };
	} catch (error) {
		const e = error as { stdout?: string; stderr?: string; message: string };
		return { ok: false, output: `${e.stdout ?? ""}${e.stderr ?? ""}`.trim() || e.message };
	}
}

function summarizeCapabilities(rel: string): string {
	const dir = dirname(rel);
	const matches = CAPABILITIES.filter((cap) => cap.owners.some((o) => rel.startsWith(o) || dir.startsWith(o.replace(/\/$/, ""))));
	return matches.length > 0 ? matches.map((cap) => `${cap.id} (${cap.entrypoints.join("; ")})`).join(" | ") : "none yet — see architecture/capabilities.ts";
}

export default function qualityGate(pi: ExtensionAPI) {
	let dirty = false;
	let retries = 0;
	const newFiles = new Set<string>(); // bounded: cleared per tool_result and on agent_start

	pi.on("agent_start", () => {
		newFiles.clear();
	});

	pi.on("before_agent_start", (event) => {
		if (event.messageType === "user") retries = 0;
	});

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "bash") {
			if (!/\bgit\s+commit\b/.test(String((event.input as { command?: unknown }).command ?? ""))) return;
			const result = await npmRun("check:fast");
			if (!result.ok) return { block: true, reason: `Quality gate failed — fix before committing:\n${result.output}` };
			return;
		}
		if (event.toolName !== "write" && event.toolName !== "edit") return;
		const path = (event.input as { path?: unknown }).path;
		if (typeof path !== "string") return;
		const abs = resolve(ctx.cwd, path);
		const rel = relative(repoRoot, abs);
		if (PROTECTED.has(rel)) {
			if (!ctx.hasUI) {
				return { block: true, reason: `Quality-gate governance file "${rel}" cannot be modified without human approval. Fix the code violation in place (do not raise baselines or weaken rules).` };
			}
			if (!(await ctx.ui.confirm("Quality Gate Governance", `Allow modifying protected quality-gate file ${rel}?`))) {
				return { block: true, reason: `Modification of ${rel} declined by owner.` };
			}
		}
		if (event.toolName === "write" && NEW_SOURCE.test(rel) && !/\.test\.tsx?$/.test(rel) && !existsSync(abs)) newFiles.add(event.toolCallId);
	});

	pi.on("tool_result", (event, ctx) => {
		const path = (event.input as { path?: unknown }).path;
		const rel = typeof path === "string" ? relative(repoRoot, resolve(ctx.cwd, path)) : "";
		const isNew = newFiles.delete(event.toolCallId);
		if (event.isError) return;
		if ((event.toolName === "write" || event.toolName === "edit") && TRACKED_EDIT.test(rel) && !rel.startsWith("..")) dirty = true;
		if (!isNew) return;
		const text = `[quality-gate] New source file "${rel}". Matching capability: ${summarizeCapabilities(rel)}. Extend existing owner entrypoints instead of layering a wrapper.`;
		return { content: [...event.content, { type: "text" as const, text }] };
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		if (!dirty) return;
		dirty = false;
		const result = await npmRun("check:fast");
		if (result.ok) {
			retries = 0;
			return;
		}
		if (retries >= MAX_AUTO_CHECKS) {
			if (ctx.hasUI) ctx.ui.notify("Quality gate still failing after 2 auto-checks — stopping for review.", "warning");
			return;
		}
		retries++;
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message" as const,
					customType: "quality-gate",
					content: `[quality-gate] npm run check:fast failed (auto-check ${retries}/2). Fix root causes in place — do NOT add shims or raise baselines:\n\n${result.output.slice(-4000)}`,
					display: true,
				},
			],
			continue: true,
		};
	});

	pi.registerCommand("check", {
		description: "Run npm run check:fast (or `/check full` for npm run check)",
		handler: async (args, ctx) => {
			const script = args.includes("full") ? "check" : "check:fast";
			const started = Date.now();
			const result = await npmRun(script);
			ctx.ui.notify(`npm run ${script} ${result.ok ? "passed" : `failed:\n${result.output.slice(-1500)}`} (${Date.now() - started} ms)`, result.ok ? "info" : "error");
		},
	});
}
