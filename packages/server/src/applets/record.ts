/**
 * The record of one execution's calls to the outside: a short name, the step, when and how long, ok or failed. A test
 * run of `run` also gets what was sent and the answer. Every text is masked whole, then redacted, then shortened, so that
 * a shortened text never ends in half a secret. Of HTTP headers only the names are kept. Recording never throws.
 */
import type { AppletCall } from "@jeffi/shared/protocol";
import { SecretMask } from "../vault/mask.ts";

const CALLS_MAX = 200;
const NAME_MAX = 120;
const TEXT_MAX = 500;
/** What the pattern redaction is given of a masked text: an answer may be 2 MB. */
const REDACT_MAX = 4000;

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

const word = (value: unknown): string => (typeof value === "string" ? value : (JSON.stringify(value) ?? ""));

export function callRecord({ secrets, redact, contents, runStarted }: RecordOptions) {
	// Its own mask: what a run returns, exposes and logs is masked as before.
	const mask = new SecretMask();
	const hide = (values: readonly string[]) => mask.add(values.flatMap(inAddresses));
	hide(secrets);
	const calls: AppletCall[] = [];
	const open = new Set<AppletCall>();
	let leftOut = 0;

	const clean = (text: string, max: number) => redact(mask.apply(text).slice(0, REDACT_MAX)).slice(0, max);

	/** A value as the record keeps it. */
	function written(value: unknown, hidden: readonly string[] = []): string {
		try {
			const safe = mask.applyDeep(value);
			const text = mask.apply(typeof safe === "string" ? safe : (JSON.stringify(safe) ?? String(safe)));
			// A header that held a secret reads `***` by now, so it is looked for in that form too.
			const headers = new SecretMask();
			headers.add(hidden.flatMap((h) => [h, mask.apply(h)]));
			return clean(headers.apply(text), TEXT_MAX);
		} catch {
			// Not JSON (a cycle, a BigInt): the record says so, the applet still gets the value.
			return "(cannot be shown)";
		}
	}

	function http([method, url, options]: unknown[]): Described {
		const { headers, ...rest } = (options ?? {}) as { headers?: unknown };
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
			if (contents && failure !== undefined) for (const call of open) call.answer = written(failure);
			open.clear();
		},

		result: () => ({ calls, callsLeftOut: leftOut }),
	};
}
