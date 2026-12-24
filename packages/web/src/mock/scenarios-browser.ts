/** Mock scenarios for the browser: browse, a passkey sign-in (vault locked or unlocked) and a vault login fill. */
import type { GuardVerdict } from "@jeffi/shared/protocol";
import { READ, type Scenario } from "./scenario.ts";

const browse: Scenario = {
	name: "browse",
	keywords: ["browse", "browser", "grafana"],
	prompt: "browse to the Grafana API dashboard",
	description: "the browser: navigate, snapshot (collapsed), screenshot, an approved click, a vault login fill, a download; watch it live in the panel",
	async run(x) {
		const origin = "https://grafana.lab.example";
		const lines = ["API latency p99: 2.9 s (since 12:58)", "Error rate: 0.4 %", "DB connections: 98 / 100"];
		const info = (action: string, extra: Record<string, unknown> = {}) => ({ browser: { action, origin, url: `${origin}/d/api`, title: "API overview - Grafana", ...extra } });
		const n = await x.call("browser", { action: "navigate", url: `${origin}/d/api` });
		x.commit();
		x.browser.open(x.convId, `${origin}/login`, "Grafana", ["Sign in to Grafana"]);
		await x.tool(n, { output: `Started a browser for this conversation. Opened:\n<untrusted source="browser:${origin}">\n${origin}/login — Grafana\n</untrusted>`, verdict: READ, info: { browser: { action: "navigate", origin, url: `${origin}/login`, title: "Grafana" } } });
		await x.say("Grafana wants a login. Filling the saved vault login **grafana** (you approve each use; I never see the values).");
		const f = await x.call("browser", { action: "fill_login", item: "grafana", submit: true });
		x.commit();
		const verdict: GuardVerdict = { action: "ask", class: "write", rule: "browser.fill", reason: "Interacts with a page. Filling a vault login needs the owner's approval every time." };
		const d = await x.approval(f, verdict, 30 * 60_000, "approval", { action: "fill", text: `Fill the username and password of vault item "grafana" into ${origin} and submit. The values go into the page only; the agent never sees them.`, items: ["grafana"], perUse: true }, { action: "fill_login", origin, target: 'e14 textbox "Password"' });
		if (d === "deny" || d === "expired") {
			await x.tool(f, { output: "Denied by owner.", isError: true, diagnostic: "blocked", verdict });
			await x.say("OK — not logging in.");
			x.commit();
			return;
		}
		await x.vaultUnlocked(f, `Fill vault item "grafana" into ${origin}`);
		x.browser.open(x.convId, `${origin}/d/api`, "API overview - Grafana", lines);
		await x.tool(f, { output: `Filled the username and password of vault item "grafana" into ${origin} and submitted the form. The values are not shown to you.`, verdict, approval: { decision: "allow_once", at: Date.now() }, info: info("fill_login") });
		const s = await x.call("browser", { action: "snapshot" });
		x.commit();
		const snap = [`- heading "API overview" level=1`, `- link "Home" [e3]`, `- button "Refresh" [e41]`, `- combobox "Time range" [e42] value="Last 6 hours"`, ...lines.map((l) => `- text: ${l}`), `- button "Download CSV" [e57]`];
		await x.tool(s, { output: `Snapshot of ${origin} (4 interactive elements):\n<untrusted source="browser:${origin}">\n${origin}/d/api — API overview - Grafana\n${snap.join("\n")}\n</untrusted>`, verdict: READ, info: info("snapshot", { elements: 4 }) });
		const shot = await x.call("browser", { action: "screenshot" });
		x.commit();
		await x.tool(shot, { output: "Screenshot of the page (1280x800 viewport).", verdict: READ, info: info("screenshot", { screenshot: x.browser.screenshot() }) });
		const c = await x.call("browser", { action: "click", ref: "e41" });
		x.commit();
		const write: GuardVerdict = { action: "ask", class: "write", rule: "policy.prod.write", reason: "Interacting with a page asks once per site." };
		const d2 = await x.approval(c, write, 30 * 60_000, "approval", undefined, { action: "click", origin, target: 'e41 button "Refresh"' });
		if (d2 === "deny" || d2 === "expired") {
			await x.tool(c, { output: "Denied by owner.", isError: true, diagnostic: "blocked", verdict: write });
		} else {
			await x.tool(c, { output: `Clicked e41 (button "Refresh"). Now on:\n<untrusted source="browser:${origin}">\n${origin}/d/api — API overview - Grafana\n</untrusted>`, verdict: write, approval: { decision: d2, at: Date.now() }, info: info("click") });
		}
		const dl = await x.call("browser", { action: "download", url: `${origin}/api/csv/latency` });
		x.commit();
		await x.tool(dl, { output: `Downloaded <untrusted source="browser:${origin}">latency.csv</untrusted> (18342 bytes).`, verdict: READ, info: info("download", { download: { name: "latency.csv", bytes: 18342 } }) });
		await x.say("p99 latency jumped to **2.9 s at 12:58**, with DB connections at **98/100** — the pool is saturated. The CSV is in this conversation's downloads.");
		x.commit();
	},
};

const passkeyScenario = (locked: boolean): Scenario => ({
	name: locked ? "passkey-locked" : "passkey",
	keywords: locked ? ["passkey locked"] : ["passkey"],
	prompt: locked ? "sign in to GitLab with my passkey (vault locked)" : "sign in to GitLab with my passkey",
	description: locked
		? "the browser: a page asks to sign in with a vault passkey while the vault is locked (the live view offers Unlock vault), then the card"
		: "the browser: a page asks to sign in with a vault passkey; the card (pick one of two items) and the live view note, then approve or deny",
	async run(x) {
		const origin = "https://gitlab.com";
		x.browser.open(x.convId, `${origin}/users/sign_in`, "Sign in · GitLab", ["Sign in to GitLab", "Sign in with passkey"]);
		await x.say("GitLab is open. I'll click **Sign in with passkey**; the site's own request is held until you approve it.");
		const click = await x.call("browser", { action: "click", ref: "e9" });
		x.commit();
		if (locked) {
			x.browser.passkey(x.convId, "locked");
			await new Promise((r) => setTimeout(r, 25_000));
		}
		x.browser.passkey(x.convId, "approval");
		const verdict: GuardVerdict = { action: "ask", class: "write", rule: "browser.passkey", reason: "Every use of a vault passkey needs your approval." };
		const d = await x.approval(
			click,
			verdict,
			30 * 60_000,
			"approval",
			{
				action: "passkey",
				text: "Pick the vault item whose passkey to use for gitlab.com.",
				items: ["GitLab (work)", "GitLab (personal)"],
				choices: [{ id: "work", label: "GitLab (work)" }, { id: "personal", label: "GitLab (personal)" }],
				perUse: true,
			},
			{ action: "passkey", origin },
		);
		x.browser.passkey(x.convId, undefined);
		if (d === "deny" || d === "expired") {
			await x.tool(click, { output: "The owner denied the passkey sign-in.", isError: true, diagnostic: "blocked", verdict });
			await x.say("OK — not signing in.");
			x.commit();
			return;
		}
		x.browser.open(x.convId, `${origin}/dashboard`, "Dashboard · GitLab", ["Welcome back"]);
		await x.tool(click, { output: `Clicked e9 (button "Sign in with passkey"). Passkey: Signed in to ${origin} with the passkey from vault item "GitLab (work)". The key is not shown to you.`, verdict, approval: { decision: "allow_once", at: Date.now() } });
		await x.say("Signed in to GitLab.");
		x.commit();
	},
});
const passkeyLocked = passkeyScenario(true);
const passkey = passkeyScenario(false);

/** The owner's "Fill from vault" (the live view's button raises the card; this scenario shows it in the chat for the screenshots and the tests). `plain`: an http page, where the button is off. */
const fillScenario = (plain: boolean): Scenario => ({
	name: plain ? "fill-http" : "fill",
	keywords: [plain ? "fillcard-http" : "fillcard"],
	prompt: plain ? "fillcard-http" : "fillcard",
	description: plain ? "the browser: Fill from vault is off on a page that is not https" : "the browser: the owner pressed Fill from vault on a sign-in page; the card (pick one of two saved logins) in the chat",
	async run(x) {
		const origin = plain ? "http://router.lan" : "https://gitlab.com";
		x.browser.open(x.convId, `${origin}/users/sign_in`, "Sign in", ["Sign in", "Username", "Password"]);
		if (plain) return void (await x.say("The router's page is plain http, so Fill from vault is off here."));
		const call = await x.call("browser", { action: "fill_login", command: "Fill a saved login into gitlab.com" });
		x.commit();
		const verdict: GuardVerdict = { action: "ask", class: "write", rule: "browser.fill", reason: "Every use of a vault login needs your approval." };
		const vault = { action: "login" as const, text: "Pick the saved login to fill into gitlab.com.", items: ["alex@work.example", "alex"], choices: [{ id: "0", label: "alex@work.example" }, { id: "1", label: "alex" }], perUse: true };
		const d = await x.approval(call, verdict, 30 * 60_000, "approval", vault, { action: "fill_login", origin });
		await x.tool(call, { output: d === "deny" || d === "expired" ? "You denied the fill." : "Filled username + password for gitlab.com.", verdict, ...(d === "deny" || d === "expired" ? { isError: true } : {}) });
		x.commit();
	},
});
const fillHttp = fillScenario(true);
const fillFromVault = fillScenario(false);

export const BROWSER_SCENARIOS: Scenario[] = [browse, passkeyLocked, passkey, fillHttp, fillFromVault];
