import { describe, expect, it, vi } from "vitest";
import {
	buildRuneWebUrl,
	extractSessionIdFromUrl,
	insertTextIntoRuneComposer,
	isAllowedExternalUrl,
	isSameOriginUrl,
	partitionForVault,
	WebGuestContents,
	WebGuestElement,
} from "./webGuest";

describe("webGuest", () => {
	it("creates deterministic vault-scoped persist partitions", () => {
		const a = partitionForVault("/vault/alpha");
		const b = partitionForVault("/vault/beta");
		expect(a).toMatch(/^persist:obsidian-opencode-[0-9a-f]{16}$/);
		expect(a).toBe(partitionForVault("/vault/alpha"));
		expect(a).not.toBe(b);
	});

	it("builds Rune web URLs with theme, session, sidebar-closed, and encoded auth token", () => {
		const full = buildRuneWebUrl({
			baseUrl: "http://127.0.0.1:49374/",
			sessionId: "ses_abc123",
			theme: "dark",
			sidebarClosed: true,
			authToken: "tok+en/1=2",
		});
		expect(full).toBe(
			"http://127.0.0.1:49374/?theme=dark&session=ses_abc123&sidebar-closed=1#token=tok%2Ben%2F1%3D2"
		);

		const minimal = buildRuneWebUrl({
			baseUrl: "http://127.0.0.1:49374",
			sessionId: "invalid-id",
			theme: "light",
		});
		expect(minimal).toBe("http://127.0.0.1:49374/?theme=light");
	});

	it("extracts session IDs from query params and /session/ paths", () => {
		expect(extractSessionIdFromUrl("http://127.0.0.1:49374/?theme=dark&session=ses_d5ee70160ffernnoMRlEgRbTGm"))
			.toBe("ses_d5ee70160ffernnoMRlEgRbTGm");
		expect(extractSessionIdFromUrl("http://127.0.0.1:49374/server/local/session/ses_abc-123"))
			.toBe("ses_abc-123");
		expect(extractSessionIdFromUrl("http://127.0.0.1:49374/?theme=dark")).toBeNull();
		expect(extractSessionIdFromUrl("http://127.0.0.1:49374/?session=bad")).toBeNull();
		expect(extractSessionIdFromUrl("not-a-url")).toBeNull();
	});

	it("validates same-origin and external navigation protocols", () => {
		expect(isSameOriginUrl("http://127.0.0.1:49374/?session=ses_1", "http://127.0.0.1:49374")).toBe(true);
		expect(isSameOriginUrl("http://127.0.0.1:4000/", "http://127.0.0.1:49374")).toBe(false);
		expect(isSameOriginUrl("https://example.com", "http://127.0.0.1:49374")).toBe(false);

		expect(isAllowedExternalUrl("https://opencode.ai")).toBe(true);
		expect(isAllowedExternalUrl("http://example.com")).toBe(true);
		expect(isAllowedExternalUrl("mailto:test@example.com")).toBe(true);
		expect(isAllowedExternalUrl("file:///etc/passwd")).toBe(false);
		expect(isAllowedExternalUrl("javascript:alert(1)")).toBe(false);
	});

	it("inserts text into Rune composer via webContents.insertText and clicks prompt form if unfocused", async () => {
		const insertText = vi.fn().mockResolvedValue(undefined);
		const sendInputEvent = vi.fn();
		const wc: WebGuestContents = {
			on: vi.fn(),
			removeListener: vi.fn(),
			insertText,
			sendInputEvent,
		};
		const focus = vi.fn();
		const executeJavaScript = vi.fn()
			.mockResolvedValueOnce({ hasComposer: true, textareaActive: true, clickPoint: { x: 300, y: 720 } })
			.mockResolvedValueOnce({ hasComposer: true, textareaActive: false, clickPoint: { x: 300, y: 720 } })
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce({ hasComposer: false, textareaActive: false, clickPoint: null });
		const guest = { focus, executeJavaScript } as unknown as WebGuestElement;

		// Active textarea -> inserts directly without extra click
		expect(await insertTextIntoRuneComposer(guest, " @Note.md#1-3 ", { getWebContents: () => wc, focusWaitMs: 0 })).toBe(true);
		expect(sendInputEvent).not.toHaveBeenCalled();
		expect(insertText).toHaveBeenLastCalledWith(" @Note.md#1-3 ");

		// Inactive textarea -> clicks prompt form then inserts
		expect(await insertTextIntoRuneComposer(guest, " @Other.md#5 ", { getWebContents: () => wc, focusWaitMs: 0 })).toBe(true);
		expect(sendInputEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "mouseDown", x: 300, y: 720 }));
		expect(insertText).toHaveBeenLastCalledWith(" @Other.md#5 ");

		// No composer on page -> returns false cleanly
		expect(await insertTextIntoRuneComposer(guest, " @Nope.md#1 ", { getWebContents: () => wc, focusWaitMs: 0 })).toBe(false);
	});
});
