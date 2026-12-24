/**
 * Ends every process of a terminal's login session (Linux: /proc). The shell is the session leader, so its pid is the
 * session id, and a background job the shell put in a process group of its own (`nohup cmd &` with job control on)
 * is still a member: a signal to the shell's group would miss it. The daemon does this, not the perl relay, because
 * the relay ends first, whether the terminal was closed or the shell exited. Every member gets HUP;
 * those that ignore it get KILL after a short grace.
 */
import { readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

const HUP_GRACE_MS = 1000;
const POLL_MS = 100;

/** The session id in a `/proc/<pid>/stat` line: the fields after the parenthesised command name (which may hold spaces or parentheses) are state, ppid, pgrp, session. */
export function sessionOfStat(stat: string): number | undefined {
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	const sid = Number(fields[3]);
	return Number.isInteger(sid) ? sid : undefined;
}

/**
 * Read synchronously: one awaited read per process is several thread-pool round trips each, so on a busy daemon a scan
 * of a thousand processes took seconds and a job that ignored HUP outlived its terminal by that much. /proc is in
 * memory: the blocking scan takes 10 to 100 ms with a thousand processes.
 */
function members(sid: number): number[] {
	const found: number[] = [];
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		try {
			if (sessionOfStat(readFileSync(`/proc/${entry}/stat`, "utf8")) === sid) found.push(Number(entry));
		} catch {
			// A process may exit between the listing and the read: it is not a member any more.
		}
	}
	return found;
}

function signal(pids: readonly number[], name: "SIGHUP" | "SIGKILL"): void {
	for (const pid of pids) {
		try {
			process.kill(pid, name);
		} catch {
			// already gone
		}
	}
}

function alive(pid: number): boolean {
	try {
		return process.kill(pid, 0);
	} catch {
		return false;
	}
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** HUP every member of session `sid`, give them a moment, then KILL those left (looked up again, so a reused pid is never hit). Bounded by `HUP_GRACE_MS`. */
export async function endSession(sid: number): Promise<void> {
	// Never the init session, and never the daemon's own: a wrong id must not take the daemon down.
	if (!Number.isInteger(sid) || sid <= 1) return;
	const own = sessionOfStat(await readFile("/proc/self/stat", "utf8").catch(() => ""));
	if (own === sid) return;
	let left = members(sid);
	signal(left, "SIGHUP");
	// The grace is wall-clock time, not a count of polls: scanning /proc takes longer on a busy host.
	const deadline = Date.now() + HUP_GRACE_MS;
	while (Date.now() < deadline) {
		// Only when those are gone is /proc scanned again: a job may have started another process meanwhile.
		if (!left.some(alive) && (left = members(sid)).length === 0) return;
		await pause(POLL_MS);
	}
	signal(members(sid), "SIGKILL");
}
