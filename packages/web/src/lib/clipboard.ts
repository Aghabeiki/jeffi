/**
 * The one clipboard owner. `navigator.clipboard` exists only in a secure context (https or localhost); on a plain-http
 * LAN address or inside some WebViews it is missing or refuses. Copy falls back to a hidden textarea and `execCommand`;
 * reading has no fallback, so `readClipboardText` answers "" and the caller shows a paste box.
 */

/** Copy `text`, with `html` as its rich form for programs that take one; true when the browser allowed it. */
export async function copyText(text: string, html?: string): Promise<boolean> {
	try {
		if (html !== undefined && typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
			const blob = (type: string, data: string) => ({ [type]: new Blob([data], { type }) });
			await navigator.clipboard.write([new ClipboardItem({ ...blob("text/plain", text), ...blob("text/html", html) })]);
			return true;
		}
		if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(text);
			return true;
		}
	} catch {
		/* denied (permissions policy, insecure context): use the textarea route */
	}
	if (typeof document === "undefined") return false;
	const area = document.createElement("textarea");
	area.value = text;
	area.setAttribute("readonly", "");
	area.style.position = "fixed";
	area.style.top = "-9999px";
	area.style.opacity = "0";
	document.body.appendChild(area);
	area.select();
	area.setSelectionRange(0, text.length);
	const both = (e: ClipboardEvent) => {
		e.clipboardData?.setData("text/plain", text);
		e.clipboardData?.setData("text/html", html ?? "");
		e.preventDefault();
	};
	if (html !== undefined) area.addEventListener("copy", both);
	let ok = false;
	try {
		ok = document.execCommand("copy");
	} catch {
		ok = false;
	} finally {
		area.remove();
	}
	return ok;
}

/** The clipboard's text, or "" when it is empty, unavailable (http:// LAN, mobile) or denied. */
export async function readClipboardText(): Promise<string> {
	try {
		if (typeof navigator === "undefined" || !navigator.clipboard?.readText) return "";
		return await navigator.clipboard.readText();
	} catch {
		return "";
	}
}
