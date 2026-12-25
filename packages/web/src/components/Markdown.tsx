/**
 * Model text → React elements via react-markdown (no raw HTML: `rehype-raw`
 * is deliberately not used, and HTML in the source is shown as literal text). Links open in
 * a new tab without referrer; only http(s)/mailto URLs survive.
 */
import { isValidElement, memo, type ReactNode, useEffect, useRef, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { copyText } from "../lib/clipboard.ts";
import { markdownTable } from "../lib/format.ts";

interface MdNode {
	type: string;
	value?: string;
	children?: MdNode[];
}

/** Turns raw HTML in the source into literal text: `kubectl logs <pod>` keeps its `<pod>`, nothing is ever parsed as HTML. */
function remarkHtmlAsText() {
	const walk = (node: MdNode) => {
		if (node.type === "html") node.type = "text";
		node.children?.forEach(walk);
	};
	return (tree: MdNode) => walk(tree);
}

const SAFE_URL = /^(https?:|mailto:|#)/i;

function urlTransform(url: string): string {
	return SAFE_URL.test(url.trim()) ? url : "";
}

function extractText(node: ReactNode): string {
	if (node === null || node === undefined || typeof node === "boolean") return "";
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(extractText).join("");
	if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
	return "";
}

function extractLang(node: ReactNode): string {
	if (Array.isArray(node)) {
		for (const item of node) {
			const found = extractLang(item);
			if (found) return found;
		}
		return "";
	}
	if (isValidElement<{ className?: string }>(node) && typeof node.props.className === "string") {
		const m = /(?:^|\s)language-([a-z0-9_+-]+)/i.exec(node.props.className);
		if (m?.[1]) return m[1].toLowerCase();
	}
	return "";
}

/** A block of an answer with a bar on top: what it is, and a button that copies it. */
function CopyFrame({ what, label, className = "", copy, children }: { what: string; label: string; className?: string; copy: () => Promise<boolean>; children: ReactNode }) {
	const [copied, setCopied] = useState(false);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => () => {
		if (timerRef.current) clearTimeout(timerRef.current);
	}, []);
	const onCopy = () => {
		void copy().then((ok) => {
			if (!ok) return;
			setCopied(true);
			if (timerRef.current) clearTimeout(timerRef.current);
			timerRef.current = setTimeout(() => setCopied(false), 1800);
		});
	};
	return (
		<div className={`md-frame ${className}`}>
			<div className="md-bar">
				<span className="md-label">{label}</span>
				<button type="button" className={`md-copy${copied ? " copied" : ""}`} onClick={onCopy} aria-label={copied ? `Copied ${what}` : `Copy ${what}`} data-testid={`${what}-copy`}>
					{copied ? "✓ Copied" : "Copy"}
				</button>
			</div>
			{children}
		</div>
	);
}

function CodeBlock({ children }: { children?: ReactNode }) {
	return (
		<CopyFrame what="code" label={extractLang(children)} copy={() => copyText(extractText(children).replace(/\n$/, ""))}>
			<pre className="md-pre">{children}</pre>
		</CopyFrame>
	);
}

/** Copies as a Markdown table, and as a real one for a document or a spreadsheet. */
function Table({ children }: { children?: ReactNode }) {
	const ref = useRef<HTMLTableElement>(null);
	const copy = async () => {
		const table = ref.current;
		if (!table) return false;
		return copyText(markdownTable([...table.rows].map((r) => [...r.cells].map((c) => c.textContent))), table.outerHTML);
	};
	return (
		<CopyFrame what="table" label="table" className="md-frame-table" copy={copy}>
			<div className="md-table-wrap">
				<table ref={ref}>{children}</table>
			</div>
		</CopyFrame>
	);
}

const components: Components = {
	a: ({ href, children }) =>
		href ? (
			<a href={href} target="_blank" rel="noopener noreferrer nofollow">
				{children}
			</a>
		) : (
			<span>{children}</span>
		),
	img: ({ alt }) => <span>[image{alt ? `: ${alt}` : ""}]</span>,
	table: ({ children }) => <Table>{children}</Table>,
	pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
	input: ({ checked }) => <span>{checked ? "[x]" : "[ ]"}</span>,
};

export const Markdown = memo(function Markdown({ text }: { text: string }) {
	return (
		<div className="md">
			<ReactMarkdown remarkPlugins={[remarkGfm, remarkHtmlAsText]} components={components} urlTransform={urlTransform}>
				{text}
			</ReactMarkdown>
		</div>
	);
});
