/** Test helpers: write the owner's custom roles and runbooks the way Settings does (the settings section, validated by its parser). */
import { checkRole, ROLES_SECTION, RoleError } from "../src/agents/roles.ts";
import { checkRunbook, RUNBOOKS_SECTION, RunbookError } from "../src/memory/skills.ts";
import { SettingsConflict, SettingsError, type SettingsStore } from "../src/store/settings.ts";

type Options = { original?: string; expectRevision?: number; now?: number };

export function saveRole(store: SettingsStore, raw: unknown, options: Options = {}): void {
	const role = checkRole(raw);
	try {
		store.update(
			ROLES_SECTION,
			(v) => {
				const list = v.roles;
				const at = options.original === undefined ? -1 : list.findIndex((r) => r.name === options.original);
				if (options.original !== undefined && at === -1) throw new RoleError(`no custom role named ${options.original}`);
				if (list.some((r, i) => r.name === role.name && i !== at)) throw new RoleError(`a custom role named ${role.name} exists already`);
				if (at === -1) list.push(role);
				else list[at] = role;
				return { roles: list };
			},
			{ ...(options.expectRevision === undefined ? {} : { expectRevision: options.expectRevision }) },
		);
	} catch (error) {
		if (error instanceof SettingsError && !(error instanceof SettingsConflict)) throw new RoleError(error.message.replace(/^role: /, ""));
		throw error;
	}
}

export function removeRole(store: SettingsStore, name: string): void {
	store.update(
		ROLES_SECTION,
		(v) => {
			if (!v.roles.some((r) => r.name === name)) throw new RoleError(`no custom role named ${name}`);
			return { roles: v.roles.filter((r) => r.name !== name) };
		},
	);
}

export function saveRunbook(store: SettingsStore, raw: unknown, options: Options = {}): void {
	const book = checkRunbook(raw);
	try {
		store.update(
			RUNBOOKS_SECTION,
			(v) => {
				const list = v.runbooks;
				const at = options.original === undefined ? -1 : list.findIndex((r) => r.name === options.original);
				if (options.original !== undefined && at === -1) throw new RunbookError(`no custom runbook named ${options.original}`);
				if (list.some((r, i) => r.name === book.name && i !== at)) throw new RunbookError(`a custom runbook named ${book.name} exists already`);
				const entry = { ...book, updatedAt: options.now ?? Date.now() };
				if (at === -1) list.push(entry);
				else list[at] = entry;
				return { runbooks: list };
			},
			{ ...(options.expectRevision === undefined ? {} : { expectRevision: options.expectRevision }) },
		);
	} catch (error) {
		if (error instanceof SettingsError && !(error instanceof SettingsConflict)) throw new RunbookError(error.message.replace(/^runbook: /, ""));
		throw error;
	}
}

export function removeRunbook(store: SettingsStore, name: string): void {
	store.update(
		RUNBOOKS_SECTION,
		(v) => {
			if (!v.runbooks.some((r) => r.name === name)) throw new RunbookError(`no custom runbook named ${name}`);
			return { runbooks: v.runbooks.filter((r) => r.name !== name) };
		},
	);
}
