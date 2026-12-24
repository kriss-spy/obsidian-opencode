import { describe, expect, it, vi } from "vitest";
import * as startup from "../../test/fixtures/startup-theme-stray-input.json";
import { TerminalStartupInput } from "./terminalStartupInput";

describe("terminal startup input", () => {
	it("holds the captured stray draft until the UI frame completes", () => {
		const write = vi.fn();
		const input = new TerminalStartupInput(write);
		const draft = startup.lines.find(line => line.text.includes("/asdf"))!.text.trim();
		input.send(draft);
		input.beginSession();
		input.frameCompleted();
		expect(write).not.toHaveBeenCalled();
		input.frameStarted();
		input.visibleOutput();
		expect(write).not.toHaveBeenCalled();
		input.frameCompleted();
		expect(write.mock.calls).toEqual([[draft]]);
		input.frameCompleted();
		input.send("new input");
		expect(write.mock.calls).toEqual([[draft], ["new input"]]);
	});

	it("answers startup probes immediately without releasing user input", () => {
		const write = vi.fn();
		const input = new TerminalStartupInput(write);
		input.send("draft");
		input.frameStarted();
		const replies = ["\x1b[?1;2;4c", "\x1b[12;3R", "\x1b[4;600;900t", "\x1b[?2026;2$y", "\x1b[0n",
			"\x1b]11;rgb:1717/1717/2121\x1b\\", "\x1b]10;rgb:ffff/ffff/ffff\x07", "\x1bP1+r544e=787465726d\x1b\\"];
		for (const reply of replies) input.send(reply);
		expect(write.mock.calls).toEqual(replies.map(reply => [reply]));
		input.frameCompleted();
		expect(write).toHaveBeenLastCalledWith("draft");
	});

	it("queues navigation, Enter and bracketed paste instead of treating them as replies", () => {
		const write = vi.fn();
		const input = new TerminalStartupInput(write);
		const data = ["\x1b[B", "\r", "\x1b[200~pasted draft\x1b[201~"];
		for (const chunk of data) input.send(chunk);
		expect(write).not.toHaveBeenCalled();
		input.visibleOutput();
		expect(write).toHaveBeenCalledWith(data.join(""));
	});

	it("allows interruption and discards queued input on close", () => {
		const write = vi.fn();
		const input = new TerminalStartupInput(write);
		input.send("discard");
		input.send("\x03");
		input.frameStarted();
		input.frameCompleted();
		expect(write.mock.calls).toEqual([["\x03"]]);
		input.dispose();
		input.send("ignored");
		expect(write).toHaveBeenCalledTimes(1);
		const closed = new TerminalStartupInput(write);
		closed.send("do not replay");
		closed.frameStarted();
		closed.dispose();
		closed.frameCompleted();
		expect(write).toHaveBeenCalledTimes(1);
	});

	it("waits again for a replacement session and discards the old pending input", () => {
		const write = vi.fn();
		const input = new TerminalStartupInput(write);
		input.beginSession();
		input.send("old draft");
		input.frameStarted();
		input.beginSession();
		input.send("replacement draft");
		expect(write).not.toHaveBeenCalled();
		input.visibleOutput();
		expect(write.mock.calls).toEqual([["replacement draft"]]);
	});
});
