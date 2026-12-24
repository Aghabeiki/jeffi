/**
 * The clock and language the browser container starts with: the owner's, so pages show local times, a matching
 * `navigator.language`/`Accept-Language`, and sites that compare the browser's timezone and language with the egress
 * IP's country see a consistent person (anti-bot checks and "wrong country" banners). One resolution for every backend;
 * the container takes it as `TZ` and `BROWSER_LANG` (docker/browser/chromium.sh). The gatekeeper (gatekeeper/src/locale.rs)
 * and its SSH front (docker/gatekeeper-ssh/gk-shell) accept only values of exactly these shapes.
 */
export interface BrowserLocale {
	/** An IANA zone name, e.g. `Europe/Amsterdam`. */
	timeZone: string;
	/** A BCP 47 language tag, e.g. `nl-NL` or `en`. */
	language: string;
}

export const DEFAULT_LOCALE: BrowserLocale = { timeZone: "UTC", language: "en-US" };

const TIME_ZONE_SHAPE = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/;
const LANGUAGE_SHAPE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/;

/** `Europe/Amsterdam` as given when it is a zone this runtime knows, else undefined. */
export function validTimeZone(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 40 || !TIME_ZONE_SHAPE.test(value)) return undefined;
	try {
		new Intl.DateTimeFormat("en", { timeZone: value });
		return value;
	} catch {
		return undefined;
	}
}

/** The tag in canonical case (`nl-nl` → `nl-NL`), or undefined when it is not a plain language tag. */
export function validLanguage(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 20) return undefined;
	try {
		const [canonical] = Intl.getCanonicalLocales(value);
		return canonical !== undefined && LANGUAGE_SHAPE.test(canonical) ? canonical : undefined;
	} catch {
		return undefined;
	}
}

/** `nl_NL.UTF-8` → `nl-NL`; `C`, `POSIX` and anything else without a language → undefined. */
export function languageOfLang(lang: string | undefined): string | undefined {
	return validLanguage(lang?.split(".")[0]?.split("@")[0]?.replace("_", "-"));
}

export interface LocaleSources {
	/** Home Assistant's `time_zone` and `language`, while it is connected. */
	home?: { timeZone?: string; language?: string };
	/** The host's own: its timezone (Intl, which honours TZ) and `LANG`. */
	host?: { timeZone?: string; lang?: string };
}

/** Home Assistant first (it is the owner's home), then the host the server runs on, then UTC / en-US. */
export function resolveBrowserLocale({ home, host }: LocaleSources): BrowserLocale {
	return {
		timeZone: validTimeZone(home?.timeZone) ?? validTimeZone(host?.timeZone) ?? DEFAULT_LOCALE.timeZone,
		language: validLanguage(home?.language) ?? languageOfLang(host?.lang) ?? DEFAULT_LOCALE.language,
	};
}

export function hostLocale(env: NodeJS.ProcessEnv = process.env): NonNullable<LocaleSources["host"]> {
	return { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...(env.LANG === undefined ? {} : { lang: env.LANG }) };
}
