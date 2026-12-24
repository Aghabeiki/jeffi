/** What a browser tab is: the record the server keeps per page target, and which CDP targets count as tabs. */
export interface Tab {
	targetId: string;
	sessionId: string;
	url: string;
	title: string;
	loaderId?: string;
	/** The top-level frame's id. */
	frameId?: string;
	openerId?: string;
}

/**
 * A tab, not a piece of the browser's own UI: a headful Chromium also reports its omnibox popup and similar WebUI
 * (`chrome://<name>.top-chrome/`, sometimes typed "page") as targets. Attaching to those would make the server drive, and
 * navigate away, the address bar's dropdown instead of the page.
 */
export function isTab(info: { type?: string; url?: string } | undefined): boolean {
	if (info?.type !== "page") return false;
	const url = info.url ?? "";
	if (/^(devtools|chrome-untrusted|chrome-search):/i.test(url)) return false;
	try {
		const parsed = new URL(url);
		return !(parsed.protocol === "chrome:" && parsed.hostname.endsWith(".top-chrome"));
	} catch {
		return true;
	}
}
