/**
 * The page side of the passkey guard (passkey-guard.ts): a wrapper around `navigator.credentials.get` / `create` that
 * holds the page's WebAuthn call until the host answers over a CDP binding. Chrome's WebAuthn CDP domain has no "a page
 * wants to sign in" event, so the page's own call has to be intercepted; everything that decides (who may sign, which
 * key, for how long) stays in the host. The wrapper carries no passkey; it holds one per-browser secret (below).
 *
 * - `get` with `publicKey` and the default (modal) mediation is held: a page's own "Sign in with passkey" control.
 *   A held call that the page aborts (`signal`) is withdrawn at once, and every hold ends by itself after `holdMs` (a
 *   frame the host cannot answer must not hang).
 * - `get` with `mediation: "conditional"` (passkey autofill, which pages start on load) is rejected here at once with a
 *   NotAllowedError: it would raise a card on every visit and, once approved, park the loaded key
 *   waiting for autofill UI that never comes. The page falls back to its own button, which is a modal `get`.
 * - `create` with `publicKey` is refused here, at once: Jeffi does not store new passkeys.
 * - Password and federated credentials (`get` without `publicKey`) are untouched.
 * - The host can switch the wrapper off (the answer function with an empty id): holds are released and every call goes
 *   to the native function again (the vault was turned off while the page stays open). The wrapper itself cannot be
 *   removed (non-configurable), so a later guard re-arms it through an anchor: the re-arm function sits on `window` as
 *   an own, non-writable, non-configurable property under a random name only the host knows (`slot`, like the binding
 *   names), and the probe and the re-arm script read that property first, before any page-mutable global
 *   (`Object.getOwnPropertyDescriptor`, `CredentialsContainer`, `instanceof`). Re-arming also needs the per-browser
 *   secret, which lives only in the wrapper's closure and in the host; `anchor()` (no channel) only tells which answer
 *   name the wrapper is bound to (null when it is off), which is what the host's probe compares. A target with no
 *   anchor is set up fresh. Switching off also clears the channel and removes the answer function from the window.
 * - The binding is captured and removed from `window`; the answer function is a non-writable property under a random
 *   name. A page that finds it can release its own hold: the native call then runs against an empty authenticator and
 *   fails (honest limit, same as a page that kept the native function from before the wrapper).
 * - Honest limit that remains: the wrapper is installed at document start and captures the built-ins it uses then, but a
 *   page that kept pristine copies of the native functions from before it (or that learned the random names, which only
 *   a page the wrapper ran in can) can still bypass it for its own origin. It never reaches a key it was not approved
 *   for: the host picks the key, the origin and the window.
 */

export interface ShimNames {
	/** The per-browser secret that authorises re-arming (never sent to the page's own code; same for every guard of one browser). */
	secret: string;
	/** The random own property of `window` that holds the re-arm function (same for every guard of one browser). */
	slot: string;
	/** The CDP binding the wrapper reports through (`Runtime.addBinding`). */
	bind: string;
	/** The function the host calls with the answer (`Runtime.evaluate`). */
	res: string;
}

export const SHIM_HOLD_MS = 15 * 60_000;

/** What the wrapper tells the host. The origin is never in it: the host takes that from the browser. */
export type ShimMessage =
	| { op: "get"; id: string; rpId: string | null; allow: string[] }
	| { op: "abort"; id: string }
	| { op: "done"; id: string; ok: boolean }
	| { op: "create"; id: string };

/** Parse one binding payload; anything that is not exactly a ShimMessage is dropped. */
export function parseShimMessage(payload: unknown): ShimMessage | undefined {
	let msg: Record<string, unknown>;
	try {
		msg = JSON.parse(String(payload)) as Record<string, unknown>;
	} catch {
		return undefined;
	}
	if (msg === null || typeof msg !== "object" || typeof msg.id !== "string" || msg.id.length > 64) return undefined;
	const id = msg.id;
	if (msg.op === "get") {
		const allow = Array.isArray(msg.allow) ? msg.allow.slice(0, 64).filter((a): a is string => typeof a === "string" && a.length <= 1400 && /^[A-Za-z0-9+/=]+$/.test(a)) : [];
		return { op: "get", id, rpId: typeof msg.rpId === "string" ? msg.rpId.slice(0, 253) : null, allow };
	}
	if (msg.op === "abort" || msg.op === "create") return { op: msg.op, id };
	if (msg.op === "done") return { op: "done", id, ok: msg.ok === true };
	return undefined;
}

/**
 * Evaluated in the main world of a target: is the wrapper there, live, and bound to this guard's channel (`res`)?
 * "na" = no CredentialsContainer (insecure page); "native" = no wrapper, or one that is off, bound to an earlier guard's
 * channel, or whose answer function was removed: the guard installs its script again (which re-arms with the secret).
 */
export function shimProbe({ slot, res }: Pick<ShimNames, "slot" | "res">): string {
	return `(()=>{const a=window[${JSON.stringify(slot)}];if(typeof a==="function"){try{return a()===${JSON.stringify(res)}?"ok":"native"}catch(e){return "native"}}return typeof CredentialsContainer==="undefined"?"na":"native"})()`;
}

export function shimSource({ bind, res, secret, slot }: ShimNames, holdMs = SHIM_HOLD_MS): string {
	const b = JSON.stringify(bind);
	return `(() => {
  const secret = ${JSON.stringify(secret)};
  const fresh = typeof window[${b}] === "function" ? window[${b}] : null;
  if (!fresh) return;
  try { delete window[${b}]; } catch { /* Chrome can expose a non-configurable binding: harmless, it only reports */ }
  // A wrapper from an earlier guard stays: hand it this guard's channel. Its anchor is read before anything the page can change.
  const anchor = window[${JSON.stringify(slot)}];
  if (typeof anchor === "function") { anchor(secret, fresh, ${JSON.stringify(res)}); return; }
  if (typeof CredentialsContainer === "undefined") return;
  const proto = CredentialsContainer.prototype;
  const nativeGet = proto.get, nativeCreate = proto.create;
  const defProp = Object.defineProperty, setT = setTimeout, clearT = clearTimeout, stringify = JSON.stringify, Dom = DOMException, P = Promise;
  const rand = Math.random, str = String, fromCode = String.fromCharCode, toB64 = btoa, U8 = Uint8Array, AB = ArrayBuffer;
  const waiting = { __proto__: null };
  let n = 0, live = false, send = null, current = null;
  const tell = (m) => { try { send(stringify(m)); } catch { /* the binding is gone with the page */ } };
  const releaseAll = (text) => { for (const k in waiting) { const w = waiting[k]; delete waiting[k]; w(false, text); } };
  const answer = (id, ok, text) => {
    if (id === "") {
      live = false; send = null;
      if (current !== null) { try { delete window[current]; } catch { /* already gone */ } current = null; }
      releaseAll(text);
      return;
    }
    const w = waiting[id]; if (w) { delete waiting[id]; w(ok, text); }
  };
  // The host's channel: a guard (first or later, after the vault was off and on again) arms the wrapper with its binding.
  // Without a channel it only says which answer name the wrapper is bound to (the host's probe); with one, the secret decides.
  const arm = (key, channel, name) => {
    if (typeof channel !== "function") return live && window[current] === answer ? current : null;
    if (key !== secret || typeof name !== "string") return null;
    releaseAll("passkeys were restarted");
    if (current !== null && current !== name) { try { delete window[current]; } catch { /* already gone */ } }
    send = channel; live = true; current = name;
    try { defProp(window, name, { value: answer, configurable: true }); } catch { /* a page that fenced the name off: the probe reports it */ }
    return name;
  };
  try { defProp(window, ${JSON.stringify(slot)}, { value: arm }); } catch { return; } // fenced off by the page: nothing is installed
  const b64 = (v) => { const u = v instanceof AB ? new U8(v) : new U8(v.buffer, v.byteOffset, v.byteLength); let t = ""; for (let i = 0; i < u.length; i++) t += fromCode(u[i]); return toB64(t); };
  const get = { async get(options) {
    const pk = options && options.publicKey;
    if (!pk || !live) return nativeGet.call(this, options);
    if (options.mediation === "conditional") throw new Dom("Passkey autofill is not available here", "NotAllowedError");
    const signal = options.signal;
    if (signal && signal.aborted) throw signal.reason !== undefined ? signal.reason : new Dom("Aborted", "AbortError");
    let allow = [];
    try { allow = (pk.allowCredentials || []).slice(0, 64).map((c) => b64(c.id)); } catch { /* the native call still validates its own options */ }
    const id = str(++n) + "." + rand().toString(36).slice(2);
    const verdict = await new P((resolve, reject) => {
      const end = () => { clearT(timer); if (signal) signal.removeEventListener("abort", onAbort); };
      const onAbort = () => { if (!waiting[id]) return; delete waiting[id]; end(); tell({ op: "abort", id }); reject(signal.reason !== undefined ? signal.reason : new Dom("Aborted", "AbortError")); };
      const timer = setT(() => { if (!waiting[id]) return; delete waiting[id]; end(); tell({ op: "abort", id }); resolve({ ok: false, text: "The passkey request timed out" }); }, ${holdMs});
      waiting[id] = (ok, text) => { end(); resolve({ ok, text }); };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      tell({ op: "get", id, rpId: pk.rpId === undefined ? null : str(pk.rpId), allow });
    });
    if (!verdict.ok) throw new Dom(verdict.text || "The passkey sign-in was not approved", "NotAllowedError");
    let ok = false;
    try { const r = await nativeGet.call(this, options); ok = true; return r; }
    finally { tell({ op: "done", id, ok }); }
  } }.get;
  const create = { async create(options) {
    if (live && options && options.publicKey) { tell({ op: "create", id: "c" + (++n) }); throw new Dom("Jeffi does not store new passkeys", "NotAllowedError"); }
    return nativeCreate.call(this, options);
  } }.create;
  defProp(proto, "get", { value: get, writable: false, configurable: false, enumerable: true });
  defProp(proto, "create", { value: create, writable: false, configurable: false, enumerable: true });
  arm(secret, fresh, ${JSON.stringify(res)});
})();`;
}
