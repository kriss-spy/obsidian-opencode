import * as path from "node:path";
import {
	extractSessionIdFromUrl,
	getGuestWebContents,
	WebGuestContents,
	WebGuestElement,
} from "./webGuest";
import type { RuneGuiBridge } from "./runeGuiBridge";

export interface ObsidianThemeSnapshot {
	isDark: boolean;
}

export interface VaultContextPayload {
	filePath: string;
	lineStart?: number;
	lineEnd?: number;
	text?: string;
	partialLine?: boolean;
}

export interface WebHostContext {
	vaultRoot: string;
	onSessionChanged?: (sessionId: string | null) => void;
}

export interface OpencodeWebHostAdapter {
	readonly mode: "stock" | "gui-plugin" | "patched";
	attach(guest: WebGuestElement, context: WebHostContext): Promise<void>;
	detach(): Promise<void>;
	getCurrentSessionId(): Promise<string | null>;
	syncTheme(theme: ObsidianThemeSnapshot): Promise<void>;
	insertDraftContext?(context: VaultContextPayload): Promise<boolean>;
	insertText?(text: string): Promise<boolean>;
	openDraftInObsidian?(): Promise<boolean>;
}

export interface StockRuneAdapterOptions {
	getWebContents?: (guest: WebGuestElement) => WebGuestContents | null;
}

export class StockRuneAdapter implements OpencodeWebHostAdapter {
	readonly mode: "stock" | "gui-plugin" = "stock";
	private guest: WebGuestElement | null = null;
	private context: WebHostContext | null = null;
	private currentSessionId: string | null = null;
	private debuggerAttached = false;
	private lastTheme: ObsidianThemeSnapshot | null = null;
	private readonly resolveContents: (guest: WebGuestElement) => WebGuestContents | null;

	private readonly handleNavigation = (event: Event): void => {
		const urlEvent = event as Event & { url?: string };
		const candidate = typeof urlEvent.url === "string" && urlEvent.url
			? urlEvent.url
			: this.readGuestUrl();
		this.updateSessionFromUrl(candidate);
	};

	private readonly handleDomReady = (): void => {
		this.updateSessionFromUrl(this.readGuestUrl());
		if (this.lastTheme) {
			void this.applyThemePreference(this.lastTheme);
		}
	};

	constructor(options: StockRuneAdapterOptions = {}) {
		this.resolveContents = options.getWebContents ?? getGuestWebContents;
	}

	async attach(guest: WebGuestElement, context: WebHostContext): Promise<void> {
		await this.detach();
		this.guest = guest;
		this.context = context;
		guest.addEventListener("did-navigate", this.handleNavigation);
		guest.addEventListener("did-navigate-in-page", this.handleNavigation);
		guest.addEventListener("dom-ready", this.handleDomReady);
		this.updateSessionFromUrl(this.readGuestUrl());
	}

	async detach(): Promise<void> {
		if (this.guest) {
			this.guest.removeEventListener("did-navigate", this.handleNavigation);
			this.guest.removeEventListener("did-navigate-in-page", this.handleNavigation);
			this.guest.removeEventListener("dom-ready", this.handleDomReady);
			this.detachDebugger(this.guest);
		}
		this.guest = null;
		this.context = null;
		this.debuggerAttached = false;
	}

	async getCurrentSessionId(): Promise<string | null> {
		const live = extractSessionIdFromUrl(this.readGuestUrl());
		if (live !== null) {
			this.currentSessionId = live;
		}
		return this.currentSessionId;
	}

	async syncTheme(theme: ObsidianThemeSnapshot): Promise<void> {
		this.lastTheme = theme;
		await this.applyThemePreference(theme);
	}

	async insertDraftContext(_context: VaultContextPayload): Promise<boolean> {
		// Stock Rune Web does not expose a live composer draft insertion API.
		return false;
	}

	async openDraftInObsidian(): Promise<boolean> {
		return false;
	}

	private readGuestUrl(): string {
		if (!this.guest) return "";
		try {
			return this.guest.getURL() || "";
		} catch {
			return "";
		}
	}

	private updateSessionFromUrl(url: string): void {
		if (!url) return;
		const nextId = extractSessionIdFromUrl(url);
		if (nextId !== this.currentSessionId) {
			this.currentSessionId = nextId;
			this.context?.onSessionChanged?.(nextId);
		}
	}

	private async applyThemePreference(theme: ObsidianThemeSnapshot): Promise<void> {
		const guest = this.guest;
		if (!guest) return;
		const scheme = theme.isDark ? "dark" : "light";
		try {
			// Check whether the guest's native prefers-color-scheme already matches Obsidian.
			const matchesNative = await guest.executeJavaScript(
				`typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches === ${theme.isDark ? "true" : "false"}`
			);
			if (matchesNative === true && !this.debuggerAttached) {
				return;
			}
			const wc = this.resolveContents(guest);
			const dbg = wc?.debugger;
			if (!dbg) return;
			if (!this.debuggerAttached && !dbg.isAttached()) {
				dbg.attach("1.3");
				this.debuggerAttached = true;
			}
			if (this.debuggerAttached || dbg.isAttached()) {
				await dbg.sendCommand("Emulation.setEmulatedMedia", {
					features: [{ name: "prefers-color-scheme", value: scheme }],
				});
			}
		} catch {
			// DevTools or unavailable remote debugger should never break the view.
		}
	}

	private detachDebugger(guest: WebGuestElement): void {
		if (!this.debuggerAttached) return;
		try {
			const wc = this.resolveContents(guest);
			if (wc?.debugger?.isAttached()) {
				wc.debugger.detach();
			}
		} catch {
			// Ignore if webContents was already destroyed.
		} finally {
			this.debuggerAttached = false;
		}
	}
}

export class RuneGuiPluginAdapter extends StockRuneAdapter {
	readonly mode = "gui-plugin" as const;

	constructor(
		private readonly getBridge: () => RuneGuiBridge | null,
		options: StockRuneAdapterOptions = {}
	) {
		super(options);
	}

	async insertDraftContext(context: VaultContextPayload): Promise<boolean> {
		const bridge = this.getBridge();
		if (!bridge || !bridge.isConnected()) {
			return false;
		}
		try {
			if (context.partialLine && context.text && context.filePath) {
				const range = typeof context.lineStart === "number"
					? (typeof context.lineEnd === "number" && context.lineEnd !== context.lineStart
						? `${context.lineStart}-${context.lineEnd}`
						: String(context.lineStart))
					: "";
				const basename = path.posix.basename(context.filePath.replace(/\\/g, "/")) || context.filePath;
				const label = range ? `${basename}:${range}` : basename;
				const source = range ? `${context.filePath}:${range}` : context.filePath;
				return await bridge.attachQuote({
					text: context.text,
					label,
					source,
					focus: true,
				});
			}
			if (context.filePath) {
				const attachmentId = await bridge.attachFile({
					path: context.filePath,
					startLine: context.lineStart,
					stopLine: context.lineEnd,
					preview: context.text,
					origin: "file",
					focus: true,
				});
				return Boolean(attachmentId);
			}
			if (context.text) {
				return await bridge.attachQuote({ text: context.text, focus: true });
			}
			return false;
		} catch {
			return false;
		}
	}

	async insertText(text: string): Promise<boolean> {
		const bridge = this.getBridge();
		if (!bridge || !bridge.isConnected()) {
			return false;
		}
		try {
			return await bridge.insertText(text, true);
		} catch {
			return false;
		}
	}
}
