/**
 * The write-applets runbook against the code, and its three examples. The action answers have the shapes of Home
 * Assistant's documentation, Sure's answers those of its API documentation; the daycare app is the example's invention.
 */
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { AppletDetail, AppletTrigger } from "@jeffi/shared/protocol";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { checkDraft } from "../src/applets/draft-check.ts";
import { parseContent } from "../src/applets/model.ts";
import type { HaSnapshot } from "../src/ha/types.ts";
import { BUILTIN_SKILLS_DIR } from "../src/memory/skills.ts";
import { appletRig } from "./applets-rig.ts";
import { ADMIN, content, fullRuns, SAM, serviceRig } from "./applets-service-rig.ts";
import { answer } from "./helpers.ts";

const RUNBOOK_DIR = join(BUILTIN_SKILLS_DIR, "write-applets");
const RUNBOOK = readFileSync(join(RUNBOOK_DIR, "SKILL.md"), "utf8");
const block = (text: string, tag: string) => new RegExp(`\n\`\`\`${tag}\n([\\s\\S]*?)\n\`\`\``).exec(text)?.[1];

/** One of the runbook's examples, checked as a draft is. */
function example(name: string) {
	const text = readFileSync(join(RUNBOOK_DIR, "examples", `${name}.md`), "utf8");
	const forPerson = block(text, "js forPerson");
	const content = parseContent({ settings: JSON.parse(block(text, "json settings")!), run: block(text, "js run"), ...(forPerson === undefined ? {} : { forPerson }) });
	checkDraft(content);
	return content;
}

const FAMILY_BUDGET = example("family-budget");
const DAYCARE = example("daycare");
const { run: MORNING_BRIEF, forPerson: MORNING_BRIEF_FOR_PERSON = "" } = example("morning-brief");

const closers: (() => void)[] = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
});

interface Request {
	method: string;
	url: URL;
	headers: IncomingMessage["headers"];
	body: any;
}

/** A local server; an applet's https addresses are sent to it, and `seen` keeps the host they named. */
async function webApp(answer: (request: Request) => [status: number, body: unknown, location?: string]) {
	const seen: Request[] = [];
	const server = createServer((req, res) => {
		let text = "";
		req.on("data", (chunk) => (text += chunk));
		req.on("end", () => {
			const url = new URL(req.url!, `https://${req.headers["x-host"]}`);
			const request = { method: req.method!, url, headers: req.headers, body: text ? JSON.parse(text) : undefined };
			seen.push(request);
			const [status, body, location] = answer(request);
			// Status 0: the connection drops with no answer.
			if (status === 0) return void res.destroy();
			res.writeHead(status, { "content-type": "application/json", ...(location === undefined ? {} : { location }) }).end(JSON.stringify(body));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	closers.push(() => void server.close());
	const port = (server.address() as AddressInfo).port;
	const local: typeof fetch = (input, init) => {
		const url = new URL(String(input));
		const headers = new Headers(init?.headers);
		headers.set("x-host", url.host);
		return fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, { ...init, headers });
	};
	return { seen, fetch: local };
}

/** An example, approved and started in the service, with its secrets and the service calls it makes. */
async function installed(applet: ReturnType<typeof example>, site: typeof fetch, secrets: Record<string, string>) {
	const rig = serviceRig({ fetch: site });
	for (const [name, value] of Object.entries(secrets)) rig.settings.secrets.set(`applets/${name}`, value);
	const actions: unknown[][] = [];
	const home = { calendar: "off" };
	const connect = ({ service, home: { ha, connect: up } }: ReturnType<typeof rig.open>) => {
		ha.subsetOf = ([id]) => ({ connected: true, states: [{ entity_id: id!, state: home.calendar, attributes: {}, last_changed: "" }] }) as unknown as HaSnapshot;
		ha.callService = async (domain, action, data) => (actions.push([`${domain}.${action}`, data]), null);
		up();
		service.listen();
	};
	let service = rig.service;
	connect(rig);
	const { id, version } = rig.approved(applet);
	service.start(id, version);
	/** One run to its end. */
	const run = async (kind: "schedule" | "button" | "manual" = "schedule") => {
		if (kind === "manual") service.testRun(id, version);
		else service.trigger(id, kind, kind === "button" ? { button: "add" } : undefined);
		for (;;) {
			const { running, waiting } = service.read(id, ADMIN) as AppletDetail;
			if (!running && waiting === 0) return fullRuns(service, id)[0]!;
			await new Promise((wake) => setTimeout(wake, 2));
		}
	};
	const restart = () => {
		const next = rig.restart();
		service = next.service;
		connect(next);
	};
	const later = (ms: number) => (rig.clock.at += ms);
	/** Everything an admin can read of the applet: its runs with results, logs and errors, and its sensors. */
	const everything = () => JSON.stringify([fullRuns(service, id), service.read(id, ADMIN)]);
	const sensors = () => Object.fromEntries((service.read(id, ADMIN) as AppletDetail).entities.map((e) => [e.id.split("_").at(-1), e.value]));
	const attributes = (key: string) => (service.read(id, ADMIN) as AppletDetail).entities.find((e) => e.id.endsWith(`_${key}`))?.attributes;
	const set = (inputs: Record<string, unknown>) => {
		for (const [key, value] of Object.entries(inputs)) service.setInput(id, key, value);
	};
	const store = () => service.state(id, version).store;
	return { actions, home, run, restart, later, everything, sensors, attributes, set, store };
}

/** Sure's household budget as its API documents it: the lists hold no spending, and `external_id` saves once. */
async function sure() {
	const categories = [
		{ id: "line-food", category: { id: "cat-food", name: "Groceries" }, budgeted: 40000, spent: 10010 },
		{ id: "line-car", category: { id: "cat-car", name: "Transport" }, budgeted: 10000, spent: 0 },
	];
	const transactions: Record<string, any>[] = [];
	const faults = { down: false, lostAnswer: false, downOnceSaved: false, noId: false, moved: false, cut: false, refused: false };
	const spent = (line: (typeof categories)[number]) => line.spent + transactions.filter((t) => t.category_id === line.category.id).reduce((sum, t) => sum + Math.round(t.amount * 100), 0);
	const summary = { id: "budget-dec", currency: "EUR", current: true, owner: null, budgeted_spending_cents: 50000 };
	const line = ({ id, category, budgeted }: (typeof categories)[number]) => ({ id, budget_id: summary.id, category, budgeted_spending_cents: budgeted });
	const answer = ({ method, url, headers, body }: Request): [number, unknown, string?] => {
		if (headers["x-api-key"] !== "sure-key-4417") return [401, { error: "unauthorized" }];
		if (faults.down) return [500, { error: "internal_server_error" }];
		const path = url.pathname.replace("/api/v1/", "");
		const november = { ...summary, id: "budget-nov", current: false };
		if (path === "budgets") return [200, { budgets: [november, { ...summary, id: "budget-sam", owner: { id: "sam", name: "Sam" } }, summary] }];
		if (path === "budgets/budget-dec") {
			const total = categories.reduce((sum, c) => sum + spent(c), 0);
			return [200, { ...summary, actual_spending_cents: total, available_to_spend_cents: 50000 - total }];
		}
		if (path === "budget_categories") return [200, { budget_categories: url.searchParams.get("budget_id") === summary.id ? categories.map(line) : [] }];
		const one = categories.find((c) => path === `budget_categories/${c.id}`);
		if (one) return [200, { ...line(one), actual_spending_cents: spent(one), available_to_spend_cents: one.budgeted - spent(one) }];
		if (method === "GET" && (path === "transactions" || path === "moved")) return [200, { transactions }];
		if (method === "POST" && path === "transactions") {
			if (faults.moved) return [301, {}, "/api/v1/moved"];
			if (faults.refused) return [422, { error: "validation_failed" }];
			const { transaction } = body;
			if (!categories.some((c) => c.category.id === transaction.category_id)) return [422, { error: "validation_failed" }];
			const same = transaction.external_id === undefined ? undefined : transactions.find((t) => t.external_id === transaction.external_id && t.source === transaction.source && t.account_id === transaction.account_id);
			const saved = same ?? { id: `tx-${transactions.length + 1}`, ...transaction };
			if (!same) transactions.push(saved);
			faults.down ||= faults.downOnceSaved;
			if (faults.noId) return [200, undefined];
			if (faults.cut) return [0, undefined];
			return faults.lostAnswer ? [502, {}] : [same ? 200 : 201, saved];
		}
		return [404, { error: "not_found" }];
	};
	return { ...(await webApp(answer)), transactions, faults };
}

const COFFEE = { amount: 4.35, what: "Coffee beans", category: "Groceries" };
const SAVED_ALREADY = "This expense was saved less than 2 minutes ago, so it was not added again";
const MAYBE_SAVED = "The expense may have been saved. Press Add expense again now, or check in Sure first.";
const UNCONFIRMED = "Sure did not confirm the expense. Look there before you add it again";
const REFUSED = "Sure refused the expense, so this press did not save it: sure.example.com answered with an error (422 Unprocessable Entity)";

describe("Family budget", () => {
	async function budget() {
		const app = await sure();
		return { app, ...(await installed(FAMILY_BUDGET, app.fetch, { sure_api_key: "sure-key-4417" })) };
	}

	it("shows the household's budget, spent and left, with what is left in each category", async () => {
		const rig = await budget();
		expect(await rig.run()).toMatchObject({ ok: true, value: "399.90 EUR left", steps: [{ name: "Refresh", status: "ok" }] });
		expect(rig.sensors()).toMatchObject({ budget: 500, spent: 100.1, left: 399.9 });
		expect(rig.attributes("left")).toEqual({ Groceries: 299.9, Transport: 100 });
		expect(rig.app.seen[0]!.url.host).toBe("sure.example.com");
		expect(rig.app.seen[0]!.url.search).toBe("?start_date=2026-10-20&per_page=100");
		expect(rig.everything()).not.toContain("sure-key-4417");
	});

	it("adds an expense with today's date in the category's own id, and the sensors are right at once", async () => {
		const rig = await budget();
		rig.set(COFFEE);
		expect(await rig.run("button")).toMatchObject({ ok: true, value: "395.55 EUR left", steps: [{ name: "Add expense" }, { name: "Refresh" }] });
		expect(rig.app.transactions).toEqual([
			{ id: "tx-1", account_id: "00000000-0000-0000-0000-000000000000", date: "2026-12-21", amount: 4.35, name: "Coffee beans", nature: "expense", category_id: "cat-food", external_id: expect.stringMatching(/^jeffi-\d+$/), source: "jeffi" },
		]);
		expect(rig.sensors()).toMatchObject({ spent: 104.45, left: 395.55 });
		expect(rig.everything()).not.toContain("sure-key-4417");
	});

	it("refuses the same entry for 2 minutes, and allows it again after them", async () => {
		const rig = await budget();
		rig.set(COFFEE);
		await rig.run("button");
		rig.later(100_000);
		expect(await rig.run("button")).toMatchObject({ ok: false, error: SAVED_ALREADY });
		expect(rig.app.transactions).toHaveLength(1);
		rig.later(21_000);
		expect(await rig.run("button")).toMatchObject({ ok: true });
		expect(rig.app.transactions).toHaveLength(2);
	});

	it("saves once when Sure's answer was lost and the button is pressed again", async () => {
		const rig = await budget();
		rig.set(COFFEE);
		rig.app.faults.lostAnswer = true;
		expect(await rig.run("button")).toMatchObject({ ok: false, error: `${MAYBE_SAVED} (sure.example.com answered with an error (502 Bad Gateway))` });
		rig.app.faults.lostAnswer = false;
		rig.later(180_000);
		expect(await rig.run("button")).toMatchObject({ ok: true });
		expect(rig.app.transactions).toHaveLength(1);
	});

	it("says that the expense may be saved when the connection drops before the answer", async () => {
		const rig = await budget();
		rig.set(COFFEE);
		rig.app.faults.cut = true;
		const lost = await rig.run("button");
		expect(lost).toMatchObject({ ok: false });
		expect(lost.error).toMatch(new RegExp(`^${MAYBE_SAVED.replaceAll(".", "\\.")} \\(sure\\.example\\.com could not be reached: .+\\)$`));
		expect(rig.app.transactions).toHaveLength(1);
	});

	it("says that this press saved nothing when Sure refuses the expense", async () => {
		const rig = await budget();
		rig.set(COFFEE);
		rig.app.faults.refused = true;
		expect(await rig.run("button")).toMatchObject({ ok: false, error: REFUSED });
		expect(rig.app.transactions).toEqual([]);
	});

	it("speaks only for this press when Sure refuses after a lost answer", async () => {
		const rig = await budget();
		rig.set(COFFEE);
		rig.app.faults.lostAnswer = true;
		await rig.run("button");
		rig.app.faults.refused = true;
		expect(await rig.run("button")).toMatchObject({ ok: false, error: REFUSED });
		expect(rig.app.transactions).toHaveLength(1);
	});

	it("fails on an answer without an id, and sends the same external_id at the next press", async () => {
		const rig = await budget();
		rig.set(COFFEE);
		rig.app.faults.noId = true;
		expect(await rig.run("button")).toMatchObject({ ok: false, error: UNCONFIRMED });
		rig.app.faults.noId = false;
		rig.later(180_000);
		expect(await rig.run("button")).toMatchObject({ ok: true });
		expect(rig.app.transactions).toHaveLength(1);
		expect(rig.everything()).not.toContain("sure-key-4417");
	});

	it("fails when a redirect turned the POST into a GET, so nothing was saved", async () => {
		const rig = await budget();
		rig.set(COFFEE);
		rig.app.faults.moved = true;
		expect(await rig.run("button")).toMatchObject({ ok: false, error: UNCONFIRMED });
		expect(rig.app.seen.at(-1)).toMatchObject({ method: "GET" });
		expect(rig.app.transactions).toEqual([]);
		expect(rig.everything()).not.toContain("sure-key-4417");
	});

	it("says that the expense was saved when only the refresh after it failed", async () => {
		const rig = await budget();
		rig.set(COFFEE);
		rig.app.faults.downOnceSaved = true;
		const failed = "The expense was saved, but the sensors were not updated: sure.example.com answered with an error (500 Internal Server Error)";
		expect(await rig.run("button")).toMatchObject({ ok: false, error: failed });
		Object.assign(rig.app.faults, { down: false, downOnceSaved: false });
		expect(await rig.run("button")).toMatchObject({ ok: false, error: SAVED_ALREADY });
		expect(rig.app.transactions).toHaveLength(1);
		expect(rig.everything()).not.toContain("sure-key-4417");
	});

	it("books on Home Assistant's date when the UTC date is still the day before", async () => {
		const rig = await budget();
		rig.set(COFFEE);
		// 23:30 UTC on the 21st is the 22nd in Amsterdam.
		rig.later(16.5 * 3_600_000);
		expect(await rig.run("button")).toMatchObject({ ok: true });
		expect(rig.app.transactions).toMatchObject([{ date: "2026-12-22" }]);
	});

	it.each<[string, Record<string, unknown>, string]>([
		["an empty form", {}, "Fill in the amount and what it was, then press Add expense"],
		["an amount below a cent", { amount: 0.001, what: "Coffee" }, "Fill in the amount and what it was, then press Add expense"],
		["a blank text", { amount: 3, what: "  " }, "Fill in the amount and what it was, then press Add expense"],
		["a category the budget does not have", { amount: 3, what: "Pizza", category: "Restaurants" }, 'The budget in Sure has no category "Restaurants"'],
	])("saves nothing for %s", async (_what, form, error) => {
		const rig = await budget();
		rig.set(form);
		expect(await rig.run("button")).toMatchObject({ ok: false, error });
		expect(rig.app.transactions).toEqual([]);
	});

	it("fails on a server error, and keeps the last values", async () => {
		const rig = await budget();
		await rig.run();
		rig.app.faults.down = true;
		expect(await rig.run()).toMatchObject({ ok: false, error: "sure.example.com answered with an error (500 Internal Server Error)", steps: [{ status: "failed" }] });
		expect(rig.sensors()).toMatchObject({ left: 399.9 });
		expect(rig.everything()).not.toContain("sure-key-4417");
	});
});

/** The invented daycare app: a login that answers with a token for an hour, messages and a schedule. */
async function daycareApp() {
	const app = {
		password: "sunny-4417",
		logins: 0,
		token: "",
		down: false,
		messages: [{ id: "m1", title: "Old news", text: "Closed last Friday." }],
		events: [{ id: "e1", title: "Zoo trip", start: "2026-12-23T09:00:00+01:00", end: "2026-12-23T12:00:00+01:00" }],
	};
	const answer = ({ url, headers, body }: Request): [number, unknown] => {
		if (app.down) return [503, {}];
		if (url.pathname === "/api/login") {
			if (body.username !== "parent@home.test" || body.password !== app.password) return [401, {}];
			app.token = `daycare-token-${++app.logins}`;
			return [200, { token: app.token, expires_in: 3600 }];
		}
		if (headers.authorization !== `Bearer ${app.token}`) return [401, {}];
		return [200, url.pathname === "/api/messages" ? { messages: app.messages } : { events: app.events }];
	};
	return { ...(await webApp(answer)), app };
}

const PICKUP = { id: "m2", title: "Pickup", text: "Please bring boots tomorrow." };
const ZOO = ["calendar.create_event", { summary: "Zoo trip", start_date_time: "2026-12-23T09:00:00+01:00", end_date_time: "2026-12-23T12:00:00+01:00" }];

describe("Daycare", () => {
	async function daycare() {
		const site = await daycareApp();
		const rig = await installed(DAYCARE, site.fetch, { daycare_user: "parent@home.test", daycare_password: "sunny-4417" });
		const phones = () => rig.actions.filter(([action]) => action === "notify.family").map(([, data]) => data);
		const calendar = () => rig.actions.filter(([action]) => action === "calendar.create_event");
		/** No password or token anywhere; no message text either, but in what a test run records of its calls. */
		const kept = () => {
			const all = rig.everything();
			for (const hidden of ["sunny-4417", "changed-4417", "daycare-token"]) expect(all).not.toContain(hidden);
			const outsideCalls = JSON.stringify(JSON.parse(all), (key, value: unknown) => (key === "sent" || key === "answer" ? undefined : value));
			for (const hidden of [PICKUP.text, "Closed last Friday."]) expect(outsideCalls).not.toContain(hidden);
		};
		return { ...rig, site, app: site.app, phones, calendar, kept };
	}

	it("sends nothing old on its first run, and a new message once", async () => {
		const rig = await daycare();
		expect(await rig.run()).toMatchObject({ ok: true, steps: [{ name: "Messages" }, { name: "Schedule" }] });
		expect(rig.phones()).toEqual([]);
		rig.app.messages.push(PICKUP);
		await rig.run();
		await rig.run();
		expect(rig.phones()).toEqual([{ title: "Pickup", message: PICKUP.text }]);
		expect(rig.site.seen[0]!.url.host).toBe("daycare.example.com");
		rig.kept();
	});

	it("sends the first message of an app that had none", async () => {
		const rig = await daycare();
		rig.app.messages.length = 0;
		await rig.run();
		rig.app.messages.push(PICKUP);
		await rig.run();
		expect(rig.phones()).toHaveLength(1);
	});

	it("logs in once while the token lasts, and again when it expired", async () => {
		const rig = await daycare();
		await rig.run();
		await rig.run();
		expect(rig.app.logins).toBe(1);
		rig.later(3_600_000);
		await rig.run();
		expect(rig.app.logins).toBe(2);
		rig.kept();
	});

	it("logs in once more on a 401", async () => {
		const rig = await daycare();
		await rig.run();
		rig.app.token = "ended-by-the-app";
		expect(await rig.run()).toMatchObject({ ok: true });
		expect(rig.app.logins).toBe(2);
		rig.kept();
	});

	const REFUSED_LOGIN = "The daycare refused the login. Correct the secrets, then press Run now";

	it("sends a refused password once, and tells the phones what to do", async () => {
		const rig = await daycare();
		rig.app.password = "changed-4417";
		// Two polls, a day apart: a run is what costs time.
		for (let poll = 0; poll < 2; poll++) {
			expect(await rig.run()).toMatchObject({ ok: false, error: REFUSED_LOGIN });
			rig.later(24 * 3_600_000);
		}
		expect(rig.site.seen.filter((r) => r.url.pathname === "/api/login")).toHaveLength(1);
		expect(rig.phones()).toEqual([{ message: `The daycare check failed: ${REFUSED_LOGIN}` }]);
		rig.kept();
	});

	it("tries a refused password again only on Run now", async () => {
		const rig = await daycare();
		rig.app.password = "changed-4417";
		await rig.run();
		rig.app.password = "sunny-4417";
		expect(await rig.run("manual")).toMatchObject({ ok: true });
		rig.later(3_600_000);
		expect(await rig.run()).toMatchObject({ ok: true });
		expect(rig.site.seen.filter((r) => r.url.pathname === "/api/login")).toHaveLength(3);
		expect(rig.phones()).toHaveLength(1);
		rig.kept();
	});

	it("tells a failure again once it worked in between", async () => {
		const rig = await daycare();
		for (const down of [true, false, true]) {
			rig.app.down = down;
			await rig.run();
		}
		expect(rig.phones()).toHaveLength(2);
		rig.kept();
	});

	const DOWN = "daycare.example.com answered with an error (503 Service Unavailable)";

	it("tries a server error at the login again", async () => {
		const rig = await daycare();
		rig.app.down = true;
		await rig.run();
		expect(await rig.run()).toMatchObject({ ok: false, error: DOWN });
		expect(rig.site.seen.map((r) => r.url.pathname)).toEqual(["/api/login", "/api/login"]);
		expect(rig.phones()).toEqual([{ message: `The daycare check failed: ${DOWN}` }]);
		rig.kept();
	});

	it("still says what to do when the login is refused after a server error", async () => {
		const rig = await daycare();
		rig.app.down = true;
		await rig.run();
		rig.app.down = false;
		rig.app.password = "changed-4417";
		await rig.run();
		await rig.run();
		expect(rig.site.seen).toHaveLength(2);
		expect(rig.phones()).toEqual([{ message: `The daycare check failed: ${DOWN}` }, { message: `The daycare check failed: ${REFUSED_LOGIN}` }]);
		rig.kept();
	});

	// The example remembers 5000 ids; with 500, as it once did, the next run repeats what is over.
	const many = <T extends object>(one: T, prefix: string) => Array.from({ length: 501 }, (_, i) => ({ ...one, id: `${prefix}${501 - i}` }));

	it("sends nothing old when the app lists 501 messages", async () => {
		const rig = await daycare();
		rig.app.messages = many(rig.app.messages[0]!, "m");
		rig.app.events = [];
		await rig.run();
		await rig.run();
		expect(rig.phones()).toEqual([]);
		rig.kept();
	});

	it("adds no entry twice among 501", async () => {
		const rig = await daycare();
		rig.app.events = many(rig.app.events[0]!, "e");
		// All but the last were added before: a call for each of 500 is what costs time.
		rig.store().set("events", rig.app.events.slice(0, 500).map((e) => e.id));
		await rig.run();
		await rig.run();
		expect(rig.calendar()).toHaveLength(1);
		rig.kept();
	});

	it("puts each schedule entry into the calendar once, also after a restart", async () => {
		const rig = await daycare();
		await rig.run();
		rig.restart();
		await rig.run();
		expect(rig.calendar()).toEqual([ZOO]);
		rig.app.events.push({ id: "e2", title: "Photo day", start: "2027-01-05T09:00:00+01:00", end: "2027-01-05T10:00:00+01:00" });
		await rig.run();
		expect(rig.calendar()).toHaveLength(2);
	});

	it("adds nothing to an unavailable calendar, and does so when it is back", async () => {
		const rig = await daycare();
		rig.home.calendar = "unavailable";
		expect(await rig.run()).toMatchObject({ ok: false, error: "calendar.family is unavailable" });
		expect(rig.calendar()).toEqual([]);
		rig.home.calendar = "off";
		await rig.run();
		expect(rig.calendar()).toEqual([ZOO]);
	});
});

const RESPONSES = {
	"calendar.get_events": { "calendar.family": { events: [{ summary: "Parents evening", start: "2026-12-22T19:00:00+01:00", end: "2026-12-22T20:00:00+01:00" }] } },
	"weather.get_forecasts": { "weather.home": { forecast: [{ datetime: "2026-12-22T13:00:00+00:00", condition: "cloudy", temperature: 0.1 }] } },
	"todo.get_items": { "todo.reminders": { items: [{ summary: "Water the plants", uid: "1", status: "needs_action" }] } },
};

async function briefRig() {
	const rig = await appletRig();
	for (const [action, response] of Object.entries(RESPONSES)) rig.mock.services[action] = { response };
	const asked: TranscriptContext[] = [];
	const reply = (text: string) => (context: TranscriptContext) => (asked.push(context), answer(text));
	return { ...rig, asked, reply };
}

describe("Morning brief", () => {
	it("reads calendar, weather and to-dos with their answers, and reuses today's brief on the schedule", async () => {
		const rig = await briefRig();
		rig.faux.setResponses([rig.reply("Cold, parents evening at 19:00.")]);
		const first = await rig.execute(MORNING_BRIEF, { trigger: { kind: "schedule" }, inputs: { length: "short" } });
		expect(first).toMatchObject({ ok: true, value: "Cold, parents evening at 19:00." });
		expect(first.steps.map((s) => s.name)).toEqual(["Read calendar", "Read weather", "Read reminders", "Write a short brief"]);
		expect(rig.mock.commands.filter((c) => c.type === "call_service")).toMatchObject([
			{ service: "get_events", service_data: { duration: "24:00" }, target: { entity_id: "calendar.family" }, return_response: true },
			{ service: "get_forecasts", service_data: { type: "hourly" }, return_response: true },
			{ service: "get_items", service_data: {}, return_response: true },
		]);
		const prompt = JSON.stringify(rig.asked[0]);
		for (const part of ["Write a short brief.", "Parents evening", "cloudy", "Water the plants"]) expect(prompt).toContain(part);
		expect(rig.writes).toEqual([["brief:2026-12-21", { expires: "24h" }]]);
		expect(rig.exposed).toEqual([["sensor", "text", "Cold, parents evening at 19:00.", undefined]]);

		expect(await rig.execute(MORNING_BRIEF, { trigger: { kind: "schedule" } })).toMatchObject({ ok: true, value: first.ok ? first.value : null, steps: [] });
		expect(rig.asked).toHaveLength(1);
	});

	it("asks no AI for a person who filled in nothing", async () => {
		const rig = await briefRig();
		for (const fields of [{}, { station: "", gymDays: [], note: "" }]) {
			expect(await rig.execute(MORNING_BRIEF_FOR_PERSON, { person: { name: "Sam", fields }, shared: "Cold." })).toMatchObject({ ok: true, value: null, aiCalls: 0 });
		}
	});

	it("says it is a gym day on that day only, also with a partly filled form", async () => {
		const rig = await briefRig();
		rig.faux.setResponses([rig.reply("a"), rig.reply("b"), rig.reply("c")]);
		// The rig's today, 2026-12-21, is a Monday.
		for (const fields of [{ gymDays: ["mon"] }, { gymDays: ["tue"] }, { note: "Bike." }]) {
			expect(await rig.execute(MORNING_BRIEF_FOR_PERSON, { person: { name: "Sam", fields }, shared: "Cold." })).toMatchObject({ ok: true });
		}
		const prompts = rig.asked.map((context) => JSON.stringify(context));
		expect(prompts.map((p) => /gymToday\W+true/.test(p))).toEqual([true, false, false]);
		for (const prompt of prompts) expect(prompt).toContain("2026-12-21");
	});

	it("forPerson gets the person's name and fields, and what run returned", async () => {
		const rig = await briefRig();
		rig.faux.setResponses([rig.reply("Leave at 8.")]);
		const result = await rig.execute(MORNING_BRIEF_FOR_PERSON, {
			person: { name: "Sam", fields: { station: "Harbour Street", gymDays: ["tue"], note: "Bike if dry." } },
			shared: "Cold today.",
		});
		expect(result).toMatchObject({ ok: true, value: "Leave at 8." });
		const prompt = JSON.stringify(rig.asked[0]);
		for (const part of ["Harbour Street", "Bike if dry.", "Cold today."]) expect(prompt).toContain(part);
		expect(await rig.execute("return [person, shared]", { person: { name: "Sam", fields: { a: 1 } }, shared: 7 })).toMatchObject({ value: [{ name: "Sam", fields: { a: 1 } }, 7] });
	});
});

describe("the runbook", () => {
	it("says which example is an automation, how to write states and times, and where personal answers come from", () => {
		for (const said of [
			"Turning a light on for motion and off later is one: offer the\n  automation first",
			"`examples/family-budget.md`",
			"`examples/daycare.md`",
			"a `person` is `home`, `not_home` or a zone's name, never\n   `away`",
			"`ctx.now` is UTC, so leave the time out of a message",
			"from this form (`personalFields`): do not ask in chat",
		]) expect(RUNBOOK).toContain(said);
	});

	it("lists a form of every trigger kind, and each is accepted", () => {
		const kinds: Record<AppletTrigger["kind"], true> = { schedule: true, state: true, event: true, button: true, input: true, call: true };
		const listed = JSON.parse(block(RUNBOOK, "json triggers")!) as AppletTrigger[];
		expect(new Set(listed.map((t) => t.kind))).toEqual(new Set(Object.keys(kinds)));
		const inputs = [{ type: "number", key: "hours", name: "Hours", default: 1 }];
		for (const one of listed) expect(() => parseContent(content({ triggers: [one], inputs }))).not.toThrow();
	});

	it("names every setting and limit, with the defaults", () => {
		const { settings } = parseContent(content());
		for (const key of Object.keys(settings)) expect(RUNBOOK).toContain(`| \`${key}\` |`);
		for (const [limit, value] of Object.entries(settings.limits)) expect(RUNBOOK).toMatch(new RegExp(`\`${limit}\` \\((default )?${value}\\b`));
	});

	it("names every helper there is, and no other", async () => {
		const rig = await appletRig();
		const named = [...new Set([...RUNBOOK.matchAll(/`(?:await )?((?:tools(?:\.ha|\.time)?|ai|store|later|expose|secrets|step|console|ctx)\.[a-z][A-Za-z]*)/g)].map((m) => m[1]!))];
		const there = await rig.execute(
			`const roots = { "tools.ha": tools.ha, "tools.time": tools.time, tools, ai, store, later, expose, secrets, step, console, ctx };
			const found = Object.entries(roots).flatMap(([name, of]) => Object.keys(of).map((key) => name + "." + key));
			return found.filter((name) => name !== "tools.ha" && name !== "tools.time");`,
			{ trigger: { kind: "manual", data: null } },
		);
		expect(there.ok).toBe(true);
		expect(named.sort()).toEqual([...(there as { value: string[] }).value].sort());
		for (const bare of ["later(", "step(", "log(", "person", "shared"]) expect(RUNBOOK).toContain(`\`${bare}`);
	});
});

describe("what the runbook says about the sandbox", () => {
	it("can read a state before a call, to fail on a device Home Assistant would skip", async () => {
		const rig = await appletRig();
		rig.mock.states = [{ entity_id: "light.hall", state: "unavailable", attributes: {} }];
		await rig.ha.reconfigure();
		const body = `if ((await tools.ha.read("light.hall")).state === "unavailable") throw new Error("light.hall is unavailable");
			await tools.ha.call("light.turn_on", {}, { target: { entity_id: "light.hall" } });`;
		expect(await rig.execute(body)).toMatchObject({ ok: false, error: "light.hall is unavailable" });
		expect(rig.mock.commands.filter((c) => c.type === "call_service")).toEqual([]);
		expect(RUNBOOK).toContain("**Read an entity's state first**");
	});

	it("has no local time: no Intl, URL or setTimeout, and Date ignores Home Assistant's zone: the runbook sends to ctx.local", async () => {
		const rig = await appletRig();
		const body = `const now = new Date(ctx.now);
			return [typeof Intl, typeof URL, typeof setTimeout, ctx.now.endsWith("Z"), now.getHours(),
				now.toLocaleTimeString("en", { timeZone: ctx.timeZone }), new Date(ctx.today).getUTCDay()];`;
		const seen: unknown[][] = [];
		for (const zone of ["UTC", "Asia/Tokyo"]) {
			rig.mock.timeZone = zone;
			await rig.ha.reconfigure();
			seen.push(((await rig.execute(body)) as { value: unknown[] }).value);
		}
		expect(seen[0]!.slice(0, 4)).toEqual(["undefined", "undefined", "undefined", true]);
		// 23:30 UTC on Monday is Tuesday in Tokyo: only `ctx.today` follows.
		expect(seen[1]!.slice(0, 6)).toEqual(seen[0]!.slice(0, 6));
		expect([seen[0]![6], seen[1]![6]]).toEqual([1, 2]);
		expect(RUNBOOK).toContain("There is no `Intl`, `URL` or `setTimeout`");
		expect(RUNBOOK).toContain("the local date, time and weekday from `ctx.local`, or from `tools.time.local(at)`");
	});

	/** An applet with a person's field and follow-up, whose part returns what it got. */
	function pills() {
		const rig = serviceRig();
		rig.home.connect();
		rig.service.listen();
		const applet = rig.approved(
			content({ personalFields: [{ type: "text", key: "pill", name: "Pill" }], followUps: [{ key: "again", name: "Again" }] }, "return 'shared'", "return JSON.stringify([typeof person.fields.pill, shared]);"),
		);
		rig.service.start(applet.id, applet.version);
		const done = async () => {
			while (!rig.service.runs(applet.id, ADMIN).runs.some((r) => r.ok !== undefined)) await new Promise((wake) => setTimeout(wake, 2));
		};
		const results = () => rig.settings.db.prepare("SELECT user_id, value FROM applet_run_parts ORDER BY run_id, user_id").all().map((r) => [r.user_id, JSON.parse(r.value as string)]);
		return { ...rig, id: applet.id, done, results };
	}

	it("runs forPerson for every account without their missing fields", async () => {
		const rig = pills();
		rig.service.savePersonal(rig.id, SAM, { pill: "D3" });
		rig.service.trigger(rig.id, "schedule");
		await rig.done();
		expect(rig.results()).toEqual([[2, '["string","shared"]'], [3, '["undefined","shared"]']]);
		expect(RUNBOOK).toContain("A field nobody filled in is missing");
	});

	it("runs forPerson without shared in a person's follow-up", async () => {
		const rig = pills();
		rig.service.state(rig.id, 1, { test: false, kind: "manual", userId: SAM.userId }).later.schedule("1m", { key: "again" });
		rig.advance(rig.clock.at + 61_000);
		await rig.done();
		expect(rig.results()).toEqual([[2, '["undefined",null]']]);
		expect(RUNBOOK).toContain("`shared` is `null`");
	});

	it("turns a binary sensor on only for true", async () => {
		const rig = serviceRig();
		rig.home.connect();
		const applet = rig.approved(content({ sensors: [{ kind: "binary_sensor", key: "leak", name: "Leak" }] }, `await expose.binary("leak", ctx.trigger.data)`));
		rig.service.start(applet.id, applet.version);
		for (const [given, stored] of [[true, true], ["on", false]] as const) {
			rig.service.trigger(applet.id, "schedule", given);
			while ((rig.service.read(applet.id, ADMIN) as AppletDetail).running) await new Promise((wake) => setTimeout(wake, 2));
			expect((rig.service.read(applet.id, ADMIN) as AppletDetail).entities.find((e) => e.id.endsWith("_leak"))?.value).toBe(stored);
		}
		expect(RUNBOOK).toContain("`on` is `true` or `false`");
	});
});
