/** Mock Settings → Packages for `dev:mock`: install / update / remove / enable in memory, writing the `packages` settings view. */
import type { ClientFrame, InstalledPackageInfo, Json, PackageClientFrame, PackagesMeta, PackagesValues, SettingsSectionId, SettingsView } from "@jeffi/shared/protocol";
import { PACKAGE_FRAME_TYPES } from "@jeffi/shared/protocol";
import { validatePackageSource } from "../components/settings/packages-lib.ts";

const CLAUDE_CONFIG_DIR = "/data/claude";

/** What the mock pretends a source contains: pi-claude-code brings a CLI-backed provider (not logged in), anything else a skill and a tool. */
function contents(source: string): Pick<InstalledPackageInfo, "name" | "version" | "description" | "skills" | "providers" | "tools" | "commands" | "mcpBin" | "error"> {
	// A package that ships an MCP server (its `bin`) and no Pi extension: it cannot load, and is offered as an MCP server.
	if (/pi-web-access|mcp-server|-mcp\b/.test(source)) {
		const name = (source.replace(/^npm:/, "").replace(/@[^/@]*$/, "").split("/").pop() ?? "package") || "package";
		return { name, version: "0.48.0", description: "Web search and page reading over MCP", skills: [], providers: [], tools: [], commands: [], mcpBin: `${name}-mcp`, error: "extension dist is not a .ts, .js or .mjs file" };
	}
	if (/pi-claude-code/.test(source)) return { name: "pi-claude-code", version: "0.3.0", description: "Claude Code as a model provider (uses the claude CLI)", skills: [], providers: [{ id: "claude-code", name: "Claude Code", ready: false }], tools: [], commands: [] };
	const name = (source.replace(/^(npm:|git:|https:\/\/)/, "").replace(/[#@][^/]*$/, "").split("/").pop() ?? "package").replace(/\.git$/, "") || "package";
	return { name, version: "1.0.0", skills: [`${name}-howto`], providers: [], tools: [`${name.replace(/[^a-z0-9]/gi, "_")}_lookup`], commands: [] };
}

export class MockPackages {
	readonly #settings: Map<SettingsSectionId, SettingsView>;
	#info = new Map<string, InstalledPackageInfo>();
	#n = 0;

	constructor(settings: Map<SettingsSectionId, SettingsView>) {
		this.#settings = settings;
		settings.set("packages", { section: "packages", revision: 0, values: { packages: [] } as unknown as Json, meta: this.#meta([]) as unknown as Json });
	}

	static handles(frame: ClientFrame): boolean {
		return PACKAGE_FRAME_TYPES.has(frame.type);
	}

	#values(): PackagesValues {
		return (this.#settings.get("packages")?.values ?? { packages: [] }) as unknown as PackagesValues;
	}

	#meta(values: PackagesValues["packages"]): PackagesMeta {
		return { packages: values.flatMap((p) => { const i = this.#info.get(p.id); return i ? [{ ...i, enabled: p.enabled }] : []; }), claudeConfigDir: CLAUDE_CONFIG_DIR };
	}

	#write(packages: PackagesValues["packages"]): SettingsView {
		const revision = (this.#settings.get("packages")?.revision ?? 0) + 1;
		const view: SettingsView = { section: "packages", revision, values: { packages } as unknown as Json, meta: this.#meta(packages) as unknown as Json };
		this.#settings.set("packages", view);
		return view;
	}

	/** A `settings_save` of the section (only the enable switches change). Returns the error, or undefined when saved. */
	save(values: Json | undefined): string | undefined {
		const next = (values as unknown as PackagesValues | undefined)?.packages;
		if (!Array.isArray(next)) return "packages: a list is required";
		const known = this.#values().packages;
		if (next.length !== known.length || next.some((p) => !known.some((k) => k.id === p.id))) return "packages: install and remove packages with their own buttons";
		this.#write(known.map((k) => ({ ...k, enabled: next.find((p) => p.id === k.id)!.enabled === true })));
		return undefined;
	}

	receive(frame: ClientFrame, ack: (data?: Json) => void, nack: (error: string) => void, broadcast: (view: SettingsView) => void): void {
		const f = frame as PackageClientFrame;
		const list = this.#values().packages;
		const done = (packages: PackagesValues["packages"]) => {
			const view = this.#write(packages);
			broadcast(view);
			ack(view as unknown as Json);
		};
		if (f.type === "package_install") {
			const problem = validatePackageSource(f.source);
			if (problem) return void nack(problem);
			const source = f.source.trim();
			if (list.some((p) => p.source === source)) return void nack(`${source} is already installed`);
			const id = `pkg-${++this.#n}`;
			const installedAt = Date.now();
			this.#info.set(id, { id, source, kind: source.startsWith("npm:") ? "npm" : "git", enabled: true, installedAt, ...contents(source) });
			return done([...list, { id, source, enabled: true, installedAt }]);
		}
		const info = this.#info.get(f.id);
		if (!info || !list.some((p) => p.id === f.id)) return void nack(`no package ${f.id}`);
		if (f.type === "package_remove") {
			this.#info.delete(f.id);
			return done(list.filter((p) => p.id !== f.id));
		}
		this.#info.set(f.id, { ...info, ...contents(info.source) });
		done(list);
	}
}
