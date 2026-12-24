import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { holdsRigLock, releaseRigLock } from "./lib/lock.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Remove the rig containers the run started (they are test-only; the next run brings them up again), then unlock. A run
 * that could not take the lock (another run is using the rig) leaves the rig alone: tearing it down would break that run.
 */
export default function globalTeardown(): void {
	if (!holdsRigLock()) return;
	try {
		if (process.env.E2E_SKIP_RIG !== "1" && process.env.E2E_KEEP_RIG !== "1") execFileSync(join(REPO, "rig", "down.sh"), { cwd: REPO, stdio: "ignore" });
	} finally {
		releaseRigLock();
	}
}
