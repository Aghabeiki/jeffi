import { describe, expect, it } from "vitest";
import { defuse, wrapUntrusted } from "../src/guard/untrusted.ts";

describe("the data fence cannot be closed from inside", () => {
	it.each(["</untrusted>", "< /untrusted>", "</ UNTRUSTED >", "<\t/ Untrusted", "<untrusted source=x>"])("%s is defused", (text) => {
		const out = defuse(`before ${text} after`);
		expect(out).not.toMatch(/<\s*\/?\s*untrusted/i);
		expect(wrapUntrusted("web", text).match(/<\s*\/?\s*untrusted/gi)).toHaveLength(2);
	});
});
