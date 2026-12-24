/**
 * Environment variables an installed MCP server probably wants (`process.env.X`, `os.environ["X"]`, `os.getenv("X")` in its
 * own code), offered as one-tap suggestions next to the env secrets of Settings → MCP servers. Only the package's own files
 * are read (text files up to 2 MiB; nested `node_modules` and `site-packages` belong to other packages and are skipped).
 * Names only: no value is ever read from the daemon's environment.
 */
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";

export const MAX_SUGGESTED_ENV = 25;
export const MAX_SCAN_BYTES = 16 * 1024 * 1024;
export const MAX_SCAN_ENTRIES = 10_000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 3000;
const SOURCE_FILE = /\.(?:[cm]?[jt]s|py)$/;
const SKIP_DIR = new Set(["node_modules", "site-packages", "__pycache__", ".git", "test", "tests", "__tests__"]);
/** Variables of the runtime or the system, never a server's own setting. */
const COMMON = new Set(["PATH", "HOME", "USER", "SHELL", "PWD", "LANG", "LC_ALL", "TZ", "TMPDIR", "TEMP", "TMP", "NODE_ENV", "DEBUG", "CI", "TERM", "COLORTERM", "NO_COLOR", "FORCE_COLOR", "PYTHONPATH", "PYTHONUNBUFFERED", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "VIRTUAL_ENV", "OLDPWD", "HOSTNAME", "LOGNAME", "EDITOR", "PI_CODING_AGENT_DIR", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "PLATFORM"]);
const NAME = "[A-Z][A-Z0-9_]{1,63}";
const PATTERNS = [
	new RegExp(`process\\.env\\.(${NAME})\\b`, "g"),
	new RegExp(`process\\.env\\[\\s*["'\`](${NAME})["'\`]\\s*\\]`, "g"),
	new RegExp(`os\\.environ\\[\\s*["'](${NAME})["']\\s*\\]`, "g"),
	new RegExp(`os\\.environ\\.get\\(\\s*["'](${NAME})["']`, "g"),
	new RegExp(`os\\.getenv\\(\\s*["'](${NAME})["']`, "g"),
];
const SECRET_LIKE = /(?:_KEY|_TOKEN|_SECRET|_PASSWORD)$|^(?:API_?KEY|TOKEN|SECRET|PASSWORD)$/;

export interface EnvScanBudget {
	maxBytes?: number;
	maxEntries?: number;
	maxFiles?: number;
}

type ScanState = { bytes: number; entries: number; files: number };

async function readSmallText(path: string, budget: ScanState): Promise<string | undefined> {
	let handle;
	try {
		handle = await open(path, "r");
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined;
		if (stat.size > budget.bytes) {
			budget.bytes = 0;
			return undefined;
		}
		budget.bytes -= stat.size;
		const buffer = Buffer.alloc(stat.size);
		const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
		return buffer.toString("utf8", 0, bytesRead);
	} catch {
		return undefined; // unreadable or vanished: nothing to learn from it
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

async function* sourceFiles(root: string, budget: ScanState): AsyncGenerator<string> {
	if (budget.entries <= 0 || budget.files <= 0 || budget.bytes <= 0) return;
	let entries;
	try {
		entries = await readdir(root, { withFileTypes: true });
	} catch {
		return; // not there: nothing to scan
	}
	for (const entry of entries) {
		if (budget.entries <= 0 || budget.files <= 0 || budget.bytes <= 0) return;
		budget.entries--;
		const path = join(root, entry.name);
		if (entry.isDirectory()) {
			if (!SKIP_DIR.has(entry.name)) yield* sourceFiles(path, budget);
		} else if (entry.isFile() && SOURCE_FILE.test(entry.name)) {
			budget.files--;
			yield path;
		}
	}
}

/** Variable names the code under `roots` reads, secret-looking ones first, then by how often they appear; at most 25. */
export async function scanSuggestedEnvVars(roots: readonly string[], options: EnvScanBudget = {}): Promise<string[]> {
	const counts = new Map<string, number>();
	const budget: ScanState = {
		bytes: options.maxBytes ?? MAX_SCAN_BYTES,
		entries: options.maxEntries ?? MAX_SCAN_ENTRIES,
		files: options.maxFiles ?? MAX_FILES,
	};
	for (const root of roots) {
		for await (const file of sourceFiles(root, budget)) {
			const text = await readSmallText(file, budget);
			if (text === undefined) continue;
			for (const pattern of PATTERNS) {
				for (const match of text.matchAll(pattern)) {
					const name = match[1]!;
					if (!COMMON.has(name)) counts.set(name, (counts.get(name) ?? 0) + 1);
				}
			}
		}
	}
	const rank = (name: string) => (SECRET_LIKE.test(name) ? 0 : 1);
	return [...counts.keys()].sort((a, b) => rank(a) - rank(b) || counts.get(b)! - counts.get(a)! || a.localeCompare(b)).slice(0, MAX_SUGGESTED_ENV);
}
