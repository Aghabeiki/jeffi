/**
 * Safe ANSI rendering: SGR colour/style codes become span descriptors; every
 * other escape sequence (cursor moves, OSC titles/links, …) is dropped. A lone
 * `\r` overwrites the current line, like a terminal does for progress bars.
 * Output is data for React text nodes — never HTML.
 */

export interface AnsiStyle {
	fg?: string;
	bg?: string;
	bold?: boolean;
	dim?: boolean;
	italic?: boolean;
	underline?: boolean;
	inverse?: boolean;
}

export interface AnsiSpan {
	text: string;
	style?: AnsiStyle;
}

export type AnsiLine = AnsiSpan[];

/** More characters than one row of the chat ever holds. */
const ROW_CHARS = 400;

function cutLine(line: AnsiLine, chars: number, tail: boolean): AnsiLine {
	const out: AnsiLine = [];
	for (const span of tail ? line.toReversed() : line) {
		if (chars <= 0) break;
		out.push({ ...span, text: tail ? span.text.slice(-chars) : span.text.slice(0, chars) });
		chars -= span.text.length;
	}
	return tail ? out.reverse() : out;
}

/**
 * The start (or with `tail` the end) of an output: always enough to fill `rows` rows on the screen, never much more, so a
 * line of a megabyte costs nothing while it is collapsed. The very same array when nothing had to go.
 */
export function clipLines(lines: AnsiLine[], rows: number, tail: boolean): AnsiLine[] {
	// One line over is shown: a button in its place would save nothing.
	const kept = lines.length <= rows + 1 ? lines : tail ? lines.slice(-rows) : lines.slice(0, rows);
	const out: AnsiLine[] = [];
	let chars = rows * ROW_CHARS;
	let cut = kept !== lines;
	for (const line of tail ? kept.toReversed() : kept) {
		const length = line.reduce((n, s) => n + s.text.length, 0);
		if (chars <= 0) {
			cut = true;
			break;
		}
		out.push(length > chars ? cutLine(line, chars, tail) : line);
		cut ||= length > chars;
		chars -= length;
	}
	if (!cut) return lines;
	return tail ? out.reverse() : out;
}

const BASIC = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;

/** Named colours become CSS variables (themeable); 256/truecolour become rgb(). */
function basic(n: number, bright: boolean): string {
	return `var(--ansi-${bright ? "bright-" : ""}${BASIC[n] ?? "white"})`;
}

function xterm256(n: number): string {
	if (n < 8) return basic(n, false);
	if (n < 16) return basic(n - 8, true);
	if (n < 232) {
		const i = n - 16;
		const steps = [0, 95, 135, 175, 215, 255];
		const r = steps[Math.floor(i / 36)] ?? 0;
		const g = steps[Math.floor(i / 6) % 6] ?? 0;
		const b = steps[i % 6] ?? 0;
		return `rgb(${r},${g},${b})`;
	}
	const v = 8 + (n - 232) * 10;
	return `rgb(${v},${v},${v})`;
}

function clampByte(n: number | undefined): number {
	if (n === undefined || !Number.isFinite(n)) return 0;
	return Math.max(0, Math.min(255, Math.trunc(n)));
}

function applySgr(style: AnsiStyle, params: number[]): AnsiStyle {
	const s: AnsiStyle = { ...style };
	if (params.length === 0) params = [0];
	for (let i = 0; i < params.length; i++) {
		const p = params[i] ?? 0;
		if (p === 0) {
			for (const k of Object.keys(s)) delete s[k as keyof AnsiStyle];
		} else if (p === 1) s.bold = true;
		else if (p === 2) s.dim = true;
		else if (p === 3) s.italic = true;
		else if (p === 4) s.underline = true;
		else if (p === 7) s.inverse = true;
		else if (p === 22) {
			delete s.bold;
			delete s.dim;
		} else if (p === 23) delete s.italic;
		else if (p === 24) delete s.underline;
		else if (p === 27) delete s.inverse;
		else if (p >= 30 && p <= 37) s.fg = basic(p - 30, false);
		else if (p === 39) delete s.fg;
		else if (p >= 40 && p <= 47) s.bg = basic(p - 40, false);
		else if (p === 49) delete s.bg;
		else if (p >= 90 && p <= 97) s.fg = basic(p - 90, true);
		else if (p >= 100 && p <= 107) s.bg = basic(p - 100, true);
		else if (p === 38 || p === 48) {
			const mode = params[i + 1];
			let colour: string | undefined;
			if (mode === 5) {
				colour = xterm256(clampByte(params[i + 2]));
				i += 2;
			} else if (mode === 2) {
				colour = `rgb(${clampByte(params[i + 2])},${clampByte(params[i + 3])},${clampByte(params[i + 4])})`;
				i += 4;
			}
			if (colour) {
				if (p === 38) s.fg = colour;
				else s.bg = colour;
			}
		}
	}
	return s;
}

function sameStyle(a: AnsiStyle | undefined, b: AnsiStyle | undefined): boolean {
	const ka = a ? Object.keys(a) : [];
	const kb = b ? Object.keys(b) : [];
	if (ka.length !== kb.length) return false;
	for (const k of ka) if (a![k as keyof AnsiStyle] !== b![k as keyof AnsiStyle]) return false;
	return true;
}

// ESC [ params intermediates final | ESC ] … (BEL | ESC \) | ESC P/X/^/_ … ESC \ | ESC single | C1 CSI (0x9b)
// eslint-disable-next-line no-control-regex
const ESCAPE = /\u001b\[([0-?]*)([ -/]*)([@-~])|\u009b([0-?]*)([ -/]*)([@-~])|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[PX^_][^\u001b]*(?:\u001b\\)?|\u001b[@-Z\\-_]|\u001b/g;

export function parseAnsi(text: string): AnsiLine[] {
	const lines: AnsiLine[] = [];
	let line: AnsiLine = [];
	let style: AnsiStyle = {};
	let buf = "";

	const flush = () => {
		if (!buf) return;
		const st = Object.keys(style).length ? { ...style } : undefined;
		const last = line[line.length - 1];
		if (last && sameStyle(last.style, st)) last.text += buf;
		else line.push(st ? { text: buf, style: st } : { text: buf });
		buf = "";
	};

	const plain = (chunk: string) => {
		for (let i = 0; i < chunk.length; i++) {
			const ch = chunk[i]!;
			if (ch === "\n") {
				flush();
				lines.push(line);
				line = [];
			} else if (ch === "\r") {
				if (chunk[i + 1] === "\n") continue; // CRLF
				// carriage return: next text overwrites the line
				buf = "";
				line = [];
			} else if (ch === "\t" || ch >= " ") {
				if (ch !== "\u007f") buf += ch;
			} // other C0 controls are dropped
		}
	};

	let last = 0;
	ESCAPE.lastIndex = 0;
	for (let m = ESCAPE.exec(text); m; m = ESCAPE.exec(text)) {
		plain(text.slice(last, m.index));
		last = ESCAPE.lastIndex;
		const params = m[1] ?? m[4];
		const inter = m[2] ?? m[5];
		const final = m[3] ?? m[6];
		if (final === "m" && params !== undefined && inter === "" && /^[0-9;:]*$/.test(params)) {
			flush();
			const nums = params === "" ? [] : params.split(/[;:]/).map((x) => (x === "" ? 0 : Number(x)));
			style = applySgr(style, nums);
		}
	}
	plain(text.slice(last));
	flush();
	lines.push(line);
	return lines;
}
