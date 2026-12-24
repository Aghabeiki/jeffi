/** The browser's clock and language (src/browser/locale.ts): where they come from and how each backend hands them on. */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BrowserBackend, SessionDirs } from "../src/browser/backend.ts";
import { runArgs } from "../src/browser/docker.ts";
import type { HaClient } from "../src/ha/client.ts";
import { DEFAULT_LOCALE, hostLocale, languageOfLang, resolveBrowserLocale, validLanguage, validTimeZone } from "../src/browser/locale.ts";
import { BrowserRuntime } from "../src/browser/index.ts";
import { BrowserManager } from "../src/browser/manager.ts";
import { browserConfig } from "./browser-helpers.ts";

describe("browser locale resolution", () => {
	it("prefers Home Assistant, then the host, then UTC / en-US", () => {
		const host = { timeZone: "America/New_York", lang: "de_DE.UTF-8" };
		expect(resolveBrowserLocale({ home: { timeZone: "Europe/Amsterdam", language: "nl" }, host })).toEqual({ timeZone: "Europe/Amsterdam", language: "nl" });
		expect(resolveBrowserLocale({ home: {}, host })).toEqual({ timeZone: "America/New_York", language: "de-DE" });
		expect(resolveBrowserLocale({})).toEqual(DEFAULT_LOCALE);
		expect(resolveBrowserLocale({ host: { timeZone: "Europe/Berlin", lang: "C.UTF-8" } })).toEqual({ timeZone: "Europe/Berlin", language: "en-US" });
	});

	it("takes each part from the first source that has a valid one", () => {
		expect(resolveBrowserLocale({ home: { timeZone: "Europe/Amsterdam", language: "not a tag" }, host: { lang: "fr_FR" } })).toEqual({ timeZone: "Europe/Amsterdam", language: "fr-FR" });
		expect(resolveBrowserLocale({ home: { timeZone: "Mars/Olympus", language: "nl-nl" }, host: { timeZone: "Asia/Tokyo" } })).toEqual({ timeZone: "Asia/Tokyo", language: "nl-NL" });
	});

	it("accepts only real zone names and plain language tags", () => {
		for (const ok of ["UTC", "Europe/Amsterdam", "America/Argentina/Buenos_Aires", "Etc/GMT+5"]) expect(validTimeZone(ok), ok).toBe(ok);
		for (const bad of ["", "../etc/passwd", "Europe/", "Europe Amsterdam", "UTC; rm -rf /", "Mars/Olympus", "Europe/Amsterdam\n", "a".repeat(41), 7, undefined]) expect(validTimeZone(bad), String(bad)).toBeUndefined();
		for (const [input, out] of [["nl", "nl"], ["nl-nl", "nl-NL"], ["zh-Hant-TW", "zh-Hant-TW"]] as const) expect(validLanguage(input), input).toBe(out);
		for (const bad of ["", "e", "en_US", "en-US,fr", "en-US\"", "x-klingon-extra-long-subtag", "en-US-u-ca-gregory-nu-latn", "a".repeat(21), 7, undefined]) expect(validLanguage(bad), String(bad)).toBeUndefined();
	});

	it("reads a language from LANG and ignores the C locales", () => {
		expect(languageOfLang("nl_NL.UTF-8")).toBe("nl-NL");
		expect(languageOfLang("en_US.UTF-8@euro")).toBe("en-US");
		expect(languageOfLang("sv")).toBe("sv");
		for (const none of ["C", "C.UTF-8", "POSIX", "", undefined]) expect(languageOfLang(none), String(none)).toBeUndefined();
		expect(hostLocale({ LANG: "nl_NL.UTF-8" }).lang).toBe("nl_NL.UTF-8");
		expect(validTimeZone(hostLocale({}).timeZone)).toBeDefined();
	});
});

describe("how the backends hand the locale on", () => {
	it("docker run sets TZ and BROWSER_LANG", () => {
		const args = runArgs({ name: "n", instance: "i", conversationId: "1", config: browserConfig({}), socketDir: "/s", filesDir: "/f", user: "1000:1000", lifetimeS: 60, locale: { timeZone: "Europe/Amsterdam", language: "nl-NL" } });
		const env = args.flatMap((a, i) => (args[i - 1] === "-e" ? [a] : []));
		expect(env).toEqual(expect.arrayContaining(["TZ=Europe/Amsterdam", "BROWSER_LANG=nl-NL"]));
	});

	it("a starting browser gets the locale asked at that moment (Home Assistant may connect later)", async () => {
		const prepared: SessionDirs["locale"][] = [];
		const backend: BrowserBackend = {
			kind: "direct",
			describe: () => "fake",
			prepare: async (_id, locale) => (prepared.push(locale), { name: "n", socketDir: join("/nonexistent", "run"), filesDir: join("/nonexistent", "files"), locale }),
			filesDir: () => "/nonexistent/files",
			launch: async () => Promise.reject(new Error("stop here")),
			stop: async () => undefined,
			reconcile: async () => 0,
			unavailable: async () => undefined,
		};
		let home: { timeZone: string; language: string } | undefined;
		const manager = new BrowserManager({ config: browserConfig({}), dataDir: "/nonexistent", backend, locale: () => resolveBrowserLocale({ home: home ?? {} }) });
		await expect(manager.ensure("1")).rejects.toThrow();
		home = { timeZone: "Europe/Amsterdam", language: "nl" };
		await expect(manager.ensure("1")).rejects.toThrow();
		expect(prepared).toEqual([DEFAULT_LOCALE, { timeZone: "Europe/Amsterdam", language: "nl" }]);
	});

	it("BrowserRuntime.connect: Home Assistant's time zone and language reach the backend (snake_case config, the host env as the fallback)", async () => {
		const prepared: SessionDirs["locale"][] = [];
		const backend: BrowserBackend = {
			kind: "direct",
			describe: () => "fake",
			prepare: async (_id, locale) => (prepared.push(locale), { name: "n", socketDir: join("/nonexistent", "run"), filesDir: join("/nonexistent", "files"), locale }),
			filesDir: () => "/nonexistent/files",
			launch: async () => Promise.reject(new Error("stop here")),
			stop: async () => undefined,
			reconcile: async () => 0,
			unavailable: async () => undefined,
		};
		const runtime = new BrowserRuntime({ config: browserConfig({}), dataDir: "/nonexistent", backend, env: { LANG: "fr_FR.UTF-8" } });
		const prompts = { ask: async () => ({ kind: "withdrawn" as const }) };
		await expect(runtime.manager.ensure("1")).rejects.toThrow(); // before Home Assistant is known: the host's language
		runtime.connect({ prompts, home: { homeConfig: () => ({ time_zone: "Europe/Amsterdam", language: "nl" }) as ReturnType<HaClient["homeConfig"]> } });
		await expect(runtime.manager.ensure("1")).rejects.toThrow();
		expect(prepared[0]?.language).toBe("fr-FR");
		expect(prepared[1]).toEqual({ timeZone: "Europe/Amsterdam", language: "nl" });
	});
});
