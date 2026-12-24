/**
 * Host-key trust of the host manager. The trust store (src/hosts/trust.ts) is the only truth: what the owner confirmed,
 * per address:port. `<data>/ssh/known_hosts`, the file ssh and pi-env read, is derived from it: generated whole, every
 * line under its canonical alias (targetKeyAlias), written to a temp file and renamed so a running ssh never reads a
 * partial one. This class is the only writer of that file: it regenerates it at boot and after every trust change
 * (accept, replace, forget, a host removed, a first-contact target trusted). A line added to the file by hand is gone at
 * the next regeneration. The manager owns slots and connections; this owns keys.
 */
import { randomBytes } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { HostKeyChangedError } from "@earendil-works/pi-env";
import type { HostConfig } from "../config/index.ts";
import { fingerprintOf } from "./fingerprints.ts";
import { addressKey, type Target } from "./target.ts";
import type { TargetLogin, TrustedKey, TrustStore } from "./trust.ts";

/** Fingerprints of the key lines that have one. */
function fingerprintsOf(lines: readonly string[]): string[] {
	return lines.map(fingerprintOf).filter((f): f is string => f !== undefined);
}

const KEY_TYPE = /^(ssh-[a-z0-9-]+|ecdsa-sha2-[a-z0-9-]+|sk-[a-z0-9@.-]+)$/;
const KEY_DATA = /^[A-Za-z0-9+/]+={0,2}$/;

function parts(line: string): { type: string; key: string } | undefined {
	const [, type, key] = line.trim().split(/\s+/);
	return type !== undefined && key !== undefined && KEY_TYPE.test(type) && KEY_DATA.test(key) ? { type, key } : undefined;
}

/** The whole known_hosts text of the trusted keys: `<alias> <type> <key>` per line, nothing else. */
function render(keys: readonly TrustedKey[]): string {
	const lines = keys.flatMap((key) => key.keyLines.filter((line) => parts(line) !== undefined).map((line) => line.trim()));
	return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

export class KeyTrust {
	readonly knownHostsFile: string;
	readonly trust: TrustStore;
	constructor(knownHostsFile: string, trust: TrustStore) {
		this.knownHostsFile = knownHostsFile;
		this.trust = trust;
	}

	/** Boot (before the server listens): write the file from the store. */
	regenerateNow(): void {
		this.#write();
	}

	/** The one write path: render the whole store, write a temp file, rename over the real one. A failure leaves no temp file and throws. */
	#write(): void {
		const temporary = `${this.knownHostsFile}.${randomBytes(6).toString("hex")}.tmp`;
		try {
			writeFileSync(temporary, render(this.trust.keys()), { mode: 0o600, flag: "wx" });
			renameSync(temporary, this.knownHostsFile);
		} catch (error) {
			rmSync(temporary, { force: true });
			throw error;
		}
	}

	/** A trust change: the checks, the store change and the file write are one synchronous transaction; a throw anywhere rolls the store back. */
	#change<T>(fn: () => T): T {
		return this.trust.atomically(() => {
			const result = fn();
			this.#write();
			return result;
		});
	}

	/** Whether a key is trusted for the address:port. */
	has(address: string, port: number): boolean {
		return this.trust.key(address, port) !== undefined;
	}

	/** Fingerprints already trusted, with where (a first-contact card says "same server key as ..."). */
	trustedKeys(ownerHostAt: (address: string, port: number) => HostConfig | undefined): { label: string; fingerprints: string[] }[] {
		return this.trust.keys().map((key) => {
			const own = ownerHostAt(key.address, key.port);
			return { label: own === undefined ? addressKey(key.address, key.port) : `${own.name} (${addressKey(key.address, key.port)})`, fingerprints: key.fingerprints };
		});
	}

	/** The trust cache for Settings → Hosts: the endpoints no owner's host owns (a named host is not listed twice). */
	cache(ownerHostAt: (address: string, port: number) => HostConfig | undefined): { keys: TrustedKey[]; logins: TargetLogin[] } {
		return { keys: this.trust.keys().filter((k) => ownerHostAt(k.address, k.port) === undefined), logins: this.trust.logins() };
	}

	/** Trust exactly `lines` for the target's address:port: the keys the owner saw on its first-contact card. */
	async trustTarget(target: Target, lines: readonly string[]): Promise<void> {
		if (lines.length === 0) throw new Error("no host key to trust");
		this.#checked(lines);
		this.#change(() => {
			const stored = this.trust.key(target.address, target.port);
			if (stored !== undefined) {
				// Trusted meanwhile (another card for the same address was approved first): fine only if it is the key this
				// card showed. A different key is never accepted, and never replaces the stored one.
				const shown = lines.map(fingerprintOf);
				if (shown.every((f) => f !== undefined && stored.fingerprints.includes(f))) return;
				throw new Error(`a different host key is already trusted for ${addressKey(target.address, target.port)} (${stored.fingerprints.join(", ")}); the key on this card was not accepted`);
			}
			this.trust.putKey(target.address, target.port, lines.map((l) => l.trim()), fingerprintsOf(lines));
		});
	}

	/** Trust the key lines the owner approved for an owner's host, replacing whatever was trusted for its address:port. */
	async record(address: string, port: number, lines: readonly string[]): Promise<void> {
		if (lines.length === 0) return;
		this.#checked(lines);
		this.#change(() => this.trust.putKey(address, port, lines, fingerprintsOf(lines), { replace: true }));
	}

	/**
	 * Trust a scanned key. A key that differs from the trusted one of the same type is refused with `HostKeyChangedError`;
	 * only an owner who confirmed the change by fingerprint replaces the trusted keys. Other key types are added.
	 */
	async acceptScanned(address: string, port: number, lines: readonly string[], confirmedChange: boolean): Promise<void> {
		if (lines.length === 0) throw new Error("no host key to trust");
		this.#checked(lines);
		this.#change(() => {
			const stored = this.trust.key(address, port)?.keyLines ?? [];
			const known = new Map(stored.map((line) => [parts(line)?.type, parts(line)?.key]));
			const changed = lines.find((line) => {
				const type = parts(line)!.type;
				return known.has(type) && known.get(type) !== parts(line)!.key;
			});
			if (changed !== undefined && !confirmedChange) throw new HostKeyChangedError(`The ${parts(changed)!.type} host key of ${address} changed; forget the old key first`);
			const next = changed !== undefined ? lines.map((l) => l.trim()) : [...stored, ...lines.map((l) => l.trim()).filter((line) => !known.has(parts(line)!.type))];
			this.trust.putKey(address, port, next, fingerprintsOf(next), { replace: true });
		});
	}

	/** Forget an address:port: its keys and every login remembered on it. True when something was there. */
	async forget(address: string, port: number): Promise<boolean> {
		return this.#change(() => this.trust.forget(address, port));
	}

	/** Forget an endpoint's keys only (its remembered logins stay). */
	async forgetKey(address: string, port: number): Promise<void> {
		this.#change(() => this.trust.forgetKey(address, port));
	}

	/** A line that is not `alias type key` of a real key type never reaches the store, so never the file. */
	#checked(lines: readonly string[]): void {
		const bad = lines.find((line) => parts(line) === undefined);
		if (bad !== undefined) throw new Error(`Not a host key line: ${JSON.stringify(bad.slice(0, 80))}`);
	}
}
