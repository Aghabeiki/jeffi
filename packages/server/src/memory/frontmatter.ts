/** Markdown with YAML front matter (`---\n...\n---\nbody`), as Agent Skills and agent role files use it. */
import { parse } from "yaml";

export function parseFrontMatter(text: string): { data: Record<string, unknown>; body: string } {
	const normalized = text.replace(/^﻿/, "").replace(/\r\n/g, "\n");
	const m = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized);
	if (!m) return { data: {}, body: normalized.trim() };
	const raw = parse(m[1]!) as unknown;
	const data = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	return { data, body: normalized.slice(m[0].length).trim() };
}
