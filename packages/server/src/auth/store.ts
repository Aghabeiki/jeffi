/**
 * The household's accounts and their login sessions, in `<data>/jeffi.sqlite` (tables `users`, `sessions`, src/store/db.ts).
 *
 * - Many accounts. Each has a role (`admin`, `member`, `restricted`) and its policy (areas, domains, locks, automations)
 *   in its `users` row; nothing of it is kept anywhere else. `admin` is the owner's role: the first account is created
 *   by "Create admin" (a local password) or by the first Home Assistant admin who signs in; every later Home Assistant
 *   person starts as `member`, and only an admin promotes anyone.
 * - A session is a random 256-bit id in a cookie; the database keeps only its sha256, so a copy of the database does
 *   not log anyone in. Sessions last 30 days from their last use (sliding).
 * - Nothing is cached: every check reads the database, so `reset-admin` run against a live server (another process)
 *   applies at once. A disabled or demoted account loses its sessions in the same transaction.
 */
import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ActorView, HouseholdUserRecord, UserRole } from "@jeffi/shared/protocol";
import { SettingsDb, transaction } from "../store/db.ts";
import { dummyHash, hashPassword, passwordProblem, verifyPassword } from "./password.ts";

export const SESSION_TTL_MS = 30 * 24 * 3600_000;
/** A session's expiry is pushed forward at most this often (fewer writes). */
const TOUCH_EVERY_MS = 60_000;
const USERNAME = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
const ROLES: readonly UserRole[] = ["admin", "member", "restricted"];
export const RANK: Record<UserRole, number> = { admin: 2, member: 1, restricted: 0 };
const AREA_OR_DOMAIN = /^[a-z0-9_]{1,100}$/;
const NOTIFY_TARGET = /^(notify\.)?mobile_app_[a-z0-9_]+$/;
const MAX_LIST = 500;

/** The person behind a request or socket. */
export type Actor = ActorView;

export interface Session {
	/** sha256 of the cookie value (what the database stores). */
	idHash: string;
	userId: number;
	username: string;
	createdAt: number;
	lastSeen: number;
	expiresAt: number;
}

export interface UserPolicyPatch {
	role?: UserRole;
	allowedAreas?: string[];
	allowedDomains?: string[];
	canLocks?: boolean;
	canAutomations?: boolean;
	/** `null` or "" clears it. */
	notifyTarget?: string | null;
	disabled?: boolean;
}

export interface HaUserInput {
	haUserId: string;
	username: string;
	displayName: string;
	isHaAdmin: boolean;
	/** Home Assistant could not say whether this person is an admin: while no admin exists their role stays unlocked, to be fixed once it answers. */
	haUnreachable?: boolean;
	defaultMemberAreas?: string[];
}

export class AuthError extends Error {
	override name = "AuthError";
}

/** A Home Assistant person whose account an admin disabled. */
export class AuthDisabledError extends AuthError {
	override name = "AuthDisabledError";
}

interface UserRow {
	id: number;
	username: string;
	display_name: string;
	password_hash: string | null;
	ha_user_id: string | null;
	role: UserRole;
	role_locked: number;
	allowed_areas: string;
	allowed_domains: string;
	can_locks: number;
	can_automations: number;
	notify_target: string | null;
	disabled: number;
	created_at: number;
	updated_at: number;
}
interface SessionRow {
	id_hash: string;
	user_id: number;
	created_at: number;
	last_seen: number;
	expires_at: number;
	username: string;
}

const USER_COLUMNS = "id, username, display_name, password_hash, ha_user_id, role, role_locked, allowed_areas, allowed_domains, can_locks, can_automations, notify_target, disabled, created_at, updated_at";
const SESSION_SELECT = "SELECT s.id_hash, s.user_id, s.created_at, s.last_seen, s.expires_at, u.username FROM sessions s JOIN users u ON u.id = s.user_id";

export function hashSessionId(id: string): string {
	return createHash("sha256").update(id).digest("hex");
}

export function usernameProblem(username: unknown): string | undefined {
	if (typeof username !== "string" || username.trim() === "") return "the username is missing";
	if (!USERNAME.test(username.trim())) return "the username: letters, digits, . _ @ - (at most 64, starting with a letter or digit)";
	return undefined;
}

function strings(text: string): string[] {
	try {
		const value = JSON.parse(text) as unknown;
		return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
	} catch {
		return [];
	}
}

function actorOf(row: UserRow): Actor {
	return {
		userId: Number(row.id),
		username: row.username,
		displayName: row.display_name === "" ? row.username : row.display_name,
		...(row.ha_user_id === null ? {} : { haUserId: row.ha_user_id }),
		hasPassword: row.password_hash !== null,
		role: row.role,
		allowedAreas: strings(row.allowed_areas),
		allowedDomains: strings(row.allowed_domains),
		canLocks: Number(row.can_locks) === 1,
		canAutomations: Number(row.can_automations) === 1,
		...(row.notify_target === null ? {} : { notifyTarget: row.notify_target }),
	};
}

function sessionOf(row: SessionRow): Session {
	return { idHash: row.id_hash, userId: Number(row.user_id), username: row.username, createdAt: Number(row.created_at), lastSeen: Number(row.last_seen), expiresAt: Number(row.expires_at) };
}

/** A login name from a Home Assistant name: lowercase letters, digits, `.`, `_`, `-`. */
function slug(raw: string): string {
	const text = raw.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+|-+$/g, "").slice(0, 56);
	return text === "" ? "ha-user" : text;
}

function checkList(value: unknown, what: string): string[] {
	if (!Array.isArray(value) || value.length > MAX_LIST) throw new AuthError(`${what} must be a list of at most ${MAX_LIST}`);
	const out: string[] = [];
	for (const item of value) {
		if (typeof item !== "string" || !AREA_OR_DOMAIN.test(item)) throw new AuthError(`${what}: "${String(item).slice(0, 40)}" is not a valid id`);
		if (!out.includes(item)) out.push(item);
	}
	return out;
}

/**
 * Every field of a policy patch has its exact runtime type and form (a JSON frame may carry "false", 0 or a bad id).
 * Throws AuthError; the Household save runs it over each person's patch before anything is applied.
 */
export function checkUserPolicyPatch(patch: UserPolicyPatch): void {
	if (patch === null || typeof patch !== "object" || Array.isArray(patch)) throw new AuthError("the change must be an object");
	for (const key of ["disabled", "canLocks", "canAutomations"] as const) {
		if (patch[key] !== undefined && typeof patch[key] !== "boolean") throw new AuthError(`${key} must be true or false`);
	}
	if (patch.role !== undefined && !ROLES.includes(patch.role)) throw new AuthError("the role is admin, member or restricted");
	const target: unknown = patch.notifyTarget;
	if (target !== undefined && target !== null && (typeof target !== "string" || (target.trim() !== "" && !NOTIFY_TARGET.test(target.trim())))) {
		throw new AuthError("the phone to notify must be a notify.mobile_app_* service");
	}
	if (patch.allowedAreas !== undefined) checkList(patch.allowedAreas, "the areas");
	if (patch.allowedDomains !== undefined) checkList(patch.allowedDomains, "the domains");
}

export class AuthStore {
	readonly #handle: SettingsDb;
	readonly #db: DatabaseSync;
	readonly #now: () => number;
	readonly #revoked = new Set<(userId: number) => void>();
	readonly #changed = new Set<(userId: number) => void>();

	constructor(dataDir: string, now: () => number = Date.now) {
		this.#handle = SettingsDb.open(dataDir);
		this.#db = this.#handle.db;
		this.#now = now;
	}

	close(): void {
		this.#handle.close();
	}

	/** Called (after the commit) with the id of a person whose sessions just ended because they were disabled or demoted. */
	onUserRevoked(listener: (userId: number) => void): () => void {
		this.#revoked.add(listener);
		return () => this.#revoked.delete(listener);
	}

	/** Called (after the commit) with the id of a person whose role, areas, domains or switches an admin just changed. */
	onUserChanged(listener: (userId: number) => void): () => void {
		this.#changed.add(listener);
		return () => this.#changed.delete(listener);
	}

	#user(userId: number): UserRow | undefined {
		return this.#db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).get(userId) as UserRow | undefined;
	}

	#userByName(username: string): UserRow | undefined {
		return this.#db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE lower(username) = lower(?)`).get(username.trim()) as UserRow | undefined;
	}

	/** An active admin exists. */
	hasAdmin(): boolean {
		return this.#db.prepare("SELECT 1 AS one FROM users WHERE role = 'admin' AND disabled = 0 LIMIT 1").get() !== undefined;
	}

	/** The enabled person with this id; undefined when unknown or disabled. */
	actor(userId: number): Actor | undefined {
		const row = this.#user(userId);
		return row === undefined || Number(row.disabled) === 1 ? undefined : actorOf(row);
	}

	/** The enabled person linked to this Home Assistant user id; undefined when unknown or disabled. */
	actorByHaUserId(haUserId: string): Actor | undefined {
		const row = this.#db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE ha_user_id = ?`).get(haUserId) as UserRow | undefined;
		return row === undefined || Number(row.disabled) === 1 ? undefined : actorOf(row);
	}

	/** The live account behind a user id for the guard, `disabled` included (a disabled or deleted person must stop at once). */
	actorById(userId: number): (Actor & { disabled: boolean }) | undefined {
		const row = this.#user(userId);
		return row === undefined ? undefined : { ...actorOf(row), disabled: Number(row.disabled) === 1 };
	}

	#insertAdmin(username: string, hash: string, now: number): number {
		const result = this.#db
			.prepare("INSERT INTO users (username, display_name, password_hash, role, role_locked, created_at, updated_at) VALUES (?, ?, ?, 'admin', 1, ?, ?)")
			.run(username, username, hash, now, now);
		return Number(result.lastInsertRowid);
	}

	/** Create the first admin with a local password; fails once an admin exists. */
	async setup(username: string, password: string): Promise<Actor> {
		const problem = usernameProblem(username) ?? passwordProblem(password);
		if (problem !== undefined) throw new AuthError(problem);
		const hash = await hashPassword(password);
		const now = this.#now();
		const id = transaction(this.#db, () => {
			if (this.hasAdmin()) return undefined;
			if (this.#userByName(username) !== undefined) throw new AuthError("that username is taken");
			return this.#insertAdmin(username.trim(), hash, now);
		});
		if (id === undefined) throw new AuthError("the admin account already exists");
		return this.actor(id)!;
	}

	/** Log in with a local password: a new session for an enabled person, undefined otherwise (same work either way). */
	async login(username: unknown, password: unknown, userAgent?: string): Promise<{ id: string; session: Session; actor: Actor } | undefined> {
		const row = typeof username === "string" ? this.#userByName(username) : undefined;
		const ok = await verifyPassword(typeof password === "string" ? password : "", row?.password_hash ?? (await dummyHash()));
		if (!ok || row === undefined || row.password_hash === null || Number(row.disabled) === 1) return undefined;
		return { ...this.createSession(row.id, userAgent), actor: actorOf(row) };
	}

	/** Whether `password` is this person's local password. */
	async verifyPassword(userId: number, password: string): Promise<boolean> {
		const row = this.#user(userId);
		const ok = await verifyPassword(password, row?.password_hash ?? (await dummyHash()));
		return ok && row !== undefined && row.password_hash !== null && Number(row.disabled) === 0;
	}

	/** Set this person's local password; their other sessions end, except `keepIdHash` (the one that asked, if any). */
	async setPassword(userId: number, password: string, keepIdHash?: string): Promise<void> {
		const problem = passwordProblem(password);
		if (problem !== undefined) throw new AuthError(problem);
		if (this.#user(userId) === undefined) throw new AuthError("there is no such account");
		const hash = await hashPassword(password);
		transaction(this.#db, () => {
			this.#db.prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?").run(hash, this.#now(), userId);
			this.#db.prepare("DELETE FROM sessions WHERE user_id = ? AND id_hash != ?").run(userId, keepIdHash ?? "");
		});
	}

	/** Start a session; returns the cookie value (only its hash is stored). */
	createSession(userId: number, userAgent?: string): { id: string; session: Session } {
		const id = randomBytes(32).toString("base64url");
		const now = this.#now();
		const idHash = hashSessionId(id);
		this.#db.prepare("INSERT INTO sessions (id_hash, user_id, created_at, last_seen, expires_at, user_agent) VALUES (?, ?, ?, ?, ?, ?)").run(idHash, userId, now, now, now + SESSION_TTL_MS, userAgent?.slice(0, 200) ?? null);
		this.#db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now);
		return { id, session: this.sessionByHash(idHash)! };
	}

	/** The live session with this hash (its person enabled, not expired); no side effects. */
	sessionByHash(idHash: string): Session | undefined {
		const row = this.#db.prepare(`${SESSION_SELECT} WHERE s.id_hash = ? AND u.disabled = 0`).get(idHash) as SessionRow | undefined;
		return row === undefined || Number(row.expires_at) <= this.#now() ? undefined : sessionOf(row);
	}

	/**
	 * The live session and person for a cookie value, the expiry pushed forward (sliding). An expired session, or one of a
	 * disabled person, is deleted; undefined when unknown, expired or disabled.
	 */
	authenticate(id: string | undefined): { session: Session; actor: Actor } | undefined {
		if (typeof id !== "string" || id === "" || id.length > 200) return undefined;
		const idHash = hashSessionId(id);
		const row = this.#db.prepare(`${SESSION_SELECT} WHERE s.id_hash = ?`).get(idHash) as SessionRow | undefined;
		if (row === undefined) return undefined;
		const user = this.#user(row.user_id);
		const now = this.#now();
		if (user === undefined || Number(user.disabled) === 1 || Number(row.expires_at) <= now) {
			this.revoke(idHash);
			return undefined;
		}
		let session = sessionOf(row);
		if (now - session.lastSeen >= TOUCH_EVERY_MS) {
			this.#db.prepare("UPDATE sessions SET last_seen = ?, expires_at = ? WHERE id_hash = ?").run(now, now + SESSION_TTL_MS, idHash);
			session = { ...session, lastSeen: now, expiresAt: now + SESSION_TTL_MS };
		}
		return { session, actor: actorOf(user) };
	}

	revoke(idHash: string): boolean {
		return Number(this.#db.prepare("DELETE FROM sessions WHERE id_hash = ?").run(idHash).changes) > 0;
	}

	/** Everyone signs in again (an imported install, src/store/data-import.ts). */
	endAllSessions(): void {
		this.#db.prepare("DELETE FROM sessions").run();
	}

	/** End every other session of the person who owns `keepIdHash`; returns how many ended. */
	revokeOthers(keepIdHash: string): number {
		const owner = this.#db.prepare("SELECT user_id FROM sessions WHERE id_hash = ?").get(keepIdHash) as { user_id: number } | undefined;
		if (owner === undefined) return 0;
		return Number(this.#db.prepare("DELETE FROM sessions WHERE user_id = ? AND id_hash != ?").run(owner.user_id, keepIdHash).changes);
	}

	/** One person's live sessions (newest use first). */
	sessions(userId: number): Session[] {
		const rows = this.#db.prepare(`${SESSION_SELECT} WHERE s.user_id = ? AND s.expires_at > ? ORDER BY s.last_seen DESC`).all(userId, this.#now()) as unknown as SessionRow[];
		return rows.map(sessionOf);
	}

	/** reset-admin: a local admin with this username and password (made or updated); their sessions end. Other accounts stay. */
	async resetAdmin(username: string, password: string): Promise<Actor> {
		const problem = usernameProblem(username) ?? passwordProblem(password);
		if (problem !== undefined) throw new AuthError(problem);
		const hash = await hashPassword(password);
		const now = this.#now();
		const id = transaction(this.#db, () => {
			const row = this.#userByName(username);
			if (row === undefined) return this.#insertAdmin(username.trim(), hash, now);
			this.#db.prepare("UPDATE users SET password_hash = ?, role = 'admin', role_locked = 1, disabled = 0, updated_at = ? WHERE id = ?").run(hash, now, row.id);
			this.#db.prepare("DELETE FROM sessions WHERE user_id = ?").run(row.id);
			return Number(row.id);
		});
		return this.actor(id)!;
	}

	/**
	 * reset-admin --clear: every local-only account and every local password go, and so do the sessions of the people who
	 * had one. Accounts linked to Home Assistant stay (they sign in through it); with none, the next visit shows "Create admin".
	 */
	clearLocal(): void {
		transaction(this.#db, () => {
			this.#db.exec("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE ha_user_id IS NULL OR password_hash IS NOT NULL)");
			this.#db.exec("DELETE FROM users WHERE ha_user_id IS NULL");
			this.#db.exec("UPDATE users SET password_hash = NULL");
		});
	}

	/** The account of a Home Assistant person, made on first sight (`member`, or `admin` for the very first admin). */
	upsertHaUser(input: HaUserInput): Actor {
		const now = this.#now();
		const id = transaction(this.#db, () => {
			const existing = this.#db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE ha_user_id = ?`).get(input.haUserId) as UserRow | undefined;
			if (existing !== undefined) {
				if (Number(existing.disabled) === 1) throw new AuthDisabledError("this account is disabled");
				const name = input.displayName.trim().slice(0, 100);
				if (name !== "" && name !== existing.display_name) this.#db.prepare("UPDATE users SET display_name = ?, updated_at = ? WHERE id = ?").run(name, now, existing.id);
				if (Number(existing.role_locked) === 0 && input.haUnreachable !== true) {
					if (input.isHaAdmin && !this.hasAdmin()) this.#db.prepare("UPDATE users SET role = 'admin', role_locked = 1, allowed_areas = '[]', updated_at = ? WHERE id = ?").run(now, existing.id);
					else this.#db.prepare("UPDATE users SET role_locked = 1, updated_at = ? WHERE id = ?").run(now, existing.id);
				}
				return Number(existing.id);
			}
			const admin = input.isHaAdmin && !this.hasAdmin();
			const base = slug(input.username !== "" ? input.username : input.displayName);
			let username = base;
			for (let n = 2; this.#userByName(username) !== undefined; n++) username = `${base.slice(0, 60)}-${n}`;
			const areas = admin ? [] : checkList(input.defaultMemberAreas ?? [], "the default areas");
			const result = this.#db
				.prepare("INSERT INTO users (username, display_name, ha_user_id, role, role_locked, allowed_areas, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
				.run(username, input.displayName.trim().slice(0, 100) || username, input.haUserId, admin ? "admin" : "member", input.haUnreachable === true && !this.hasAdmin() ? 0 : 1, JSON.stringify(areas), now, now);
			return Number(result.lastInsertRowid);
		});
		return this.actor(id)!;
	}

	/** Link an admin's account to a Home Assistant person (so they can sign in through it too). */
	linkHaUser(adminUserId: number, haUserId: string, displayName?: string): Actor {
		const now = this.#now();
		transaction(this.#db, () => {
			const admin = this.#user(adminUserId);
			if (admin === undefined || admin.role !== "admin" || Number(admin.disabled) === 1) throw new AuthError("only an active admin can link a Home Assistant account");
			const other = this.#db.prepare("SELECT id FROM users WHERE ha_user_id = ?").get(haUserId) as { id: number } | undefined;
			if (other !== undefined && Number(other.id) !== adminUserId) throw new AuthError("that Home Assistant account already belongs to another user");
			if (admin.ha_user_id !== null && admin.ha_user_id !== haUserId) throw new AuthError("this account is already linked to another Home Assistant user");
			const name = displayName?.trim().slice(0, 100);
			this.#db.prepare("UPDATE users SET ha_user_id = ?, display_name = ?, updated_at = ? WHERE id = ?").run(haUserId, name === undefined || name === "" ? admin.display_name : name, now, adminUserId);
		});
		return this.actor(adminUserId)!;
	}

	listUsers(): HouseholdUserRecord[] {
		const now = this.#now();
		const counts = new Map((this.#db.prepare("SELECT user_id, COUNT(*) AS n FROM sessions WHERE expires_at > ? GROUP BY user_id").all(now) as { user_id: number; n: number }[]).map((r) => [Number(r.user_id), Number(r.n)]));
		const rows = this.#db.prepare(`SELECT ${USER_COLUMNS} FROM users ORDER BY id`).all() as unknown as UserRow[];
		return rows.map((row) => ({ ...actorOf(row), disabled: Number(row.disabled) === 1, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at), activeSessions: counts.get(Number(row.id)) ?? 0 }));
	}

	/**
	 * Change one person's policy. The last active admin can be neither disabled nor demoted. Disabling or lowering the role
	 * ends their sessions at once and tells the `onUserRevoked` listeners (open sockets close).
	 */
	updateUserPolicy(userId: number, patch: UserPolicyPatch): Actor {
		let revoke = false;
		transaction(this.#db, () => {
			const row = this.#user(userId);
			if (row === undefined) throw new AuthError("there is no such account");
			checkUserPolicyPatch(patch);
			const role = patch.role ?? row.role;
			const disabled = patch.disabled ?? Number(row.disabled) === 1;
			const areas = patch.allowedAreas === undefined ? strings(row.allowed_areas) : checkList(patch.allowedAreas, "the areas");
			const domains = patch.allowedDomains === undefined ? strings(row.allowed_domains) : checkList(patch.allowedDomains, "the domains");
			let target = row.notify_target;
			if (patch.notifyTarget !== undefined) {
				if (patch.notifyTarget === null || patch.notifyTarget.trim() === "") target = null;
				else target = patch.notifyTarget.trim().replace(/^notify\./, "");
			}
			const wasActiveAdmin = row.role === "admin" && Number(row.disabled) === 0;
			if (wasActiveAdmin && (role !== "admin" || disabled)) {
				const others = this.#db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0 AND id != ?").get(userId) as { n: number };
				if (Number(others.n) === 0) throw new AuthError("the last active admin cannot be disabled or demoted");
			}
			revoke = (disabled && Number(row.disabled) === 0) || RANK[role] < RANK[row.role];
			this.#db
				.prepare("UPDATE users SET role = ?, role_locked = 1, allowed_areas = ?, allowed_domains = ?, can_locks = ?, can_automations = ?, notify_target = ?, disabled = ?, updated_at = ? WHERE id = ?")
				.run(role, JSON.stringify(areas), JSON.stringify(domains), (patch.canLocks ?? Number(row.can_locks) === 1) ? 1 : 0, (patch.canAutomations ?? Number(row.can_automations) === 1) ? 1 : 0, target, disabled ? 1 : 0, this.#now(), userId);
			if (revoke) this.#db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
		});
		if (revoke) for (const listener of this.#revoked) listener(userId);
		for (const listener of this.#changed) listener(userId);
		return actorOf(this.#user(userId)!);
	}
}
