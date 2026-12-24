import type { CommandClass } from "@jeffi/shared/protocol";

/** The observability tools only query the owner's own sources (fixed origins from Settings → Observability): `read`, also unattended. */
export const OBSERVABILITY_TOOL_CLASSES: Readonly<Record<string, CommandClass>> = {
	metrics_query: "read",
	metrics_labels: "read",
	logs_query: "read",
	monitor_status: "read",
};
