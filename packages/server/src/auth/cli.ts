/**
 * `node packages/server/src/main.ts reset-admin [--clear]`: recovery when the admin password is lost. Works next to a
 * running server (same database, WAL), e.g. `docker exec -it <jeffi> node packages/server/src/main.ts reset-admin`.
 *
 *   reset-admin           asks for a new password twice on the terminal (never from argv, never echoed) for the first
 *                         admin and ends that admin's sessions; the other accounts are untouched
 *   reset-admin --clear   deletes the local-only accounts and every local password (and their sessions); accounts linked
 *                         to Home Assistant stay. Without any of those the next visit shows "Create admin"
 */
import { chownSync, existsSync, statSync } from "node:fs";
import { settingsDbFiles } from "../store/db.ts";
import { AuthError, AuthStore } from "./store.ts";
import { PASSWORD_MIN } from "./password.ts";

/** Read one line from the terminal without echo. */
function askHidden(prompt: string): Promise<string> {
	const stdin = process.stdin;
	return new Promise((resolve, reject) => {
		process.stdout.write(prompt);
		let value = "";
		stdin.setRawMode(true);
		stdin.resume();
		stdin.setEncoding("utf8");
		const done = (error?: Error) => {
			stdin.setRawMode(false);
			stdin.pause();
			stdin.off("data", onData);
			process.stdout.write("\n");
			if (error) reject(error);
			else resolve(value);
		};
		const onData = (chunk: string) => {
			for (const ch of chunk) {
				if (ch === "\r" || ch === "\n") return done();
				if (ch === "\u0003" || ch === "\u0004") return done(new Error("cancelled"));
				if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
				else if (ch >= " ") value += ch;
			}
		};
		stdin.on("data", onData);
	});
}

export async function resetAdmin(args: readonly string[], dataDir: string, out: (line: string) => void = (l) => console.log(l)): Promise<number> {
	const unknown = args.filter((a) => a !== "--clear");
	if (unknown.length > 0) {
		out(`reset-admin: unknown argument ${unknown[0]} (usage: reset-admin [--clear]; the password is asked on the terminal)`);
		return 2;
	}
	const store = new AuthStore(dataDir);
	try {
		if (args.includes("--clear")) {
			store.clearLocal();
			out(`reset-admin: the local accounts and passwords are deleted (${dataDir}); accounts linked to Home Assistant stay. ${store.hasAdmin() ? "Sign in through Home Assistant." : "Open Jeffi to create the admin again."}`);
			return 0;
		}
		const admin = store.listUsers().find((u) => u.role === "admin");
		if (admin === undefined) {
			out("reset-admin: there is no admin account yet; open Jeffi in a browser to create it.");
			return 1;
		}
		if (!process.stdin.isTTY) {
			out("reset-admin: the new password is read from a terminal only (with docker: docker exec -it <container> …), or use --clear.");
			return 2;
		}
		out(`Set a new password for "${admin.username}" (at least ${PASSWORD_MIN} characters). Every session of this admin account is signed out.`);
		const first = await askHidden("New password: ");
		const second = await askHidden("Repeat it: ");
		if (first !== second) {
			out("reset-admin: the passwords differ; nothing changed.");
			return 1;
		}
		try {
			await store.resetAdmin(admin.username, first);
		} catch (error) {
			if (error instanceof AuthError) {
				out(`reset-admin: ${error.message}; nothing changed.`);
				return 1;
			}
			throw error;
		}
		out(`reset-admin: the password of "${admin.username}" is changed; log in again.`);
		return 0;
	} finally {
		store.close();
		// Run as root (`docker exec` without `-u node`): hand new WAL/SHM files back to the data dir's owner.
		if (typeof process.getuid === "function" && process.getuid() === 0 && existsSync(dataDir)) {
			const { uid, gid } = statSync(dataDir);
			if (uid !== 0) {
				for (const f of settingsDbFiles(dataDir)) {
					if (!existsSync(f)) continue;
					try {
						chownSync(f, uid, gid);
					} catch {
						// best effort: the server reports an unreadable database on its next start
					}
				}
			}
		}
	}
}
