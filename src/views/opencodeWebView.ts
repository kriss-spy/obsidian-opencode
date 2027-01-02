import * as fs from "node:fs";
import * as path from "node:path";
import { ItemView, Notice, ViewStateResult, WorkspaceLeaf } from "obsidian";
import type OpencodePlugin from "../main";
import { OPENCODE_ICON_ID } from "../icons";
import {
	discoverOpencodeService,
	fetchMostRecentVaultSessionId,
	fetchServiceSessionDirectory,
	OpencodeServiceDiscoveryResult,
	OpencodeServiceRecord,
	startOpencodeService,
} from "../modules/opencodeService";
import type { SessionLink } from "../modules/sessionLinks";
import { attachWebEscapeFocus } from "../modules/webEscapeFocus";
import {
	buildRuneWebUrl,
	createWebGuest,
	extractSessionIdFromUrl,
	getElectronHost,
	insertTextIntoRuneComposer,
	isAllowedExternalUrl,
	isSameOriginUrl,
	partitionForVault,
	WebGuestElement,
} from "../modules/webGuest";
import { OpencodeWebHostAdapter, RuneGuiPluginAdapter } from "../modules/webHostAdapter";
import type { FileLineReference } from "../modules/activeLineReference";
import type { RuneDraftOrigin } from "../modules/runeDraftNotes";
import { extractObsidianDragPaths } from "../terminalDrop";
import { OpencodeClient } from "../utils/opencode";

export const OPENCODE_WEB_VIEW_TYPE = "opencode-web";

export interface OpencodeWebViewState {
	sessionId?: string | null;
	directory?: string | null;
}

const ERR_ABORTED = -3;

export class OpencodeWebView extends ItemView {
	private rootContainer: HTMLElement | null = null;
	private guest: WebGuestElement | null = null;
	private adapter: OpencodeWebHostAdapter;
	private detachEscapeFocus: (() => void) | null = null;
	private themeObserver: MutationObserver | null = null;
	private serviceWatcher: fs.FSWatcher | null = null;
	private serviceWatchTimer: number | null = null;
	private serviceHealthInterval: number | null = null;
	private activeService: OpencodeServiceRecord | null = null;
	private activeStatePath: string | null = null;
	private targetSessionId: string | null = null;
	private targetDirectory: string | null = null;
	private trackedSessionId: string | null = null;
	private closing = false;
	private connectionGeneration = 0;
	private startingService = false;

	constructor(leaf: WorkspaceLeaf, private plugin: OpencodePlugin) {
		super(leaf);
		this.adapter = new RuneGuiPluginAdapter(() => this.plugin.getRuneGuiBridge());
		this.addAction("file-edit", "Edit composer draft in Obsidian", () => {
			void this.plugin.editRuneDraftInObsidian(this);
		});
	}

	getViewType(): string {
		return OPENCODE_WEB_VIEW_TYPE;
	}

	getDisplayText(): string {
		return "Opencode web";
	}

	getIcon(): string {
		return OPENCODE_ICON_ID;
	}

	getState(): Record<string, unknown> {
		return {
			sessionId: this.trackedSessionId ?? this.targetSessionId,
			directory: this.targetDirectory,
		};
	}

	async setState(state: unknown, result: ViewStateResult): Promise<void> {
		await super.setState(state, result);
		if (state && typeof state === "object") {
			const record = state as OpencodeWebViewState;
			const nextSession = typeof record.sessionId === "string" && record.sessionId.trim()
				? record.sessionId.trim()
				: null;
			const nextDirectory = typeof record.directory === "string" && record.directory.trim()
				? record.directory.trim()
				: null;
			this.targetSessionId = nextSession;
			this.targetDirectory = nextDirectory;
			if (this.guest && this.activeService && nextSession) {
				await this.openSession(nextSession, nextDirectory);
			}
		}
	}

	async getCurrentSessionId(): Promise<string | null> {
		const fromAdapter = await this.adapter.getCurrentSessionId();
		if (fromAdapter) {
			this.trackedSessionId = fromAdapter;
			return fromAdapter;
		}
		if (this.guest) {
			try {
				const fromUrl = extractSessionIdFromUrl(this.guest.getURL());
				if (fromUrl) {
					this.trackedSessionId = fromUrl;
					return fromUrl;
				}
			} catch {
				// Guest may not be attached yet.
			}
		}
		return this.trackedSessionId ?? this.targetSessionId;
	}

	async getCurrentSession(): Promise<SessionLink | null> {
		const sessionId = await this.getCurrentSessionId();
		if (!sessionId) return null;
		const directory = await this.resolveSessionDirectory(sessionId);
		return { id: sessionId, directory };
	}

	async resolveSessionDirectory(sessionId: string): Promise<string> {
		if (this.activeService) {
			const fromService = await fetchServiceSessionDirectory(this.activeService, sessionId);
			if (fromService) {
				this.targetDirectory = fromService;
				return fromService;
			}
		}
		return this.targetDirectory
			|| this.plugin.settings.defaultWorkingDirectory
			|| this.plugin.vaultRoot;
	}

	focusWebView(): void {
		if (this.closing || this.app.workspace.getActiveViewOfType(OpencodeWebView) !== this) return;
		if (!this.rootContainer?.isConnected || this.rootContainer.clientWidth === 0 || this.rootContainer.clientHeight === 0) return;
		this.guest?.focus();
	}

	async openSession(sessionId: string | null, directory?: string | null): Promise<void> {
		this.targetSessionId = sessionId;
		this.trackedSessionId = sessionId;
		if (directory !== undefined) {
			this.targetDirectory = directory;
		}
		if (!this.guest || !this.activeService) {
			await this.connect();
			return;
		}
		const url = buildRuneWebUrl({
			baseUrl: this.activeService.url,
			sessionId,
			theme: this.isDarkTheme() ? "dark" : "light",
			sidebarClosed: this.isInSidebar(),
			authToken: this.activeService.password,
		});
		try {
			await this.guest.loadURL(url);
		} catch (error) {
			console.debug("Failed to navigate OpenCode web UI to session", error);
			await this.connect();
		}
	}

	async reconnect(): Promise<void> {
		await this.connect();
	}

	async insertComposerText(text: string): Promise<boolean> {
		if (this.closing || !this.guest) return false;
		const viaPlugin = await this.adapter.insertText?.(text);
		if (viaPlugin) return true;
		return insertTextIntoRuneComposer(this.guest, text);
	}

	async insertFileReference(reference: FileLineReference): Promise<boolean> {
		if (this.closing || !this.guest) return false;
		const attached = await this.adapter.insertDraftContext?.({
			filePath: reference.filePath,
			lineStart: reference.lineStart,
			lineEnd: reference.lineEnd,
			text: reference.selectedText,
			partialLine: reference.partialLine,
		});
		return Boolean(attached);
	}

	createDraftOrigin(): RuneDraftOrigin | null {
		const bridge = this.plugin.getRuneGuiBridge();
		if (this.closing || !this.guest || !bridge || !bridge.isConnected()) return null;
		const expectedGeneration = this.connectionGeneration;
		return {
			leaf: this.leaf,
			sessionId: this.trackedSessionId ?? this.targetSessionId,
			directory: this.targetDirectory ?? this.plugin.settings.defaultWorkingDirectory ?? this.plugin.vaultRoot,
			isCurrent: () => !this.closing && this.connectionGeneration === expectedGeneration && Boolean(this.guest) && bridge.isConnected(),
			getDraft: () => bridge.getDraft(),
			setDraft: (text, expectedSessionId) => bridge.setDraft(text, { expectedSessionId, focus: true }),
			revealOrigin: async () => {
				await this.app.workspace.revealLeaf(this.leaf);
				this.app.workspace.setActiveLeaf(this.leaf, { focus: true });
				this.focusWebView();
			},
		};
	}

	async onOpen(): Promise<void> {
		this.closing = false;
		const container = this.containerEl.children[1] as HTMLElement;
		container.empty();
		container.addClass("opencode-web-container");
		this.rootContainer = container;

		this.bindThemeObserver();
		this.bindDropFallback(container);
		this.registerDomEvent(window, "focus", () => {
			if (!this.closing && this.activeService) {
				void this.checkServiceChanged();
			}
		});
		this.serviceHealthInterval = window.setInterval(() => {
			if (!this.closing && this.activeService) {
				void this.checkServiceChanged();
			}
		}, 10_000);
		this.register(() => {
			if (this.serviceHealthInterval !== null) {
				window.clearInterval(this.serviceHealthInterval);
				this.serviceHealthInterval = null;
			}
		});

		await this.connect();
	}

	async onClose(): Promise<void> {
		this.closing = true;
		this.connectionGeneration += 1;
		this.stopServiceWatcher();
		this.themeObserver?.disconnect();
		this.themeObserver = null;
		await this.teardownGuest();
		this.activeService = null;
		this.activeStatePath = null;
		this.rootContainer = null;
	}

	private isDarkTheme(): boolean {
		return activeDocument.body.classList.contains("theme-dark");
	}

	private isInSidebar(): boolean {
		const root = this.leaf.getRoot();
		if (root === this.app.workspace.rightSplit || root === this.app.workspace.leftSplit) {
			return true;
		}
		return Boolean(this.containerEl.closest(".workspace-split.mod-right-split, .workspace-split.mod-left-split"));
	}

	private bindThemeObserver(): void {
		this.themeObserver?.disconnect();
		let lastDark = this.isDarkTheme();
		this.themeObserver = new MutationObserver(() => {
			const nextDark = this.isDarkTheme();
			if (nextDark === lastDark) return;
			lastDark = nextDark;
			void this.adapter.syncTheme({ isDark: nextDark });
		});
		this.themeObserver.observe(activeDocument.body, {
			attributes: true,
			attributeFilter: ["class"],
		});
	}

	private bindDropFallback(container: HTMLElement): void {
		const getObsidianPaths = (): string[] => {
			const dragMgr = (this.app as unknown as Record<string, unknown>).dragManager as { draggable?: unknown } | undefined;
			return extractObsidianDragPaths(dragMgr);
		};
		const onDragOver = (event: DragEvent) => {
			if (!container.contains(event.target as Node)) return;
			// Only intercept internal Obsidian file/folder drags so external OS file drags
			// (such as dropping an image onto Rune's composer or project icon) reach the webview.
			if (getObsidianPaths().length === 0) return;
			event.preventDefault();
		};
		const onDrop = (event: DragEvent) => {
			if (!container.contains(event.target as Node)) return;
			const dropped = getObsidianPaths();
			if (dropped.length === 0) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			const fileItems = dropped.filter((item) => !item.endsWith("/"));
			const folderItems = dropped.filter((item) => item.endsWith("/"));
			const formatted = dropped
				.map((item) => {
					if (item.endsWith("/")) return item;
					return /\s/.test(item) ? JSON.stringify(item) : `@${item}`;
				})
				.join(" ");
			void (async () => {
				const bridge = this.plugin.getRuneGuiBridge();
				if (bridge?.isConnected() && fileItems.length > 0) {
					let attachedAll = true;
					for (const fileItem of fileItems) {
						const attached = await this.adapter.insertDraftContext?.({ filePath: fileItem });
						if (!attached) {
							attachedAll = false;
							break;
						}
					}
					if (attachedAll) {
						if (folderItems.length > 0) {
							await this.insertComposerText(` ${folderItems.join(" ")} `);
						}
						return;
					}
				}
				const inserted = await this.insertComposerText(` ${formatted} `);
				if (inserted) return;
				try {
					await navigator.clipboard.writeText(formatted);
					new Notice("Copied dropped path reference to clipboard. Paste it into the web UI composer, or switch to terminal for direct attachments.");
				} catch {
					new Notice("Could not insert dropped path into the web UI composer. Open a session first or copy the path manually.");
				}
			})();
		};
		container.addEventListener("dragover", onDragOver, true);
		container.addEventListener("drop", onDrop, true);
		this.register(() => {
			container.removeEventListener("dragover", onDragOver, true);
			container.removeEventListener("drop", onDrop, true);
		});
	}

	private async connect(): Promise<void> {
		if (this.closing || !this.rootContainer) return;
		const generation = ++this.connectionGeneration;
		this.renderStatusState({
			title: "Connecting to OpenCode web UI",
			description: "Looking for the local OpenCode v2.6+ background service...",
			actions: [],
		});

		// Check CLI generation first when possible so v1 users get a clear message.
		const cwd = this.plugin.settings.defaultWorkingDirectory || this.plugin.vaultRoot;
		const client = new OpencodeClient(
			this.plugin.settings.opencodePath || "opencode",
			cwd,
			this.plugin.settings.environmentVariables
		);
		let cliGeneration: string | null = null;
		try {
			const compatibility = await client.checkCompatibility();
			cliGeneration = compatibility.generation;
		} catch {
			// If CLI probe fails, still attempt service.json discovery so running services work.
		}
		if (this.closing || generation !== this.connectionGeneration) return;

		if (cliGeneration === "stable") {
			this.activeService = null;
			this.renderStatusState({
				title: "OpenCode v2.6+ required",
				description: "The embedded web UI requires OpenCode v2.6+ (Rune). OpenCode v1 remains available in the terminal.",
				actions: [
					{
						label: "Open terminal",
						cta: true,
						onClick: () => { void this.plugin.activateTerminalView(); },
					},
					{
						label: "Open settings",
						onClick: () => this.plugin.openSettings(),
					},
				],
			});
			return;
		}

		const discovery = await discoverOpencodeService({
			configuredEnvironment: this.plugin.settings.environmentVariables,
		});
		if (this.closing || generation !== this.connectionGeneration) return;

		if (discovery.status !== "ready") {
			this.activeService = null;
			this.renderDiscoveryFailure(discovery);
			return;
		}

		let initialSessionId = this.trackedSessionId ?? this.targetSessionId;
		if (!initialSessionId) {
			initialSessionId = await fetchMostRecentVaultSessionId(discovery.service, cwd);
			if (this.closing || generation !== this.connectionGeneration) return;
		}

		await this.mountGuest(discovery.service, discovery.statePath, initialSessionId, generation);
	}

	private renderDiscoveryFailure(discovery: Exclude<OpencodeServiceDiscoveryResult, { status: "ready" }>): void {
		if (discovery.status === "unsupported") {
			this.renderStatusState({
				title: "OpenCode v2.6+ required",
				description: discovery.version
					? `Detected OpenCode ${discovery.version}, which does not include the Rune web UI. Upgrade to OpenCode v2.6+ or use the terminal view.`
					: "The running OpenCode server does not include the Rune web UI. Upgrade to OpenCode v2.6+ or use the terminal view.",
				actions: [
					{
						label: "Open terminal",
						cta: true,
						onClick: () => { void this.plugin.activateTerminalView(); },
					},
					{
						label: "Retry",
						onClick: () => { void this.connect(); },
					},
				],
			});
			return;
		}

		this.renderStatusState({
			title: discovery.status === "stopped" ? "OpenCode service is not running" : "Unable to connect to OpenCode service",
			description: discovery.reason,
			actions: [
				{
					label: this.startingService ? "Starting service..." : "Start OpenCode service",
					cta: true,
					disabled: this.startingService,
					onClick: () => { void this.handleStartService(); },
				},
				{
					label: "Retry",
					onClick: () => { void this.connect(); },
				},
				{
					label: "Open terminal",
					onClick: () => { void this.plugin.activateTerminalView(); },
				},
				{
					label: "Open settings",
					onClick: () => this.plugin.openSettings(),
				},
			],
		});
	}

	private async handleStartService(): Promise<void> {
		if (this.startingService || this.closing) return;
		this.startingService = true;
		const generation = ++this.connectionGeneration;
		this.renderStatusState({
			title: "Starting OpenCode service",
			description: "Running opencode service start and waiting for service.json...",
			actions: [],
		});
		try {
			const cwd = this.plugin.settings.defaultWorkingDirectory || this.plugin.vaultRoot;
			const result = await startOpencodeService({
				opencodePath: this.plugin.settings.opencodePath || "opencode",
				cwd,
				configuredEnvironment: this.plugin.settings.environmentVariables,
			});
			if (this.closing || generation !== this.connectionGeneration) return;
			if (result.status !== "ready") {
				this.renderDiscoveryFailure(result);
				return;
			}
			const initialSessionId = this.trackedSessionId
				?? this.targetSessionId
				?? await fetchMostRecentVaultSessionId(result.service, cwd);
			if (this.closing || generation !== this.connectionGeneration) return;
			await this.mountGuest(result.service, result.statePath, initialSessionId, generation);
		} finally {
			this.startingService = false;
		}
	}

	private renderStatusState(options: {
		title: string;
		description: string;
		actions: Array<{ label: string; cta?: boolean; disabled?: boolean; onClick: () => void }>;
	}): void {
		if (!this.rootContainer) return;
		void this.teardownGuest();
		this.rootContainer.empty();
		const panel = this.rootContainer.createDiv({ cls: "opencode-web-status" });
		panel.createEl("h3", { text: options.title });
		panel.createEl("p", { text: options.description });
		if (options.actions.length > 0) {
			const actionsEl = panel.createDiv({ cls: "opencode-web-status-actions" });
			for (const action of options.actions) {
				const button = actionsEl.createEl("button", {
					text: action.label,
					cls: action.cta ? "mod-cta" : undefined,
					attr: { type: "button" },
				});
				if (action.disabled) button.disabled = true;
				button.addEventListener("click", action.onClick);
			}
		}
	}

	private async mountGuest(
		service: OpencodeServiceRecord,
		statePath: string,
		sessionId: string | null,
		generation: number
	): Promise<void> {
		if (!this.rootContainer || this.closing || generation !== this.connectionGeneration) return;
		await this.teardownGuest();
		this.rootContainer.empty();

		this.activeService = service;
		this.activeStatePath = statePath;
		this.trackedSessionId = sessionId;
		this.plugin.setRuneGuiBridgeAllowedOrigin(service.url);
		this.watchServiceState(statePath);

		const isDark = this.isDarkTheme();
		const url = buildRuneWebUrl({
			baseUrl: service.url,
			sessionId,
			theme: isDark ? "dark" : "light",
			sidebarClosed: this.isInSidebar(),
			authToken: service.password,
		});
		const partition = partitionForVault(this.plugin.vaultRoot);
		const guest = createWebGuest(this.rootContainer, partition);
		this.guest = guest;

		guest.addEventListener("will-navigate", (event: Event) => {
			const navEvent = event as Event & { url?: string; preventDefault?: () => void };
			const targetUrl = navEvent.url ?? "";
			if (!targetUrl || isSameOriginUrl(targetUrl, service.url)) return;
			navEvent.preventDefault?.();
			if (isAllowedExternalUrl(targetUrl)) {
				void getElectronHost()?.shell.openExternal(targetUrl);
			}
		});

		guest.addEventListener("did-fail-load", (event: Event) => {
			if (this.closing || generation !== this.connectionGeneration) return;
			const failEvent = event as Event & { errorCode?: number; errorDescription?: string; isMainFrame?: boolean };
			if (failEvent.isMainFrame === false || failEvent.errorCode === ERR_ABORTED) return;
			void this.handleGuestDisconnect(failEvent.errorDescription || "The OpenCode web UI failed to load.");
		});

		guest.addEventListener("render-process-gone", () => {
			if (this.closing || generation !== this.connectionGeneration) return;
			void this.handleGuestDisconnect("The embedded web UI process exited unexpectedly.");
		});

		await this.adapter.attach(guest, {
			vaultRoot: this.plugin.vaultRoot,
			onSessionChanged: (nextId) => {
				if (nextId) {
					this.trackedSessionId = nextId;
				}
			},
		});
		void this.adapter.syncTheme({ isDark });

		this.detachEscapeFocus = attachWebEscapeFocus({
			guest,
			container: this.rootContainer,
			isCurrent: () => !this.closing && generation === this.connectionGeneration && this.guest === guest,
		});

		guest.setAttribute("src", url);
	}

	private async handleGuestDisconnect(reason: string): Promise<void> {
		const discovery = await discoverOpencodeService({
			configuredEnvironment: this.plugin.settings.environmentVariables,
		});
		if (this.closing) return;
		if (
			discovery.status === "ready"
			&& this.activeService
			&& (discovery.service.url !== this.activeService.url || discovery.service.password !== this.activeService.password)
		) {
			const currentSession = await this.getCurrentSessionId();
			const generation = ++this.connectionGeneration;
			await this.mountGuest(discovery.service, discovery.statePath, currentSession, generation);
			return;
		}
		this.renderStatusState({
			title: "OpenCode web UI disconnected",
			description: reason,
			actions: [
				{
					label: "Reconnect",
					cta: true,
					onClick: () => { void this.connect(); },
				},
				{
					label: "Open terminal",
					onClick: () => { void this.plugin.activateTerminalView(); },
				},
			],
		});
	}

	private watchServiceState(statePath: string): void {
		this.stopServiceWatcher();
		if (!statePath) return;
		const directory = path.dirname(statePath);
		const fileName = path.basename(statePath);
		try {
			this.serviceWatcher = fs.watch(directory, (_eventType, changed) => {
				if (changed && changed !== fileName) return;
				if (this.serviceWatchTimer !== null) {
					window.clearTimeout(this.serviceWatchTimer);
				}
				this.serviceWatchTimer = window.setTimeout(() => {
					this.serviceWatchTimer = null;
					void this.checkServiceChanged();
				}, 500);
			});
			this.serviceWatcher.on("error", () => {
				this.stopServiceWatcher();
			});
		} catch {
			// Directory may be virtual or inaccessible (e.g. Flatpak host); interval/focus polling still covers it.
		}
	}

	private stopServiceWatcher(): void {
		if (this.serviceWatchTimer !== null) {
			window.clearTimeout(this.serviceWatchTimer);
			this.serviceWatchTimer = null;
		}
		if (this.serviceWatcher) {
			try {
				this.serviceWatcher.close();
			} catch {
				// Ignore close errors.
			}
			this.serviceWatcher = null;
		}
	}

	private async checkServiceChanged(): Promise<void> {
		if (this.closing || !this.activeService) return;
		const current = this.activeService;
		const discovery = await discoverOpencodeService({
			configuredEnvironment: this.plugin.settings.environmentVariables,
		});
		if (this.closing) return;
		if (discovery.status === "ready") {
			if (discovery.service.url !== current.url || discovery.service.password !== current.password) {
				const sessionId = await this.getCurrentSessionId();
				const generation = ++this.connectionGeneration;
				await this.mountGuest(discovery.service, discovery.statePath, sessionId, generation);
			}
			return;
		}
		if (this.activeService === current) {
			this.activeService = null;
			this.renderDiscoveryFailure(discovery);
		}
	}

	private async teardownGuest(): Promise<void> {
		this.detachEscapeFocus?.();
		this.detachEscapeFocus = null;
		await this.adapter.detach();
		if (this.guest) {
			this.guest.remove();
			this.guest = null;
		}
	}
}
