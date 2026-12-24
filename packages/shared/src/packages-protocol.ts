/** Pi packages (Settings → Packages): npm or git sources whose skills, providers and tools the server loads. */
export type StoredPackage = {
	id: string;
	source: string;
	enabled: boolean;
	installedAt: number;
};

export type PackagesValues = {
	packages: StoredPackage[];
};

export type PackageProviderInfo = {
	id: string;
	name: string;
	ready: boolean;
};

export type InstalledPackageInfo = {
	id: string;
	name: string;
	version?: string;
	description?: string;
	source: string;
	kind: "npm" | "git";
	enabled: boolean;
	installedAt: number;
	skills: string[];
	providers: PackageProviderInfo[];
	tools: string[];
	commands: string[];
	/** The package ships an MCP server (its `bin`): the executable name, offered as "Install as MCP server". Never set for a package that registers providers. */
	mcpBin?: string;
	error?: string;
};

export type PackagesMeta = {
	packages: InstalledPackageInfo[];
	claudeConfigDir: string;
};

export type PackageClientFrame =
	| { type: "package_install"; reqId?: string; source: string }
	| { type: "package_update"; reqId?: string; id: string }
	| { type: "package_remove"; reqId?: string; id: string };

export const PACKAGE_FRAME_TYPES: ReadonlySet<string> = new Set(["package_install", "package_update", "package_remove"]);

/** The admin runtime terminal's WebSocket (`/ws/terminal`, packages/server/src/terminal/ws.ts). */
export const TERMINAL_WS_PATH = "/ws/terminal";
/** Close codes of `/ws/terminal`, besides CLOSE_UNAUTHORIZED (4401, closed by the shared upgrade checks). */
export const TERMINAL_CLOSE = {
	DISABLED: 4403,
	TOO_MANY: 4429,
	FAILED: 4500,
} as const;
