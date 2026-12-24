import { createHash } from "node:crypto";
import { createRequire } from "node:module";

export interface WebGuestDebugger {
	attach(protocolVersion?: string): void;
	detach(): void;
	isAttached(): boolean;
	sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

export interface WebGuestInputEvent {
	type: string;
	key: string;
	control: boolean;
	meta: boolean;
	alt: boolean;
	shift: boolean;
	isAutoRepeat?: boolean;
}

export interface WebGuestContents {
	on(event: "before-input-event", listener: (event: { preventDefault(): void }, input: WebGuestInputEvent) => void): void;
	removeListener(event: "before-input-event", listener: (event: { preventDefault(): void }, input: WebGuestInputEvent) => void): void;
	insertText?(text: string): Promise<void>;
	sendInputEvent?(event: Record<string, unknown>): void;
	debugger?: WebGuestDebugger;
}

export interface WebGuestElement extends HTMLElement {
	getURL(): string;
	loadURL(url: string): Promise<void>;
	executeJavaScript(code: string): Promise<unknown>;
	getWebContentsId(): number;
	reload(): void;
}

export interface ElectronDesktopHost {
	shell: {
		openExternal(url: string): Promise<void>;
	};
	remote?: ElectronRemoteHost;
}

export interface ElectronRemoteHost {
	webContents?: {
		fromId(id: number): WebGuestContents | null | undefined;
	};
}

const SAFE_SESSION_ID_RE = /^ses_[\w-]+$/;
const WEB_PREFERENCES = "contextIsolation=yes,sandbox=yes,nodeIntegration=no,webSecurity=yes";
const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

export function partitionForVault(vaultRoot: string): string {
	const digest = createHash("sha256").update(vaultRoot || "/").digest("hex").slice(0, 16);
	return `persist:obsidian-opencode-${digest}`;
}

export interface BuildRuneWebUrlOptions {
	baseUrl: string;
	sessionId?: string | null;
	theme: "dark" | "light";
	sidebarClosed?: boolean;
	authToken?: string | null;
}

export function buildRuneWebUrl(options: BuildRuneWebUrlOptions): string {
	const normalizedBase = options.baseUrl.trim().replace(/\/+$/, "");
	const url = new URL(`${normalizedBase}/`);
	url.searchParams.set("theme", options.theme);
	if (options.sessionId && SAFE_SESSION_ID_RE.test(options.sessionId)) {
		url.searchParams.set("session", options.sessionId);
	}
	if (options.sidebarClosed) {
		url.searchParams.set("sidebar-closed", "1");
	}
	if (options.authToken && options.authToken.trim()) {
		url.hash = `token=${encodeURIComponent(options.authToken.trim())}`;
	}
	return url.toString();
}

export function extractSessionIdFromUrl(rawUrl: string): string | null {
	if (!rawUrl) return null;
	try {
		const parsed = new URL(rawUrl);
		const querySession = parsed.searchParams.get("session")?.trim();
		if (querySession && SAFE_SESSION_ID_RE.test(querySession)) {
			return querySession;
		}
		const pathMatch = parsed.pathname.match(/\/session\/(ses_[\w-]+)(?:\/|$)/);
		if (pathMatch && SAFE_SESSION_ID_RE.test(pathMatch[1])) {
			return pathMatch[1];
		}
		return null;
	} catch {
		return null;
	}
}

export function isSameOriginUrl(targetUrl: string, baseUrl: string): boolean {
	try {
		return new URL(targetUrl).origin === new URL(baseUrl).origin;
	} catch {
		return false;
	}
}

export function isAllowedExternalUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		return ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol);
	} catch {
		return false;
	}
}

export function createWebGuest(container: HTMLElement, partition: string, url?: string): WebGuestElement {
	const attr: Record<string, string> = {
		partition,
		webpreferences: WEB_PREFERENCES,
	};
	if (url) {
		attr.src = url;
	}
	const guest = container.createEl("webview" as keyof HTMLElementTagNameMap, {
		cls: "opencode-web-guest",
		attr,
	}) as unknown as WebGuestElement;
	// Never enable allowpopups, disablewebsecurity, nodeintegration, or preload.
	return guest;
}

export function getElectronHost(): ElectronDesktopHost | null {
	try {
		return createRequire(__filename)("electron") as ElectronDesktopHost;
	} catch {
		return null;
	}
}

export function getGuestWebContents(guest: WebGuestElement): WebGuestContents | null {
	try {
		const id = guest.getWebContentsId();
		const electron = getElectronHost();
		const fromElectron = electron?.remote?.webContents?.fromId(id);
		if (fromElectron) return fromElectron;
		const hostRequire = typeof window !== "undefined"
			? (window as unknown as { require?: (name: string) => unknown }).require
			: undefined;
		const remote = hostRequire?.("@electron/remote") as ElectronRemoteHost | undefined;
		return remote?.webContents?.fromId(id) ?? null;
	} catch {
		return null;
	}
}

interface RuneComposerProbe {
	hasComposer: boolean;
	textareaActive: boolean;
	clickPoint: { x: number; y: number } | null;
}

// Serialized into the sandboxed guest. Inspects Rune's synchronized a11y DOM for the
// Prompt composer form/textarea without mutating page state.
function probeRuneComposer(): RuneComposerProbe {
	const form = window.document.querySelector('[role="form"][aria-label="Prompt"]');
	const promptTextarea = window.document.querySelector('textarea[aria-label="Prompt"]')
		?? window.document.querySelector("textarea");
	const textareaActive = Boolean(
		promptTextarea && window.document.activeElement === promptTextarea
	);
	if (!form && !promptTextarea) {
		return { hasComposer: false, textareaActive: false, clickPoint: null };
	}
	let clickPoint: { x: number; y: number } | null = null;
	if (form) {
		const rect = form.getBoundingClientRect();
		if (rect.width > 20 && rect.height > 20) {
			clickPoint = {
				x: Math.round(rect.left + rect.width * 0.5),
				y: Math.round(rect.top + Math.min(24, rect.height * 0.3)),
			};
		}
	}
	return {
		hasComposer: Boolean(form || promptTextarea),
		textareaActive,
		clickPoint,
	};
}

export async function insertTextIntoRuneComposer(
	guest: WebGuestElement,
	text: string,
	options: {
		getWebContents?: (guest: WebGuestElement) => WebGuestContents | null;
		focusWaitMs?: number;
	} = {}
): Promise<boolean> {
	if (!text) return false;
	const resolveContents = options.getWebContents ?? getGuestWebContents;
	const wc = resolveContents(guest);
	if (!wc || typeof wc.insertText !== "function") return false;

	let probe: RuneComposerProbe | null = null;
	try {
		const raw = await guest.executeJavaScript(`(${probeRuneComposer.toString()})()`);
		if (raw && typeof raw === "object") {
			probe = raw as RuneComposerProbe;
		}
	} catch {
		return false;
	}
	if (!probe?.hasComposer) return false;

	guest.focus();
	if (!probe.textareaActive) {
		if (probe.clickPoint && typeof wc.sendInputEvent === "function") {
			const { x, y } = probe.clickPoint;
			wc.sendInputEvent({ type: "mouseMove", x, y });
			wc.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
			wc.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
			const waitMs = options.focusWaitMs ?? 60;
			if (waitMs > 0) {
				await new Promise<void>((resolve) => {
					window.setTimeout(resolve, waitMs);
				});
			}
		}
		try {
			const focusedAfterClick = await guest.executeJavaScript(`(() => {
				const el = window.document.querySelector('textarea[aria-label="Prompt"]')
					?? window.document.querySelector('textarea');
				if (!el) return false;
				if (window.document.activeElement !== el) el.focus();
				return window.document.activeElement === el;
			})()`);
			if (focusedAfterClick !== true) return false;
		} catch {
			return false;
		}
	}

	try {
		await wc.insertText(text);
		return true;
	} catch {
		return false;
	}
}
