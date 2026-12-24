/** The first non-blank line of an error or command output, cut at 300 characters: what a one-line status or refusal shows. */
export function firstLine(text: string): string {
	const line = text.split("\n").find((l) => l.trim() !== "") ?? text;
	return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}
