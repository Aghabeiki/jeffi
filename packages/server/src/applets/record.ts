/**
 * The record of one execution's calls to the outside: a short name, the step, when and how long, ok or failed. A test
 * run of `run` also gets what was sent and the answer. Every text is masked whole, then redacted, then shortened, as it
 * arrives (`shortened`), and only that is kept. Of HTTP headers only the names are kept. Recording never throws.
 */
import type { AppletCall } from "@jeffi/shared/protocol";
import { REDACTED, redactJson } from "../guard/redact.ts";
import { SecretMask } from "../vault/mask.ts";
import { checkHttpSize, type HttpOptions } from "./calls.ts";

const CALLS_MAX = 200;
const NAME_MAX = 120;
/** Of what a call sent or was answered. */
export const TEXT_MAX = 500;
/** A longer text is neither redacted nor shown. */
export const TEXT_LIMIT = 256 * 1024;

interface Described {
	name: string;
	sent?: unknown;
	/** Values that no text of this call may hold: the HTTP headers'. */
	hidden?: string[];
}

export interface RecordOptions {
	/** The applet's secrets' values. */
	secrets: readonly string[];
	redact: (text: string) => string;
	/** Keep what was sent and answered. */
	contents: boolean;
	/** `performance.now()` when the run began. */
	runStarted: number;
}

/** A secret, and as it reads in an address: lower-cased in a host, percent-encoded elsewhere. */
function inAddresses(value: string): string[] {
	const wellFormed = Buffer.from(value).toString(); // the encoders throw on half a surrogate pair
	const form = new URLSearchParams([["", wellFormed]]).toString().slice(1);
	return [value, value.toLowerCase(), form, form.replaceAll("+", "%20"), encodeURIComponent(wellFormed), encodeURI(wellFormed)];
}

/**
 * Where a secret may stand in a text: alone, after a name, quoted or not, after a scheme word and as the password of an
 * address. Each is what stays before it, and what the redaction may take with it.
 */
const PLACES = [["", ""], ["password=", ""], ["password=", '"'], ["Bearer ", ""], ["a://a:", ""]] as const;

/**
 * A secret as the redaction leaves it where it stands. A text kept before the run read the secret went through the
 * redaction, so it is looked for in these forms too. A line that is only the redaction's mark is none of them.
 */
export function redactedForms(value: string, redact: (text: string) => string): string[] {
	return PLACES.flatMap(([before, opener]) => {
		const text = redact(before + opener + value);
		if (!text.startsWith(before)) return [];
		const form = text.slice(before.length);
		const lines = form.split(/\r?\n/);
		return lines.some((line) => line.trim() === REDACTED) ? lines.filter((line) => line.trim() !== REDACTED && line.trim().length >= 8) : [form];
	});
}

const word = (value: unknown): string => (typeof value === "string" ? value : (JSON.stringify(value) ?? ""));

/**
 * The one rule for a text that is shown: masked and redacted whole (`clean`), then cut to `max` characters. A text over
 * 256 KB is neither redacted nor shown; how long it was stands in its place.
 */
export function shortened(text: string, max: number, clean: (text: string) => string): string {
	return (text.length > TEXT_LIMIT ? `(not shown: a text of ${text.length} characters)` : clean(text)).slice(0, max);
}

/** A kept text, masked again: a secret read since may have been set after the text was kept, and cut in it. */
export const maskedAgain = (mask: SecretMask, text: string, max: number) => (text.length < max ? mask.apply(text) : mask.applyCut(text));

export function callRecord({ secrets, redact, contents, runStarted }: RecordOptions) {
	// Its own mask: what a run returns, exposes and logs is masked as before.
	const mask = new SecretMask();
	const hide = (values: readonly string[]) => mask.add(values.flatMap(inAddresses));
	hide(secrets);
	const calls: AppletCall[] = [];
	const open = new Set<AppletCall>();
	let leftOut = 0;

	const clean = (text: string, max: number) => shortened(text, max, (whole) => redact(mask.apply(whole)));

	/** A value as the record keeps it. */
	function written(value: unknown, hidden: readonly string[] = []): string {
		try {
			// A header that held a secret reads `***` by now, so it is looked for in that form too.
			const headers = new SecretMask();
			headers.add(hidden.flatMap((h) => [h, mask.apply(h)]));
			const safe = headers.applyDeep(mask.applyDeep(value));
			// In JSON a value can run over two texts: masked here too, before the length counts.
			const masked = (text: string) => headers.apply(mask.apply(text));
			const text = masked(typeof safe === "string" ? safe : (JSON.stringify(safe) ?? String(safe)));
			// Each text inside is redacted as it is: in JSON its quotes and line breaks are escaped, and the patterns miss it.
			const inside = typeof safe === "object" && safe !== null && text.length <= TEXT_LIMIT ? masked(JSON.stringify(redactJson(safe, redact))) : text;
			return clean(inside, TEXT_MAX);
		} catch {
			// Not JSON (a cycle, a BigInt): the record says so, the applet still gets the value.
			return "(cannot be shown)";
		}
	}

	function http([method, url, options]: unknown[]): Described {
		let { headers, ...rest } = (options ?? {}) as { headers?: unknown };
		try {
			checkHttpSize(options as HttpOptions | undefined);
		} catch {
			// The call will be refused: nothing is made of what is too much.
			[headers, rest] = [undefined, {}];
		}
		const pairs = (Array.isArray(headers) ? headers : Object.entries(headers ?? {})) as [unknown, unknown][];
		const hidden = pairs.map(([, value]) => word(value));
		// A forgotten method puts the address, and a secret in it, in the method's place: nothing of such a call is named.
		if (typeof url !== "string" || !/^[a-z]+$/i.test(word(method))) return { name: "http", hidden };
		const verb = word(method).toUpperCase();
		// Masked before it is read: a URL lower-cases its host, where the mask would no longer find a secret.
		const address = mask.apply(word(url));
		let host = "";
		try {
			host = new URL(address).host;
		} catch {
			// An address that cannot be read is left out of the name.
		}
		return {
			name: host === "" ? `http ${verb}` : `http ${verb} ${host}`,
			sent: { url, ...rest, ...(headers === undefined || headers === null ? {} : { headers: pairs.map(([name]) => name) }) },
			hidden,
		};
	}

	/** Undefined for a helper that is not recorded. */
	function describe(op: string, args: unknown[]): Described | undefined {
		const [first, second] = args;
		switch (op) {
			case "ha.read":
			case "later.cancel":
			case "secrets.get":
				return { name: `${op} ${word(first)}` };
			case "ha.call":
				return { name: `${op} ${word(first)}`, sent: { data: second, options: args[2] } };
			case "http":
				return http(args);
			case "ai.text":
				return { name: op, sent: { prompt: first, options: second } };
			case "ai.json":
				return { name: op, sent: { prompt: first, schema: second, options: args[2] } };
			case "ai.choose":
				return { name: op, sent: { prompt: first, choices: second, options: args[2] } };
			case "expose.sensor":
				return { name: `${op} ${word(first)}`, sent: { value: second, attributes: args[2] } };
			case "expose.binary":
				return { name: `${op} ${word(first)}`, sent: second };
			case "later": {
				const { key, data } = (second ?? {}) as { key?: unknown; data?: unknown };
				return { name: `${op} ${word(key)}`, sent: { delay: first, data } };
			}
			default:
				return undefined;
		}
	}

	return {
		/** A secret the applet read: it may have been set after the run began. */
		hide,

		/** A call begins; the answer is told how it ended. `openStep`: the step it belongs to, asked only if it is kept. */
		begin(op: string, args: unknown[], openStep: () => number | undefined): ((ok: boolean, result: unknown) => void) | undefined {
			try {
				const described = describe(op, args);
				if (described === undefined) return undefined;
				if (calls.length >= CALLS_MAX) {
					leftOut++;
					return undefined;
				}
				const { name, sent, hidden } = described;
				const since = performance.now();
				const step = openStep();
				const call: AppletCall = {
					name: clean(name, NAME_MAX),
					...(step === undefined ? {} : { step }),
					at: Math.round(since - runStarted),
					ms: 0,
					ok: false,
					...(contents && sent !== undefined ? { sent: written(sent, hidden) } : {}),
				};
				calls.push(call);
				open.add(call);
				return (ok, result) => {
					call.ms = Math.round(performance.now() - since);
					// Not open any more: the run ended while it went, so it stays failed.
					if (!open.delete(call)) return;
					call.ok = ok;
					if (!contents || op === "secrets.get" || result === undefined) return;
					const { status, body } = (op === "http" && ok ? result : {}) as { status?: number; body?: string };
					call.answer = written(body === undefined ? result : `${status}, ${Buffer.byteLength(body)} bytes: ${body}`, hidden);
				};
			} catch {
				// A call that cannot be described is not recorded; the applet still makes it.
				return undefined;
			}
		},

		/** The run ended: what is still open failed, for `failure`'s reason. */
		end(failure: string | undefined): void {
			if (contents && failure !== undefined && open.size > 0) {
				const answer = written(failure);
				for (const call of open) call.answer = answer;
			}
			open.clear();
		},

		result: () => ({
			calls: calls.map((call): AppletCall => ({
				...call,
				name: maskedAgain(mask, call.name, NAME_MAX),
				...(call.sent === undefined ? {} : { sent: maskedAgain(mask, call.sent, TEXT_MAX) }),
				...(call.answer === undefined ? {} : { answer: maskedAgain(mask, call.answer, TEXT_MAX) }),
			})),
			callsLeftOut: leftOut,
		}),
	};
}
