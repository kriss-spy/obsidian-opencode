import { afterEach, describe, expect, it, vi } from "vitest";
import { SynchronizedOutput } from "./synchronizedOutput";

const start = "\x1b[?2026h";
const end = "\x1b[?2026l";
afterEach(() => vi.useRealTimers());

describe("synchronized PTY output", () => {
	it("preserves UTF-8 bytes and frame controls across every transport boundary", () => {
		const data = Buffer.from(`${start}预览 🎨${end}`);
		for (let split = 1; split < data.length; split++) {
			const write = vi.fn();
			const output = new SynchronizedOutput(write, global);
			output.push(data.subarray(0, split));
			expect(write).not.toHaveBeenCalled();
			output.push(data.subarray(split));
			expect(write).toHaveBeenCalledTimes(1);
			expect(Buffer.from(write.mock.calls[0][0])).toEqual(data);
			output.dispose();
		}
	});

	it("passes ordinary output and probes immediately and separates adjacent frames", () => {
		const write = vi.fn();
		const output = new SynchronizedOutput(write, global);
		output.push(Buffer.from("\x1b]11;?\x07hello"));
		expect(Buffer.from(write.mock.calls[0][0]).toString()).toBe("\x1b]11;?\x07hello");
		output.push(Buffer.from(`${start}one${end}${start}two${end}tail`));
		expect(write.mock.calls.slice(1).map(([b]) => Buffer.from(b).toString())).toEqual([`${start}one${end}`, `${start}two${end}`, "tail"]);
	});

	it("releases a truncated frame after one second even if more chunks keep arriving", () => {
		vi.useFakeTimers();
		const write = vi.fn();
		const output = new SynchronizedOutput(write, global);
		output.push(Buffer.from(start + "partial"));
		vi.advanceTimersByTime(900);
		output.push(Buffer.from("more"));
		expect(write).not.toHaveBeenCalled();
		vi.advanceTimersByTime(100);
		expect(Buffer.from(write.mock.calls[0][0]).toString()).toBe(start + "partialmore");
		output.push(Buffer.from("ordinary"));
		expect(Buffer.from(write.mock.calls[1][0]).toString()).toBe("ordinary");
	});

	it("preserves a truncated escape sequence on timeout and explicit exit flush", () => {
		vi.useFakeTimers();
		const write = vi.fn();
		const output = new SynchronizedOutput(write, global);
		output.push(Buffer.from("\x1b[?202"));
		vi.advanceTimersByTime(1000);
		expect(Buffer.from(write.mock.calls[0][0]).toString()).toBe("\x1b[?202");
		output.push(Buffer.from(start + "last output"));
		output.flush();
		expect(Buffer.from(write.mock.calls[1][0]).toString()).toBe(start + "last output");
	});

	it("cancels timer zero through the terminal's owning window", () => {
		const owner = { setTimeout: vi.fn(() => 0), clearTimeout: vi.fn() };
		const output = new SynchronizedOutput(vi.fn(), owner);
		output.push(Buffer.from(start));
		output.dispose();
		expect(owner.clearTimeout).toHaveBeenCalledWith(0);
	});

	it("bounds frame memory and discards pending output when its session closes", () => {
		vi.useFakeTimers();
		const write = vi.fn();
		const output = new SynchronizedOutput(write, global);
		output.push(Buffer.from(start));
		output.push(Buffer.alloc(4 * 1024 * 1024, 65));
		expect(write).toHaveBeenCalledTimes(1);
		output.push(Buffer.from(start + "old session"));
		output.dispose();
		vi.runAllTimers();
		output.push(Buffer.from(end));
		output.flush();
		expect(write).toHaveBeenCalledTimes(1);
	});
});
