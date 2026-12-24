/**
 * One e2e run at a time per rig: a lock file holding the run's pid. A lock left by a dead process (a killed run) is
 * taken over; a live one stops the new run with a clear message instead of letting both runs fail in confusing ways.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RIG_STATE } from "./daemon.ts";

const LOCK = join(RIG_STATE, "e2e.lock");

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function acquireRigLock(): void {
	mkdirSync(RIG_STATE, { recursive: true, mode: 0o700 });
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			writeFileSync(LOCK, `${process.pid}\n`, { flag: "wx" });
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const holder = Number(readFileSync(LOCK, "utf8").trim());
		if (Number.isSafeInteger(holder) && holder > 0 && holder !== process.pid && alive(holder)) {
			throw new Error(`Another e2e run (pid ${holder}) is using the rig. The rig containers cannot be shared by concurrent runs; wait for it to finish (or remove ${LOCK} if that process is not an e2e run).`);
		}
		rmSync(LOCK, { force: true }); // stale: its run died
	}
	throw new Error(`could not take the rig lock ${LOCK}`);
}

/** Whether this process holds the rig lock (a run that could not take it must not touch the rig). */
export function holdsRigLock(): boolean {
	try {
		return Number(readFileSync(LOCK, "utf8").trim()) === process.pid;
	} catch {
		return false;
	}
}

export function releaseRigLock(): void {
	try {
		if (Number(readFileSync(LOCK, "utf8").trim()) === process.pid) rmSync(LOCK, { force: true });
	} catch {
		/* already gone */
	}
}
