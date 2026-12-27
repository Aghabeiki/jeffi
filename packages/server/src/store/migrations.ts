/**
 * The schema of the server's settings database, as versioned migrations: applied once each, in order, recorded in
 * `schema_migrations` (src/store/db.ts runs them). Add a table by appending one; never edit one that has shipped.
 */
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type Migration = {
	/** Unique, ordered id, e.g. `0001_initial`. */
	id: string;
} & ({ sql: string } | { run(db: DatabaseSync): void });

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** This install's name on an MQTT broker: random, made once, and not a setting. */
function makeInstallId(db: DatabaseSync): void {
	db.exec("CREATE TABLE mqtt_install (id TEXT NOT NULL)");
	db.prepare("INSERT INTO mqtt_install (id) VALUES (?)").run(randomBytes(6).toString("hex"));
}

/** Remove the removed class `forbidden` from the rows of one origin; true when there was one. */
function dropForbidden(cells: unknown): boolean {
	if (!isObject(cells) || !Object.hasOwn(cells, "forbidden")) return false;
	delete cells.forbidden;
	return true;
}

/** True when the override is kept: one that loses its last rule here goes, since a rule-less override is refused. */
function keepOverride(override: unknown): boolean {
	if (!isObject(override)) return true;
	const origins = [override.interactive, override.unattended];
	const changed = origins.map(dropForbidden).includes(true);
	return !changed || origins.some((cells) => isObject(cells) && Object.keys(cells).length > 0);
}

/** Take the class `forbidden` out of a stored policy. A row that is not a JSON object stays as it is. */
function dropForbiddenClass(db: DatabaseSync): void {
	const row = db.prepare("SELECT value FROM settings WHERE section = 'policy'").get() as { value: string } | undefined;
	if (row === undefined) return;
	let doc: unknown;
	try {
		doc = JSON.parse(row.value);
	} catch {
		// Not JSON: nothing to take out. The settings store reports the section as unreadable.
		return;
	}
	if (!isObject(doc)) return;
	const before = JSON.stringify(doc);
	dropForbidden(doc.interactive);
	dropForbidden(doc.unattended);
	if (Array.isArray(doc.overrides)) doc.overrides = doc.overrides.filter(keepOverride);
	// A tool of that class is now `unknown`: it asks, and unattended runs refuse it.
	if (isObject(doc.tools)) for (const [name, cls] of Object.entries(doc.tools)) if (cls === "forbidden") doc.tools[name] = "unknown";
	const after = JSON.stringify(doc);
	if (after !== before) db.prepare("UPDATE settings SET value = ? WHERE section = 'policy'").run(after);
}

/** Every schema change, in order. */
export const MIGRATIONS: readonly Migration[] = [
	{
		id: "0001_initial",
		sql: `
CREATE TABLE settings (
	section TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	revision INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE secrets (
	name TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	meta TEXT NOT NULL DEFAULT '{}',
	updated_at INTEGER NOT NULL
);
CREATE TABLE conversation_prefs (
	conversation_id TEXT PRIMARY KEY,
	title TEXT,
	archived_at INTEGER
, locked_at INTEGER);
CREATE TABLE push_subscriptions (
	endpoint TEXT PRIMARY KEY,
	p256dh TEXT NOT NULL,
	auth TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE TABLE trusted_keys (
	address TEXT NOT NULL,
	port INTEGER NOT NULL,
	key_lines TEXT NOT NULL,
	fingerprints TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (address, port)
);
CREATE TABLE target_logins (
	user TEXT NOT NULL,
	address TEXT NOT NULL,
	port INTEGER NOT NULL,
	credential TEXT NOT NULL,
	label TEXT NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (user, address, port)
);
CREATE TABLE "users" (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	username TEXT NOT NULL UNIQUE,
	display_name TEXT NOT NULL DEFAULT '',
	password_hash TEXT,
	ha_user_id TEXT UNIQUE,
	role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member','restricted')),
	role_locked INTEGER NOT NULL DEFAULT 0,
	allowed_areas TEXT NOT NULL DEFAULT '[]',
	allowed_domains TEXT NOT NULL DEFAULT '[]',
	can_locks INTEGER NOT NULL DEFAULT 0,
	can_automations INTEGER NOT NULL DEFAULT 0,
	notify_target TEXT,
	disabled INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE sessions (
	id_hash TEXT PRIMARY KEY,
	user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	created_at INTEGER NOT NULL,
	last_seen INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	user_agent TEXT
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE TABLE ha_undo_log (
	id TEXT PRIMARY KEY,
	kind TEXT NOT NULL,
	target_id TEXT NOT NULL,
	summary TEXT NOT NULL,
	before_json TEXT,
	after_json TEXT,
	actor_user_id INTEGER,
	conversation_id TEXT,
	undone_at INTEGER,
	created_at INTEGER NOT NULL
);
CREATE TABLE "memory" (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	id TEXT NOT NULL UNIQUE,
	kind TEXT NOT NULL CHECK (kind IN ('owner','feedback','fact','reference','note','incident','episode')),
	title TEXT NOT NULL,
	body TEXT NOT NULL,
	subjects TEXT NOT NULL DEFAULT '[]',
	source TEXT NOT NULL CHECK (source IN ('owner','agent','unattended','import')),
	conversation_id TEXT,
	status TEXT NOT NULL CHECK (status IN ('active','unverified','archived')),
	reason TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	used_at INTEGER,
	meta TEXT,
	owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX memory_status ON memory(status, updated_at);
CREATE INDEX memory_owner_kind ON memory(owner_user_id, kind, status, updated_at DESC);
CREATE TABLE mcp_oauth_credentials (
	server_name TEXT NOT NULL,
	user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	server_url TEXT NOT NULL,
	state_json TEXT NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (server_name, user_id)
);
CREATE INDEX mcp_oauth_user ON mcp_oauth_credentials(user_id);
CREATE TABLE "hosts" (
	name TEXT PRIMARY KEY,
	address TEXT NOT NULL,
	port INTEGER NOT NULL DEFAULT 22,
	user TEXT,
	tier TEXT NOT NULL CHECK (tier IN ('prod','staging','lab','unclassified')),
	identity TEXT NOT NULL DEFAULT 'none',
	privileged_user TEXT,
	agent_key_reads INTEGER NOT NULL DEFAULT 0,
	cwd TEXT,
	tags TEXT NOT NULL DEFAULT '[]',
	notes TEXT,
	source TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE applets (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	slug TEXT NOT NULL UNIQUE,
	active_version INTEGER,
	enabled INTEGER NOT NULL DEFAULT 0,
	last_version INTEGER NOT NULL DEFAULT 0,
	last_revision INTEGER NOT NULL DEFAULT 0,
	own_model TEXT,
	own_thinking TEXT,
	daily_ai_tokens INTEGER NOT NULL DEFAULT 200000,
	ai_day TEXT,
	ai_day_tokens INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE applet_versions (
	applet_id INTEGER NOT NULL REFERENCES applets(id) ON DELETE CASCADE,
	version INTEGER NOT NULL,
	settings TEXT NOT NULL,
	run_body TEXT NOT NULL,
	for_person_body TEXT,
	hash TEXT NOT NULL,
	revision INTEGER NOT NULL,
	approved_at INTEGER,
	pinned INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (applet_id, version)
);
CREATE UNIQUE INDEX applet_versions_draft ON applet_versions(applet_id) WHERE approved_at IS NULL;
CREATE TABLE applet_runs (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	applet_id INTEGER NOT NULL REFERENCES applets(id) ON DELETE CASCADE,
	version INTEGER NOT NULL,
	trigger_kind TEXT NOT NULL,
	trigger_data TEXT NOT NULL,
	test INTEGER NOT NULL,
	started_at INTEGER NOT NULL,
	finished_at INTEGER,
	ok INTEGER,
	error TEXT,
	value TEXT NOT NULL DEFAULT 'null',
	steps TEXT NOT NULL DEFAULT '[]',
	calls TEXT NOT NULL DEFAULT '[]',
	calls_left_out INTEGER NOT NULL DEFAULT 0,
	log TEXT NOT NULL DEFAULT '[]',
	ai_calls INTEGER NOT NULL DEFAULT 0,
	ai_tokens INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX applet_runs_applet ON applet_runs(applet_id, id);
CREATE TABLE applet_run_parts (
	run_id INTEGER NOT NULL REFERENCES applet_runs(id) ON DELETE CASCADE,
	user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	ms INTEGER NOT NULL,
	ok INTEGER NOT NULL,
	error TEXT,
	value TEXT NOT NULL,
	steps TEXT NOT NULL,
	calls TEXT NOT NULL,
	calls_left_out INTEGER NOT NULL,
	log TEXT NOT NULL,
	ai_calls INTEGER NOT NULL,
	ai_tokens INTEGER NOT NULL,
	PRIMARY KEY (run_id, user_id)
);
CREATE TABLE applet_kv (
	applet_id INTEGER NOT NULL REFERENCES applets(id) ON DELETE CASCADE,
	user_id INTEGER NOT NULL,
	person INTEGER GENERATED ALWAYS AS (nullif(user_id, 0)) STORED REFERENCES users(id) ON DELETE CASCADE,
	key TEXT NOT NULL,
	value TEXT NOT NULL,
	expires_at INTEGER,
	PRIMARY KEY (applet_id, user_id, key)
);
CREATE TABLE applet_personal (
	applet_id INTEGER NOT NULL REFERENCES applets(id) ON DELETE CASCADE,
	user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	fields TEXT NOT NULL,
	PRIMARY KEY (applet_id, user_id)
);
CREATE TABLE applet_followups (
	applet_id INTEGER NOT NULL REFERENCES applets(id) ON DELETE CASCADE,
	user_id INTEGER NOT NULL,
	person INTEGER GENERATED ALWAYS AS (nullif(user_id, 0)) STORED REFERENCES users(id) ON DELETE CASCADE,
	key TEXT NOT NULL,
	due_at INTEGER NOT NULL,
	data TEXT NOT NULL,
	test_version INTEGER NOT NULL,
	PRIMARY KEY (applet_id, user_id, key, test_version)
);
CREATE TABLE applet_inputs (
	applet_id INTEGER NOT NULL REFERENCES applets(id) ON DELETE CASCADE,
	key TEXT NOT NULL,
	value TEXT NOT NULL,
	PRIMARY KEY (applet_id, key)
);
CREATE TABLE applet_entities (
	applet_id INTEGER NOT NULL REFERENCES applets(id) ON DELETE CASCADE,
	domain TEXT NOT NULL,
	key TEXT NOT NULL,
	value TEXT NOT NULL,
	attributes TEXT NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (applet_id, domain, key)
);`,
	},
	{ id: "0002_policy_without_forbidden", run: dropForbiddenClass },
	{ id: "0003_mqtt_install", run: makeInstallId },
	{ id: "0004_drop_ha_assist_token", sql: "DELETE FROM secrets WHERE name = 'ha/assist_token'" },
	// Columns only: dropping or rebuilding `applets` would cascade to everything under it.
	{
		id: "0005_removed_applets",
		sql: `
ALTER TABLE applets ADD COLUMN removed_at INTEGER;
ALTER TABLE applets ADD COLUMN removed_by TEXT;
ALTER TABLE applets ADD COLUMN removed_how TEXT;
ALTER TABLE applets ADD COLUMN removed_slug TEXT;
ALTER TABLE applets ADD COLUMN draft_rejected_at INTEGER;`,
	},
];
