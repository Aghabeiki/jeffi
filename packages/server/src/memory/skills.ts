/**
 * Runbooks as Agent Skills. Built-in starters are directories holding a `SKILL.md` (front matter `name`, `description`;
 * body = the runbook), optionally with more files, shipped in `packages/server/skills/`. The owner's own runbooks live in
 * the settings database (`runbooks` section, Settings → Runbooks): a name, a description and a markdown body; a custom
 * runbook with a built-in's name replaces it. Custom runbooks are read live, so the prompt's index and `skill_read` follow
 * a save from the next model request on. The agent saves one only through `runbook_save` (memory/runbook-save.ts), which
 * asks first every time.
 */
import { existsSync, readdirSync, readFileSync, type Stats, statSync } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defineSection, SettingsError, type SettingsStore } from "../store/settings.ts";
import { parseFrontMatter } from "./frontmatter.ts";

export const BUILTIN_SKILLS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../skills");
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SKILL_FILE = 256 * 1024;

/** Limits of custom runbooks. */
export const RUNBOOK_LIMITS = { maxBodyBytes: MAX_SKILL_FILE, maxRunbooks: 100, maxTotalBytes: 4 * 1024 * 1024, maxDescription: 500 } as const;

export class RunbookError extends Error {
	override name = "RunbookError";
}

export interface Skill {
	name: string;
	description: string;
	source: "builtin" | "package" | "custom";
	/** Built-in and package skills: the skill's directory. */
	dir?: string;
}

export interface CustomRunbook {
	name: string;
	description: string;
	body: string;
	updatedAt: number;
}

/** Validate a custom runbook (from the UI or a stored row): the SKILL.md rules plus the size cap. */
export function checkRunbook(raw: unknown): Omit<CustomRunbook, "updatedAt"> {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new RunbookError("a runbook must be an object");
	const r = raw as Record<string, unknown>;
	const name = typeof r.name === "string" ? r.name.trim() : "";
	if (!SKILL_NAME.test(name)) throw new RunbookError(`name "${name}" must be lowercase letters, digits and dashes (at most 64 characters)`);
	const description = typeof r.description === "string" ? r.description.trim().replace(/\s+/g, " ") : "";
	if (description === "") throw new RunbookError("description is required");
	if (description.length > RUNBOOK_LIMITS.maxDescription) throw new RunbookError(`description is longer than ${RUNBOOK_LIMITS.maxDescription} characters`);
	if (typeof r.body !== "string") throw new RunbookError("the runbook text must be a string");
	const body = r.body.replace(/\r\n?/g, "\n").trim();
	if (body === "") throw new RunbookError("the runbook text is empty");
	const bytes = Buffer.byteLength(body, "utf8");
	if (bytes > RUNBOOK_LIMITS.maxBodyBytes) throw new RunbookError(`the runbook is ${bytes} bytes; the limit is ${RUNBOOK_LIMITS.maxBodyBytes} (256 KiB)`);
	return { name, description, body };
}

export const RUNBOOKS_SECTION = defineSection<{ runbooks: CustomRunbook[] }>({
	id: "runbooks",
	defaults: () => ({ runbooks: [] }),
	parse(raw) {
		const list = (raw as { runbooks?: unknown } | null)?.runbooks ?? [];
		if (!Array.isArray(list)) throw new SettingsError("runbooks must be a list");
		if (list.length > RUNBOOK_LIMITS.maxRunbooks) throw new SettingsError(`at most ${RUNBOOK_LIMITS.maxRunbooks} custom runbooks`);
		const seen = new Set<string>();
		let total = 0;
		const runbooks = list.map((item) => {
			try {
				const book = checkRunbook(item);
				if (seen.has(book.name)) throw new RunbookError(`two runbooks are named ${book.name}`);
				seen.add(book.name);
				total += Buffer.byteLength(book.body, "utf8");
				const at = (item as { updatedAt?: unknown }).updatedAt;
				return { ...book, updatedAt: typeof at === "number" ? at : 0 };
			} catch (error) {
				throw new SettingsError(`runbook: ${(error as Error).message}`);
			}
		});
		if (total > RUNBOOK_LIMITS.maxTotalBytes) throw new SettingsError(`custom runbooks may hold ${RUNBOOK_LIMITS.maxTotalBytes / 1024 / 1024} MiB in all`);
		return { runbooks };
	},
});

export class SkillsLibrary {
	readonly #store: SettingsStore | undefined;
	readonly #builtin: ReadonlyMap<string, Skill>;
	/** Size of each built-in's SKILL.md, taken when the library is built (boot) so Settings → Runbooks never touches the disk. */
	readonly #builtinBytes = new Map<string, number>();
	/** Skills of the enabled installed packages (src/packages/manager.ts), replaced on every package reload. */
	#packages = new Map<string, Skill>();
	readonly #listeners = new Set<() => void>();
	readonly #savedListeners = new Set<() => void>();
	/** Problems found while loading the built-ins (bad front matter), for the boot log. */
	readonly problems: string[] = [];

	/** `store`: where custom runbooks live; without one only the built-ins exist. */
	/** Reads the shipped built-in skills synchronously: the library is built once at boot, before the server listens. */
	constructor(store?: SettingsStore, builtinDir: string = BUILTIN_SKILLS_DIR) {
		this.#store = store;
		const skills = new Map<string, Skill>();
		if (existsSync(builtinDir)) {
			for (const entry of readdirSync(builtinDir).sort()) {
				const skillDir = join(builtinDir, entry);
				const file = join(skillDir, "SKILL.md");
				if (!statSync(skillDir).isDirectory() || !existsSync(file)) continue;
				try {
					const text = readFileSync(file, "utf8");
					const { data } = parseFrontMatter(text);
					const name = typeof data.name === "string" ? data.name.trim() : entry;
					const description = typeof data.description === "string" ? data.description.trim().replace(/\s+/g, " ") : "";
					if (!SKILL_NAME.test(name)) this.problems.push(`${file}: name "${name}" must be lowercase letters, digits and dashes`);
					else if (description === "") this.problems.push(`${file}: description is required`);
					else {
						skills.set(name, { name, description, dir: skillDir, source: "builtin" });
						this.#builtinBytes.set(name, Buffer.byteLength(text, "utf8"));
					}
				} catch (error) {
					this.problems.push(`${file}: ${(error as Error).message}`);
				}
			}
		}
		this.#builtin = skills;
	}

	builtin(): Skill[] {
		return [...this.#builtin.values()];
	}

	custom(): CustomRunbook[] {
		return this.#store?.value(RUNBOOKS_SECTION).runbooks ?? [];
	}

	/** Whether a built-in or package runbook has this name. */
	ships(name: string): boolean {
		return this.#builtin.has(name) || this.#packages.has(name);
	}

	/** Add one of the owner's runbooks, or replace the one of that name; the others stay as they are. */
	save(book: Omit<CustomRunbook, "updatedAt">): void {
		if (this.#store === undefined) throw new RunbookError("there is nowhere to save a runbook");
		this.#store.update(RUNBOOKS_SECTION, ({ runbooks }) => {
			const entry = { ...book, updatedAt: Date.now() };
			return { runbooks: runbooks.some((b) => b.name === book.name) ? runbooks.map((b) => (b.name === book.name ? entry : b)) : [...runbooks, entry] };
		});
		for (const fn of this.#savedListeners) fn();
	}

	/** Told after a `save` (not after one in Settings, which tells the open pages itself). */
	onSave(fn: () => void): () => void {
		this.#savedListeners.add(fn);
		return () => this.#savedListeners.delete(fn);
	}

	/** Replace the package skills (a package reload) and tell the listeners. */
	setPackageSkills(skills: readonly Skill[]): void {
		this.#packages = new Map(skills.map((s) => [s.name, s]));
		for (const fn of this.#listeners) fn();
	}

	/** Every runbook the agent can load, by name: custom beats package beats built-in. Sorted by name. */
	get skills(): ReadonlyMap<string, Skill> {
		const all = new Map([...this.#builtin, ...this.#packages]);
		for (const c of this.custom()) all.set(c.name, { name: c.name, description: c.description, source: "custom" });
		return new Map([...all.entries()].sort(([a], [b]) => a.localeCompare(b)));
	}

	onChange(fn: () => void): () => void {
		const unwatch = this.#store?.onChange(RUNBOOKS_SECTION, fn);
		this.#listeners.add(fn);
		return () => {
			unwatch?.();
			this.#listeners.delete(fn);
		};
	}

	/** The index for the system prompt, or undefined without skills. */
	index(): string | undefined {
		const skills = this.skills;
		if (skills.size === 0) return undefined;
		const lines = [...skills.values()].map((s) => `- ${s.name}: ${s.description}`);
		return `Runbooks (skills) you can load with skill_read when a task matches one; follow a loaded runbook unless the situation clearly differs:\n${lines.join("\n")}`;
	}

	/** The size in bytes of a built-in's SKILL.md (measured at boot). */
	builtinBytes(name: string): number {
		return this.#builtinBytes.get(name) ?? 0;
	}

	/** A built-in's SKILL.md in full (the owner's view; a custom runbook of the same name does not hide it). */
	async readBuiltin(name: string): Promise<string> {
		const skill = this.#builtin.get(name);
		if (skill?.dir === undefined) throw new Error(`No built-in runbook "${name}".`);
		return await readFile(join(skill.dir, "SKILL.md"), "utf8");
	}

	/** SKILL.md (or another file inside a built-in or package skill's directory) as text; a custom runbook is its text alone. */
	async read(name: string, file?: string): Promise<{ text: string; files: string[]; source: Skill["source"] }> {
		const custom = this.custom().find((c) => c.name === name);
		if (custom !== undefined) {
			if (file !== undefined && file !== "SKILL.md") throw new Error(`The runbook "${name}" has no other files; its text is all there is.`);
			return { text: custom.body, files: [], source: "custom" };
		}
		const skill = this.#packages.get(name) ?? this.#builtin.get(name);
		if (skill?.dir === undefined) throw new Error(`No skill "${name}". Skills: ${[...this.skills.keys()].join(", ") || "(none)"}.`);
		const root = await realpath(skill.dir);
		const target = await realpath(resolve(root, file ?? "SKILL.md"));
		if (target !== root && !target.startsWith(root + sep)) throw new Error(`"${file}" is outside the skill's directory`);
		if ((await stat(target)).size > MAX_SKILL_FILE) throw new Error(`"${file}" is too large to load`);
		return { text: await readFile(target, "utf8"), files: await listFiles(root), source: skill.source };
	}
}

const MAX_LIST_DEPTH = 6;
const MAX_LISTED = 50;

/**
 * The files of a skill directory, relative to `root`. A symlink is followed only when its real path stays inside the
 * skill's real root (a package can ship a link to /etc or to a parent directory), no directory is entered twice (a
 * link loop), and the walk stops at depth 6 and 50 files.
 */
async function listFiles(root: string, dir = root, out: string[] = [], depth = 0, seen = new Set<string>([root])): Promise<string[]> {
	if (depth > MAX_LIST_DEPTH) return out;
	for (const entry of (await readdir(dir)).sort()) {
		if (out.length > MAX_LISTED) break;
		const path = join(dir, entry);
		let real: string;
		let info: Stats;
		try {
			real = await realpath(path);
			info = await stat(real);
		} catch {
			continue; // a dangling link or a file that vanished: nothing to list
		}
		if (real !== root && !real.startsWith(root + sep)) continue;
		if (info.isDirectory()) {
			if (seen.has(real)) continue;
			seen.add(real);
			await listFiles(root, path, out, depth + 1, seen);
		} else out.push(relative(root, path));
	}
	return out;
}
