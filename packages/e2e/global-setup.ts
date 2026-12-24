/**
 * Take the rig lock, bring the rig up (idempotent), build the web UI the server serves and the server + gatekeeper images.
 * E2E_SKIP_RIG=1 / E2E_SKIP_BUILD=1 / E2E_SKIP_IMAGES=1 skip those steps; the lock is always taken, because two runs
 * against the same rig containers interfere (shared files in /tmp and /srv/admin, sshd connection limits, host-key
 * scans).
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { BROWSER_IMAGE, E2E_JEFFI_IMAGE, E2E_GATEKEEPER_IMAGE, REPO } from "./lib/daemon.ts";
import { acquireRigLock } from "./lib/lock.ts";

export default function globalSetup(): void {
	acquireRigLock();
	if (process.env.E2E_SKIP_RIG !== "1") execFileSync(join(REPO, "rig", "up.sh"), { cwd: REPO, stdio: ["ignore", "ignore", "inherit"] });
	if (process.env.E2E_SKIP_BUILD !== "1") execFileSync("npm", ["run", "build", "-w", "@jeffi/web"], { cwd: REPO, stdio: ["ignore", "ignore", "inherit"] });
	// The production-shape browser spec runs the server's image (from these sources) and the gatekeeper's: rebuilt every run
	// (layer caches keep it quick when nothing changed). E2E_SKIP_IMAGES=1 skips it. Own tags (compose.e2e.yml), so a
	// test run never replaces the images a local deployment of docker-compose.yml runs on.
	if (process.env.E2E_SKIP_IMAGES !== "1") {
		execFileSync("docker", ["build", "-q", "-t", E2E_JEFFI_IMAGE, "."], { cwd: REPO, stdio: ["ignore", "ignore", "inherit"] });
		execFileSync(join(REPO, "gatekeeper", "build.sh"), ["image", E2E_GATEKEEPER_IMAGE], { cwd: REPO, stdio: ["ignore", "ignore", "inherit"] });
	}
	// The browser tests' Chromium image (docker/browser): built once, when missing.
	try {
		execFileSync("docker", ["image", "inspect", BROWSER_IMAGE], { stdio: "ignore" });
	} catch {
		execFileSync(join(REPO, "docker", "browser", "build.sh"), [BROWSER_IMAGE], { cwd: join(REPO, "docker", "browser"), stdio: ["ignore", "ignore", "inherit"] });
	}
}
