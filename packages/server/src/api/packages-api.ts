/**
 * Settings → Packages actions (owner-only frames on the authenticated WebSocket; shared/src/packages-protocol.ts):
 * install, update and remove go through PackageManager (src/packages/manager.ts), which reloads what the packages offer.
 * The reply and the broadcast are the new `packages` settings view; Settings → Models follows (package providers).
 * Turning a package on or off is a plain `settings_save` of the `packages` section (src/api/settings-sections.ts).
 */
import type { ClientFrame, Json, PackageClientFrame, ServerFrame, SettingsView } from "@jeffi/shared/protocol";
import { PACKAGE_FRAME_TYPES } from "@jeffi/shared/protocol";
import type { AgentRuntime } from "../harness/runtime.ts";
import { getSettingsView, SETTINGS_SPECS } from "./settings-sections.ts";

export class PackagesApiError extends Error {
	override name = "PackagesApiError";
}

export function isPackageFrame(frame: ClientFrame): frame is PackageClientFrame {
	return PACKAGE_FRAME_TYPES.has(frame.type);
}

const text = (v: unknown, what: string): string => {
	if (typeof v !== "string" || v.trim() === "" || v.length > 500) throw new PackagesApiError(`${what} is required`);
	return v.trim();
};

export async function handlePackageFrame(runtime: AgentRuntime, frame: PackageClientFrame, broadcast: (frame: ServerFrame) => void): Promise<Json> {
	let note: string;
	try {
		switch (frame.type) {
			case "package_install": {
				const info = await runtime.packages.install(text(frame.source, "the package source"));
				note = `owner installed package ${info?.id ?? "?"} (${info?.source ?? frame.source})${info?.error === undefined ? "" : `; it reported: ${info.error.slice(0, 200)}`}`;
				break;
			}
			case "package_update": {
				const id = text(frame.id, "the package id");
				await runtime.packages.update(id);
				note = `owner updated package ${id}`;
				break;
			}
			case "package_remove": {
				const id = text(frame.id, "the package id");
				if (!runtime.packages.infos().some((p) => p.id === id)) throw new PackagesApiError(`no package with the id ${id}`);
				await runtime.packages.remove(id);
				note = `owner removed package ${id}`;
				break;
			}
			default:
				throw new PackagesApiError(`unknown frame type ${(frame as { type: string }).type}`);
		}
	} catch (error) {
		throw error instanceof PackagesApiError ? error : new PackagesApiError(runtime.guard.redact((error as Error).message ?? String(error)).slice(0, 2000));
	}
	runtime.guard.audit({ kind: "approval", at: Date.now(), callId: "", conversationId: "", decision: "allow_once", note: `${SETTINGS_SPECS.packages.auditLabel}: ${note}` });
	const view: SettingsView = await getSettingsView({ runtime }, "packages");
	broadcast({ type: "settings_view", view });
	broadcast({ type: "models", models: await runtime.modelSetup.view() });
	return view as unknown as Json;
}
