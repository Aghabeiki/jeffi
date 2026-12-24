import { assistant, expect, focusedApproval, send, test, tool } from "../lib/fixtures.ts";
import { onRig, uniq } from "../lib/rig.ts";

test("a tool-using turn on rig-lab renders real remote output", async ({ app, daemon }) => {
	await send(app, "investigate rig-lab");
	await expect(assistant(app, "Investigated")).toBeVisible({ timeout: 30_000 });
	const uptime = tool(app, "uptime; df -h /");
	await expect(uptime).toHaveClass(/tool-ok/);
	await expect(uptime.locator(".out-pre")).toContainText("load average");
	await expect(uptime.locator(".out-pre")).toContainText("Filesystem");
	await expect(tool(app, "/srv/app/config/app.conf")).toContainText(/Read \d+ lines?/);
	const tail = tool(app, "tail -n 20");
	await expect(tail).toHaveClass(/tool-ok/);
	await expect(tail.locator(".out-pre")).toContainText("demo-app starting");
	await expect(app.locator(".host", { hasText: "rig-lab" })).toContainText("linux/");
	// read-only calls never ask
	await expect(app.locator(".approval")).toHaveCount(0);
	expect(daemon.audit().filter((r) => r.kind === "decision").length).toBeGreaterThanOrEqual(3);
});

test("an edit on rig-lab renders the real diff, without asking (lab write)", async ({ app }) => {
	const tag = uniq();
	await send(app, `edit rig-lab ${tag}`);
	await expect(assistant(app, `/tmp/e2e-${tag}.conf`)).toBeVisible({ timeout: 30_000 });
	const edit = app.locator(".tool", { has: app.locator(".tool-name", { hasText: /^Edit$/ }) });
	await expect(edit.locator(".tool-note")).toContainText(`Updated /tmp/e2e-${tag}.conf with 2 additions and 2 removals`);
	await expect(edit.locator(".diff-add")).toContainText(["mode=new", "workers=8"]);
	await expect(edit.locator(".diff-del")).toContainText(["mode=old", "workers=2"]);
	await expect(app.locator(".approval")).toHaveCount(0);
	expect(onRig("rig-lab", `cat /tmp/e2e-${tag}.conf`)).toBe("listen=80\nmode=new\nworkers=8\n");
});

test("a failing command shows the real error and exit code", async ({ app }) => {
	await send(app, "fail rig-lab");
	await expect(assistant(app, "does not exist")).toBeVisible({ timeout: 30_000 });
	const failed = tool(app, "cat /srv/app/config/missing.conf");
	await expect(failed).toHaveClass(/tool-error/);
	await expect(failed.locator(".out-pre")).toContainText("No such file or directory");
	await expect(failed.locator(".tool-exit")).toHaveText("✗ exit code 1");
});

test("a secret read asks for approval like any normal ask, and never runs when it is denied", async ({ app, daemon }) => {
	await send(app, "shadow rig-lab");
	const prompt = await focusedApproval(app);
	await expect(prompt).toContainText("/etc/shadow");
	await app.keyboard.press("3");
	await app.getByLabel("Note for the agent").press("Enter");
	await expect(assistant(app, "not allowed to read /etc/shadow")).toBeVisible({ timeout: 30_000 });
	await expect(app.locator(".approval")).toHaveCount(0);
	const decision = daemon.audit().find((r) => r.kind === "decision" && JSON.stringify(r).includes("/etc/shadow")) as { verdict: { action: string; class: string } };
	expect(decision.verdict).toMatchObject({ action: "ask", class: "unknown" });
});

test("secrets in commands and output are redacted in the UI and the audit log", async ({ app, daemon }) => {
	await send(app, "secret rig-lab");
	await expect(assistant(app, "values redacted")).toBeVisible({ timeout: 30_000 });
	const row = app.locator(".tool", { has: app.locator(".tool-name", { hasText: "Bash" }) }).last();
	await expect(row.locator(".out-pre")).toContainText("db_password=");
	const html = await app.content();
	expect(html).not.toContain("hunter2-e2e-secret");
	expect(html).not.toContain("AKIAE2EEXAMPLE0000000");
	const audit = daemon.auditText();
	expect(audit).toContain("db_password");
	expect(audit).not.toContain("hunter2-e2e-secret");
	expect(audit).not.toContain("AKIAE2EEXAMPLE0000000");
	expect(audit).not.toContain(daemon.session!);
});
