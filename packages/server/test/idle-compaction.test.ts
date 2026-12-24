/** Idle compaction is wired into the real app: a chat with a run is compacted by the runtime's own check. */
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app.ts";
import { createGuard } from "../src/guard/index.ts";
import { answer, boot, fauxModels, removeDir, tempDir, waitFor } from "./helpers.ts";

let app: App | undefined;
let dir: string | undefined;
afterEach(async () => {
	await app?.close();
	app = undefined;
	if (dir !== undefined) await removeDir(dir);
	dir = undefined;
	vi.useRealTimers();
});

describe("idle compaction in the app", () => {
	it("compacts an idle chat without anyone asking", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
		dir = await tempDir("jeffi-idle-compaction-");
		const faux = fauxModels();
		app = await boot({ dataDir: dir, guard: createGuard({ auditDir: join(dir, "audit"), dataDir: dir }), faux });
		const chat = await app.runtime.createConversation({ kind: "chat", title: "Scratch" });
		// Past the default 40% of the faux model's window, and more than a compaction keeps verbatim.
		for (let i = 0; i < 2; i++) {
			faux.faux.appendResponses([answer("Done.")]);
			await (await chat.submit({ type: "input", content: "lamp ".repeat(24_000) }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
		}
		faux.faux.appendResponses([answer("The lamps were discussed.")]);
		await vi.advanceTimersByTimeAsync(66 * 60_000);
		await waitFor(async () => (await chat.context(BACKGROUND_CONTEXT)).entries.some((e) => e.kind === "pi.compaction"), 5_000, "the compaction");
		expect((await chat.context(BACKGROUND_CONTEXT)).entries[0]?.kind).toBe("pi.compaction");
	});
});
