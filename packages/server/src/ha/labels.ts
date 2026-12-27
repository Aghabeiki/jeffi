import type { CommandClass } from "@jeffi/shared/protocol";

/**
 * The Home Assistant tools (src/ha/tools.ts). Locked rows of the policy's tools table. `ha_control` and `ha_config` are
 * `write` here; the guard raises a call to `destructive` when it touches a lock, an alarm, a garage/door/gate cover, or
 * deletes configuration (guard.ts classifyToolCall), and lowers `ha_config` reads (`get`, `config_check`, `dashboard_list`) to `read`.
 */
export const HA_TOOL_CLASSES: Readonly<Record<string, CommandClass>> = {
	ha_entities: "read",
	ha_history: "read",
	ha_trace: "read",
	ha_camera_snapshot: "read",
	ha_control: "write",
	ha_config: "write",
};
