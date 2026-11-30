import { describe, expect, it } from "vitest";
import { terminalColorQueryResponse } from "./themePreview";

describe("terminal color probes", () => {
	it("reports the host background to terminal theme probes", () => {
		expect(terminalColorQueryResponse(11, "#1e1e1e"))
			.toBe("\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\");
	});

	it("supports the CSS color formats used by Obsidian themes", () => {
		expect(terminalColorQueryResponse(10, "rgb(212, 212, 212)"))
			.toBe("\x1b]10;rgb:d4d4/d4d4/d4d4\x1b\\");
		expect(terminalColorQueryResponse(11, "#abc"))
			.toBe("\x1b]11;rgb:aaaa/bbbb/cccc\x1b\\");
		expect(terminalColorQueryResponse(11, "transparent")).toBeNull();
	});

});
