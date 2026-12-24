import { describe, expect, it } from "vitest";
import { mountedNoexec } from "../src/vault/bw.ts";

const INFO = [
	"22 1 0:21 / / rw,relatime - overlay overlay rw",
	"30 22 0:25 / /dev rw,nosuid - tmpfs tmpfs rw",
	"31 30 0:26 / /dev/shm rw,nosuid,nodev,noexec,relatime - tmpfs shm rw,size=65536k",
	"40 22 0:30 / /data rw,relatime - btrfs /dev/x rw",
].join("\n");

describe("mountedNoexec", () => {
	it("finds noexec on the longest matching mount", () => {
		expect(mountedNoexec("/dev/shm", INFO)).toBe(true);
		expect(mountedNoexec("/dev/shm/jeffi-1000", INFO)).toBe(true);
		expect(mountedNoexec("/dev", INFO)).toBe(false);
		expect(mountedNoexec("/tmp", INFO)).toBe(false);
		expect(mountedNoexec("/data/x", INFO)).toBe(false);
		expect(mountedNoexec("/dev/shmother", INFO)).toBe(false);
	});
	it("is false when mountinfo is empty", () => {
		expect(mountedNoexec("/dev/shm", "")).toBe(false);
	});
});
