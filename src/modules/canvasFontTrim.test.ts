import { describe, expect, it } from "vitest";
import { installCanvasFontTrim } from "./canvasFontTrim";

function fakeCanvasClass() {
	return class FakeCanvasContext {
		private currentFont = "10px sans-serif";

		get font(): string {
			return this.currentFont;
		}

		set font(value: string) {
			// Chromium rejects a font shorthand that starts with whitespace.
			if (/^\s/.test(value)) return;
			this.currentFont = value;
		}
	};
}

describe("canvas font trim", () => {
	it("trims leading whitespace before the canvas setter receives the font", () => {
		const FakeCanvasContext = fakeCanvasClass();
		const restore = installCanvasFontTrim(FakeCanvasContext.prototype);
		try {
			const context = new FakeCanvasContext();
			context.font = ' normal 15.336px "Noto Sans Mono", monospace';
			expect(context.font).toBe('normal 15.336px "Noto Sans Mono", monospace');
		} finally {
			restore();
		}
	});

	it("keeps valid font strings unchanged", () => {
		const FakeCanvasContext = fakeCanvasClass();
		const restore = installCanvasFontTrim(FakeCanvasContext.prototype);
		try {
			const context = new FakeCanvasContext();
			context.font = 'italic bold 15.336px "Noto Sans Mono", monospace';
			expect(context.font).toBe('italic bold 15.336px "Noto Sans Mono", monospace');
		} finally {
			restore();
		}
	});

	it("does not stack patches and restores the original accessor", () => {
		const FakeCanvasContext = fakeCanvasClass();
		const original = Object.getOwnPropertyDescriptor(FakeCanvasContext.prototype, "font");
		const restore = installCanvasFontTrim(FakeCanvasContext.prototype);
		const secondRestore = installCanvasFontTrim(FakeCanvasContext.prototype);
		secondRestore();

		const context = new FakeCanvasContext();
		context.font = " normal 12px monospace";
		expect(context.font).toBe("normal 12px monospace");

		restore();
		expect(Object.getOwnPropertyDescriptor(FakeCanvasContext.prototype, "font")).toEqual(original);

		context.font = "12px monospace";
		context.font = " normal 12px monospace";
		expect(context.font).toBe("12px monospace");
	});

	it("keeps the guard active until the last installation restores", () => {
		const FakeCanvasContext = fakeCanvasClass();
		const first = installCanvasFontTrim(FakeCanvasContext.prototype);
		const second = installCanvasFontTrim(FakeCanvasContext.prototype);
		const context = new FakeCanvasContext();

		first();
		context.font = " normal 12px monospace";
		expect(context.font).toBe("normal 12px monospace");

		second();
		context.font = "12px monospace";
		context.font = " normal 12px monospace";
		expect(context.font).toBe("12px monospace");
	});

	it("restores the setter while preserving a replaced getter", () => {
		const FakeCanvasContext = fakeCanvasClass();
		const original = Object.getOwnPropertyDescriptor(FakeCanvasContext.prototype, "font");
		const restore = installCanvasFontTrim(FakeCanvasContext.prototype);
		const patched = Object.getOwnPropertyDescriptor(FakeCanvasContext.prototype, "font");
		if (!original || !patched) throw new Error("font accessor missing");

		const replacementGetter = function (this: unknown): string {
			return "replacement";
		};
		Object.defineProperty(FakeCanvasContext.prototype, "font", { ...patched, get: replacementGetter });
		restore();

		const current = Object.getOwnPropertyDescriptor(FakeCanvasContext.prototype, "font");
		// eslint-disable-next-line @typescript-eslint/unbound-method -- Native canvas accessors are compared by identity, not called.
		expect(current?.get).toBe(replacementGetter);
		// eslint-disable-next-line @typescript-eslint/unbound-method -- Native canvas accessors are compared by identity, not called.
		expect(current?.set).toBe(original.set);
	});
});
