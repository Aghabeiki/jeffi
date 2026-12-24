/** A signed-in member for specs that need a second person: the account is added to the running daemon's database. */
import { AuthStore } from "../../server/src/auth/store.ts";
import type { Daemon } from "./daemon.ts";

export interface Member {
	userId: number;
	/** The value of the session cookie (SESSION_COOKIE). */
	session: string;
}

/** Makes a member, as Home Assistant sign-in would (a first sight of a non-admin person), and starts a session for them. */
export function addMember(daemon: Daemon, name = "Guest"): Member {
	const store = new AuthStore(daemon.dataDir);
	try {
		const actor = store.upsertHaUser({ haUserId: `e2e-${name.toLowerCase()}`, username: name.toLowerCase(), displayName: name, isHaAdmin: false });
		return { userId: actor.userId, session: store.createSession(actor.userId).id };
	} finally {
		store.close();
	}
}
