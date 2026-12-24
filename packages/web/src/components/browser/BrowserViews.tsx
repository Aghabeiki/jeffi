/**
 * The `browser` tool in the transcript (compact: action + origin badge, a collapsed snapshot with its element count,
 * screenshot thumbnails that open full size, downloads), and the live view panel (LiveView.tsx).
 */
import "./browser.css";
import type { BrowserToolInfo, Json, ToolResultItem } from "@jeffi/shared/protocol";
import { useRef, useState } from "react";
import { useBackLayer, useModalKeys } from "../../hooks.ts";
import { countLines, formatBytes } from "../../lib/format.ts";
import { stripFence } from "../../lib/tools.ts";
import { OutputBlock } from "../Output.tsx";
import { appPath } from "../../lib/base-url.ts";

/** A screenshot or download URL (the session cookie goes along: same origin). Mock data URLs pass through. */
export function browserFileUrl(conversationId: string, kind: "shots" | "downloads", name: string): string {
	if (name.startsWith("data:")) return name;
	return appPath(`/api/browser/${encodeURIComponent(conversationId)}/${kind}/${encodeURIComponent(name)}`);
}

function originLabel(origin: string | undefined): string | undefined {
	if (!origin || origin === "about:blank") return origin;
	return origin.replace(/^https:\/\//, "");
}

export function BrowserOriginBadge({ info, args }: { info?: BrowserToolInfo; args: Json }) {
	const action = info?.action ?? (args && typeof args === "object" && !Array.isArray(args) && typeof args.action === "string" ? args.action : "");
	const origin = originLabel(info?.origin);
	return (
		<span className="browser-badges">
			<span className="browser-action">{action}</span>
			{origin ? (
				<span className={`browser-origin ${info?.origin?.startsWith("http:") ? "insecure" : ""}`} title={`page origin (untrusted page): ${info?.origin}`} data-testid="browser-origin">
					{origin}
				</span>
			) : null}
		</span>
	);
}


/** The result body of a browser call. */
export function BrowserBody({ result, info, conversationId }: { result: ToolResultItem; info: BrowserToolInfo; conversationId: string }) {
	const [open, setOpen] = useState(false);
	const [full, setFull] = useState(false);
	useBackLayer(full, () => setFull(false), 75);
	const failed = result.isError === true;
	const text = stripFence(result.output);
	const parts: React.ReactNode[] = [];
	if (info.blocked || failed) {
		parts.push(
			<div key="blocked" className="tool-note red">
				{info.blocked ?? text.split("\n")[0]}
			</div>,
		);
	}
	if (info.title || info.url) {
		parts.push(
			<div key="page" className="tool-note">
				{info.title ? <b>{info.title}</b> : null} {info.url ? <span className="web-url dim">{info.url}</span> : null}
			</div>,
		);
	}
	if (info.action === "snapshot" && !failed) {
		const n = info.elements ?? 0;
		parts.push(
			<button key="snap" type="button" className="tool-note link-like" onClick={() => setOpen((o) => !o)} aria-expanded={open} data-testid="browser-snapshot">
				Snapshot · <b>{n}</b> interactive element{n === 1 ? "" : "s"} · {countLines(text)} lines <span className="untrusted-tag">untrusted</span> {open ? "" : <span className="dim">(click to show)</span>}
			</button>,
		);
		if (open) parts.push(<OutputBlock key="snap-out" text={text} preview={60} />);
	}
	if (info.screenshot) {
		const src = browserFileUrl(conversationId, "shots", info.screenshot);
		parts.push(
			<button key="shot" type="button" className="browser-thumb" onClick={() => setFull(true)} title="Open full size" data-testid="browser-screenshot">
				<img src={src} alt={`Screenshot of ${info.origin ?? "the page"}`} loading="lazy" />
			</button>,
		);
		if (full) {
			parts.push(
				<ScreenshotLightbox key="full" src={src} alt={`Screenshot of ${info.origin ?? "the page"}`} onClose={() => setFull(false)} />,
			);
		}
	}
	const files = info.download ? [info.download] : (info.downloads ?? []);
	if (files.length > 0) {
		parts.push(
			<ul key="files" className="browser-files" data-testid="browser-downloads">
				{files.map((f) => (
					<li key={f.name}>
						<a href={browserFileUrl(conversationId, "downloads", f.name)} download={f.name}>
							{f.name}
						</a>{" "}
						<span className="dim">{formatBytes(f.bytes)}</span> <span className="untrusted-tag">untrusted</span>
					</li>
				))}
			</ul>,
		);
	}
	const plain = info.action !== "snapshot" && !info.screenshot && files.length === 0 && !failed;
	if (plain) parts.push(<OutputBlock key="out" text={text} preview={3} />);
	return <>{parts}</>;
}

/** The full-size screenshot: a modal dialog that takes focus, closes on Escape or a click, and gives focus back to the thumbnail. */
function ScreenshotLightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
	const boxRef = useRef<HTMLDivElement>(null);
	useModalKeys(boxRef, onClose);
	return (
		<div ref={boxRef} className="browser-lightbox" role="dialog" aria-modal="true" aria-label="Screenshot" tabIndex={-1} onClick={onClose}>
			<img src={src} alt={alt} />
		</div>
	);
}

/** Approval prompt detail for a browser call: what it does where. */
export function BrowserApprovalLine({ browser, standing }: { browser: { action: string; origin: string; target?: string }; standing: boolean }) {
	return (
		<div className="browser-approval" data-testid="browser-approval">
			<span className="browser-action">{browser.action}</span> on <b className="browser-origin">{browser.origin}</b>
			{browser.target ? (
				<>
					{" "}
					· <code>{browser.target}</code>
				</>
			) : null}
			{standing ? <div className="dim small">“Don't ask again” covers interacting with this site in this conversation, for the approval period.</div> : null}
		</div>
	);
}

/** The live view panel (the browser's screen over VNC): LiveView.tsx. */
export { BrowserLivePanel } from "./LiveView.tsx";
