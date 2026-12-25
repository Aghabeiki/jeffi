import { wordText } from "../parse/ast.ts";
import type { CommandClass } from "@jeffi/shared/protocol";
import { literalArg, optionTable, parseOptions } from "../parse/argv.ts";
import { classifyPath, type Finding } from "../paths.ts";
import type { Handler } from "./spec.ts";
import { F, HINT, has, hasExact, isListed, optValue, said } from "./spec.ts";
import { READ_VERBS } from "./tables.ts";

/** Units whose loss cuts the agent off from the host. */
const ACCESS_UNITS = /^(?:sshd?|openssh-server|ssh\.socket|networking|NetworkManager|systemd-networkd|systemd-resolved|network|wpa_supplicant|firewalld|nftables|iptables|ufw|dbus|systemd-logind|tailscaled|wg-quick@.*|zerotier-one)(?:\.service|\.socket)?$/;
/** The audit trail and the agent itself. */
const GUARD_UNITS = /^(?:auditd|systemd-journald|rsyslog|syslog-ng|jeffi)(?:\.service|\.socket)?$/;

const SYSTEMCTL_OPTIONS = optionTable({
	short: "aifhlqrv",
	long: "all ask-password dry-run failed force full global help no-ask-password no-block no-legend no-pager no-reload no-sync no-wall now quiet runtime show-types system user version wait plain recursive reverse after before firmware-setup value lines",
	valued: ["H host", "M machine", "p property", "P", "s signal", "t type", "state", "root", "kill-whom", "kill-value", "output", "o", "n", "job-mode", "message", "boot-loader-menu", "boot-loader-entry", "check-inhibitors", "when", "timestamp", "preset-mode", "what", "image", "drop-in"],
});
const SYSTEMCTL_WRITE = "start restart reload try-restart reload-or-restart try-reload-or-restart force-reload condrestart enable reenable daemon-reload daemon-reexec reset-failed set-property preset preset-all revert link unmask set-environment unset-environment import-environment edit add-wants add-requires bind mount-image clean freeze thaw stop disable mask kill";
const SYSTEMCTL_DESTRUCTIVE = "reboot poweroff halt kexec isolate rescue emergency default suspend hibernate hybrid-sleep suspend-then-hibernate soft-reboot exit switch-root set-default";
const STOPPING = new Set(["stop", "disable", "mask", "kill", "freeze", "isolate"]);

function unitEffect(verb: string, units: readonly (string | null)[], label: string): Finding | null {
	if (!STOPPING.has(verb) && verb !== "restart" && verb !== "reload-or-restart" && verb !== "try-restart") return null;
	for (const u of units) {
		if (u === null) continue;
		if (GUARD_UNITS.test(u) && STOPPING.has(verb)) return F("destructive", "service.guard-unit", `\`${label}\` would stop ${u}, which keeps the audit trail or runs the agent.`, "Never stop logging, auditing or the agent itself.");
		if (ACCESS_UNITS.test(u) && STOPPING.has(verb)) return F("destructive", "service.access-unit", `\`${label}\` would stop ${u}, which can cut off remote access to the host.`, "Restart or reload it instead, after validating its config (e.g. sshd -t).");
	}
	return null;
}

export const systemctl: Handler = (c) => {
	const parsed = parseOptions(c.words, SYSTEMCTL_OPTIONS, { dynamicOperands: true, prefixes: true, singleValues: true });
	if (parsed.kind === "uncertain") return F("unknown", "bash.unknown-option", `Cannot read the systemctl options at \`${wordText(parsed.word)}\`.`, "Use standard systemctl options.");
	if (parsed.values.has("host") || parsed.values.has("machine")) return F("unknown", "cmd.systemctl.remote", "`systemctl -H/-M` acts on another machine or container.", "Run the command on that host directly.");
	const [verbWord, ...unitWords] = parsed.operands;
	if (!verbWord) return F("read", "cmd.systemctl.list-units", "`systemctl` without a verb lists units.");
	const verb = literalArg(verbWord);
	if (verb === null) return F("dynamic", "bash.dynamic-subcommand", "The systemctl verb is expanded at run time.", "Write the verb literally.");
	const units = unitWords.map((w) => literalArg(w));
	const label = `systemctl ${verb}${units.length ? ` ${units.map((u) => u ?? "…").join(" ")}` : ""}`;
	// `--dry-run` is only honoured by these verbs (systemctl(1)).
	if (parsed.flags.has("dry-run") && has("halt poweroff reboot kexec suspend hibernate hybrid-sleep suspend-then-hibernate default rescue emergency exit", verb)) return F("read", "cmd.systemctl.dry-run", `\`${label}\` runs as a dry run.`);
	const operands = [verb, ...units];
	// `log-level debug` and its kin set what they otherwise print.
	let cls: CommandClass = isListed(READ_VERBS.systemctl, operands) ? "read" : has(SYSTEMCTL_DESTRUCTIVE, verb) ? "destructive" : has(SYSTEMCTL_WRITE, verb) || /^(?:log-level|log-target|service-watchdogs)$/.test(verb) ? "write" : "unknown";
	const out: Finding[] = [said(label, cls, `cmd.systemctl.${verb}`)];
	const effect = unitEffect(verb, units, label);
	if (effect) out.push(effect);
	return out;
};

export const service: Handler = (c) => {
	const [unit, verb] = c.lits;
	if (unit === "--status-all") return F("read", "cmd.service.status-all", "`service --status-all` lists services.");
	if (!unit || !verb) return F("unknown", "cmd.service", "`service` needs a service and an action.", "Use `systemctl status <unit>`.");
	if (unit === null || verb === null) return F("dynamic", "bash.dynamic-subcommand", "The service or action is expanded at run time.", "Write them literally.");
	const label = `service ${unit} ${verb}`;
	const cls: CommandClass = isListed(READ_VERBS.service, c.lits) ? "read" : /^(?:status|configtest|check|show)$/.test(verb) ? "unknown" : /^(?:start|stop|restart|reload|force-reload|try-restart|condrestart|graceful|upgrade)$/.test(verb) ? "write" : "unknown";
	const out: Finding[] = [said(label, cls, `cmd.service.${verb}`)];
	const effect = unitEffect(verb === "force-reload" ? "reload" : verb, [unit], label);
	if (effect) out.push(effect);
	return out;
};

export const journalctl: Handler = (c) => {
	if (hasExact(c.lits, "--vacuum-size", "--vacuum-time", "--vacuum-files")) return F("destructive", "cmd.journalctl.vacuum", "`journalctl --vacuum-*` deletes archived logs.", "Check disk use with `journalctl --disk-usage` first and ask the owner.");
	if (hasExact(c.lits, "--rotate", "--flush", "--sync", "--relinquish-var", "--smart-relinquish-var", "--setup-keys", "--update-catalog")) return F("write", "cmd.journalctl.maintenance", "This journalctl option changes the journal's files.", HINT.write);
	if (hasExact(c.lits, "-D", "--directory", "--file", "-i", "--root", "--image")) {
		const p = optValue(c.lits, "-D", "--directory", "--file", "-i", "--root");
		if (p) {
			const f = classifyPath(p, "read", c.rules);
			if (f) return f;
		}
	}
	if (c.lits.some((v) => v?.includes("ENVIRON"))) return F("unknown", "cmd.journalctl.environment", "This prints the environments of crashed processes.", "Leave the environment field out.");
	return F("read", "cmd.journalctl", "`journalctl` only reads logs.");
};

