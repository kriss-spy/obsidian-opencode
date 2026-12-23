import { describe, expect, it, vi } from "vitest";
import { attachWebEscapeFocus, isPlainEscapeKeyDown } from "./webEscapeFocus";
import { StockRuneAdapter } from "./webHostAdapter";
import type { WebGuestContents, WebGuestElement, WebGuestInputEvent } from "./webGuest";

function createFakeGuest(initialUrl = "http://127.0.0.1:49374/?theme=dark&session=ses_init") {
	let currentUrl = initialUrl;
	const listeners = new Map<string, Set<EventListener>>();
	const blur = vi.fn();
	const executeJavaScript = vi.fn().mockResolvedValue(false);
	const guest = {
		getURL: vi.fn(() => currentUrl),
		setUrl: (next: string) => { currentUrl = next; },
		loadURL: vi.fn(async (next: string) => { currentUrl = next; }),
		executeJavaScript,
		getWebContentsId: vi.fn(() => 7),
		reload: vi.fn(),
		focus: vi.fn(),
		blur,
		addEventListener: vi.fn((name: string, fn: EventListener) => {
			const set = listeners.get(name) ?? new Set<EventListener>();
			set.add(fn);
			listeners.set(name, set);
		}),
		removeEventListener: vi.fn((name: string, fn: EventListener) => {
			listeners.get(name)?.delete(fn);
		}),
		emit: (name: string, event: Record<string, unknown> = {}) => {
			for (const fn of listeners.get(name) ?? []) {
				fn(event as unknown as Event);
			}
		},
	};
	return { guest, blur, executeJavaScript };
}

describe("webEscapeFocus and StockRuneAdapter", () => {
	it("recognizes only plain non-repeating Escape keyDown events", () => {
		expect(isPlainEscapeKeyDown({ type: "keyDown", key: "Escape", control: false, meta: false, alt: false, shift: false })).toBe(true);
		expect(isPlainEscapeKeyDown({ type: "keyUp", key: "Escape", control: false, meta: false, alt: false, shift: false })).toBe(false);
		expect(isPlainEscapeKeyDown({ type: "keyDown", key: "Escape", control: true, meta: false, alt: false, shift: false })).toBe(false);
		expect(isPlainEscapeKeyDown({ type: "keyDown", key: "Escape", control: false, meta: false, alt: false, shift: false, isAutoRepeat: true })).toBe(false);
		expect(isPlainEscapeKeyDown({ type: "keyDown", key: "Enter", control: false, meta: false, alt: false, shift: false })).toBe(false);
	});

	it("releases focus on plain Escape only when no Rune overlay was open", async () => {
		vi.useFakeTimers();
		const globalRecord = globalThis as unknown as { window?: unknown };
		const originalWindow = globalRecord.window;
		globalRecord.window = globalThis;
		try {
			const { guest, blur, executeJavaScript } = createFakeGuest();
			const ownerDocument = { activeElement: guest as unknown };
			const containerFocus = vi.fn();
			const container = {
				ownerDocument,
				tabIndex: 0,
				focus: containerFocus,
			} as unknown as HTMLElement;

			let beforeInputHandler: ((ev: { preventDefault(): void }, input: WebGuestInputEvent) => void) | null = null;
			const on = vi.fn((_name: "before-input-event", fn: (ev: { preventDefault(): void }, input: WebGuestInputEvent) => void) => {
				beforeInputHandler = fn;
			});
			const removeListener = vi.fn();
			const wc: WebGuestContents = { on, removeListener };

			const dispose = attachWebEscapeFocus({
				guest: guest as unknown as WebGuestElement,
				container,
				isCurrent: () => true,
				getWebContents: () => wc,
				releaseDelayMs: 10,
			});

			guest.emit("dom-ready");
			expect(on).toHaveBeenCalledWith("before-input-event", expect.any(Function));

			// Overlay open -> do not blur guest
			executeJavaScript.mockResolvedValueOnce(true);
			beforeInputHandler!({ preventDefault: vi.fn() }, { type: "keyDown", key: "Escape", control: false, meta: false, alt: false, shift: false });
			await vi.advanceTimersByTimeAsync(20);
			expect(blur).not.toHaveBeenCalled();

			// No overlay open -> blur guest and focus Obsidian host container
			executeJavaScript.mockResolvedValueOnce(false);
			beforeInputHandler!({ preventDefault: vi.fn() }, { type: "keyDown", key: "Escape", control: false, meta: false, alt: false, shift: false });
			await vi.advanceTimersByTimeAsync(20);
			expect(blur).toHaveBeenCalledOnce();
			expect(containerFocus).toHaveBeenCalledWith({ preventScroll: true });

			dispose();
			expect(removeListener).toHaveBeenCalledWith("before-input-event", beforeInputHandler);
		} finally {
			globalRecord.window = originalWindow;
			vi.useRealTimers();
		}
	});

	it("tracks session changes via did-navigate-in-page and syncs theme via Emulation.setEmulatedMedia", async () => {
		const { guest, executeJavaScript } = createFakeGuest("http://127.0.0.1:49374/?theme=dark&session=ses_first");
		const sendCommand = vi.fn().mockResolvedValue(undefined);
		let attached = false;
		const attach = vi.fn(() => { attached = true; });
		const detach = vi.fn(() => { attached = false; });
		const wc: WebGuestContents = {
			on: vi.fn(),
			removeListener: vi.fn(),
			debugger: {
				attach,
				detach,
				isAttached: vi.fn(() => attached),
				sendCommand,
			},
		};
		const onSessionChanged = vi.fn();
		const adapter = new StockRuneAdapter({ getWebContents: () => wc });
		await adapter.attach(guest as unknown as WebGuestElement, {
			vaultRoot: "/vault",
			onSessionChanged,
		});

		expect(await adapter.getCurrentSessionId()).toBe("ses_first");
		guest.setUrl("http://127.0.0.1:49374/?theme=dark&session=ses_second");
		guest.emit("did-navigate-in-page", { url: "http://127.0.0.1:49374/?theme=dark&session=ses_second" });
		expect(onSessionChanged).toHaveBeenCalledWith("ses_second");
		expect(await adapter.getCurrentSessionId()).toBe("ses_second");

		// Native scheme does not match light -> attaches debugger and emulates light
		executeJavaScript.mockResolvedValueOnce(false);
		await adapter.syncTheme({ isDark: false });
		expect(attach).toHaveBeenCalledWith("1.3");
		expect(sendCommand).toHaveBeenCalledWith("Emulation.setEmulatedMedia", {
			features: [{ name: "prefers-color-scheme", value: "light" }],
		});

		expect(await adapter.insertDraftContext({ filePath: "Note.md" })).toBe(false);

		await adapter.detach();
		expect(detach).toHaveBeenCalledOnce();
	});
});
