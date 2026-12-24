/**
 * Settings → Observability, diagnostic logs: the log server events are also sent to. Off until an address is saved. The address and
 * sign-in checks are those of Settings → Observability; the token and password are write-only secrets.
 */
import type { DiagnosticsValues } from "@jeffi/shared/protocol";
import { cleanSourceUrl, httpSourceConfig, parseHttp } from "../observability/settings.ts";
import { defineSection, SettingsError } from "../store/settings.ts";

export const DIAGNOSTICS_SECRETS = { token: "diagnostics/token", password: "diagnostics/password" } as const;

const LABEL = "Log server";

export const DIAGNOSTICS_SECTION = defineSection<DiagnosticsValues>({
	id: "diagnostics",
	defaults: () => ({}),
	parse(raw) {
		if (raw === undefined || raw === null) return {};
		if (typeof raw !== "object" || Array.isArray(raw)) throw new SettingsError("diagnostics: expected an object");
		const submitted = (raw as { server?: { url?: unknown } }).server;
		const server = parseHttp(submitted, LABEL);
		if (!server) return {};
		const { user, password } = cleanSourceUrl(submitted?.url, LABEL);
		if (user !== undefined || password !== undefined) throw new SettingsError(`${LABEL}: put the sign-in in its own fields, not in the address`);
		return { server };
	},
});

/** The secret names the chosen sign-in uses. */
export function usedSecrets(values: DiagnosticsValues): string[] {
	const auth = values.server?.auth;
	return auth === "bearer" ? [DIAGNOSTICS_SECRETS.token] : auth === "basic" ? [DIAGNOSTICS_SECRETS.password] : [];
}

/** Where these values send to; undefined: no server is set. */
export function logServer({ server }: DiagnosticsValues, secret: (name: string) => string | undefined): ReturnType<typeof httpSourceConfig> | undefined {
	return server && httpSourceConfig(server, (field) => secret(DIAGNOSTICS_SECRETS[field]));
}
