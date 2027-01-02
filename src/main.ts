import { Plugin, FileSystemAdapter, MarkdownView, Notice, Platform, requireApiVersion, addIcon, setIcon, TFile, WorkspaceLeaf } from "obsidian";
import * as path from "node:path";
import { promises as fs } from "node:fs";
import { OpencodePluginSettings, DEFAULT_SETTINGS } from "./settings";
import { releaseMessage, ReleaseNotesModal } from "./releaseNotes";
import { OpencodeSettingTab } from "./settingsTab";
import { OpencodeTerminalView, OPENCODE_TERMINAL_VIEW_TYPE } from "./views/opencodeTerminalView";
import { OpencodeWebView, OPENCODE_WEB_VIEW_TYPE } from "./views/opencodeWebView";
import {
	OpencodeNoteSessionsView,
	OPENCODE_NOTE_SESSIONS_VIEW_TYPE,
	SessionEditNavigationContext,
} from "./views/noteSessionsView";
import {
	NoteSessionAttributionIndex,
	ServiceFirstNoteAttributionSource,
} from "./modules/noteSessionAttribution";
import { OpencodeEditorSuggest } from "./opencodeEditorSuggest";
import { SessionState } from "./modules/sessionState";
import { ViewCoordinator } from "./modules/viewCoordinator";
import { PtySession } from "./modules/ptySession";
import { PtySessionRegistry } from "./modules/ptySessionRegistry";
import { OpencodeActivitySource, OpencodeStatus, OpencodeStatusTracker } from "./modules/opencodeStatus";
import { OpencodeClient } from "./utils/opencode";
import { activeLineReferenceCommand, formatLineReferenceText } from "./modules/activeLineReference";
import { OPENCODE_ICON_ID, OPENCODE_ICON_SVG } from "./icons";
import { copySessionUrl, parseSessionParams, SessionLink } from "./modules/sessionLinks";
import {
	createServiceSessionAndPrompt,
	discoverOpencodeService,
	fetchServiceSessionDirectory,
	reloadOpencodeServiceLocation,
} from "./modules/opencodeService";
import { SessionSwitcher } from "./modules/sessionSwitcher";
import { installCanvasFontTrim } from "./modules/canvasFontTrim";
import { RuneGuiBridge, RuneGuiBridgeStatus, RuneOpenLinkEvent, RuneEditDraftRequestEvent } from "./modules/runeGuiBridge";
import { registerRuneGuiPlugin, unregisterRuneGuiPlugin } from "./modules/runeGuiRegistration";
import { resolveRuneMarkdownLink } from "./modules/runeLinkResolver";
import { RuneDraftNotes } from "./modules/runeDraftNotes";

export default class OpencodePlugin extends Plugin {
	settings: OpencodePluginSettings;
	vaultRoot: string = "";
	vaultConfigDir: string = "";
	private sessionState: SessionState;
	private viewCoordinator: ViewCoordinator;
	private sessionSwitcher: SessionSwitcher;
	private readonly ptySessions = new PtySessionRegistry();
	private statusTracker: OpencodeStatusTracker | null = null;
	private statusSource: OpencodeActivitySource | null = null;
	private statusButton: HTMLButtonElement | null = null;
	private statusBadge: HTMLSpanElement | null = null;
	private noteHistoryButton: HTMLButtonElement | null = null;
	private lastRenderedStatusKind: OpencodeStatus["kind"] = "idle";
	private statusRefreshPending = false;
	private unloading = false;
	private restoreCanvasFontTrim: (() => void) | null = null;
	private noteAttributionIndex: NoteSessionAttributionIndex | null = null;
	private noteAttributionKey = "";
	private runeGuiBridge: RuneGuiBridge | null = null;
	private runeDraftNotes: RuneDraftNotes | null = null;
	lastOpenedEditContext: SessionEditNavigationContext | null = null;

	get pendingPrompt(): string | null {
		return this.sessionState.pendingPrompt;
	}

	set pendingPrompt(value: string | null) {
		this.sessionState.pendingPrompt = value;
	}

	get sessionArgs(): string[] | null {
		return this.sessionState.sessionArgs;
	}

	set sessionArgs(value: string[] | null) {
		this.sessionState.sessionArgs = value;
	}

	get sessionCwd(): string | null {
		return this.sessionState.sessionCwd;
	}

	set sessionCwd(value: string | null) {
		this.sessionState.sessionCwd = value;
	}

	async onload() {
		this.sessionState = new SessionState();
		this.viewCoordinator = new ViewCoordinator(this.app.workspace, {
			terminalViewType: OPENCODE_TERMINAL_VIEW_TYPE,
			webViewType: OPENCODE_WEB_VIEW_TYPE,
			noteSessionsViewType: OPENCODE_NOTE_SESSIONS_VIEW_TYPE,
		});
		this.sessionSwitcher = new SessionSwitcher({
			terminalViewType: OPENCODE_TERMINAL_VIEW_TYPE,
			webViewType: OPENCODE_WEB_VIEW_TYPE,
			getDefaultWorkingDirectory: () => this.settings.defaultWorkingDirectory || this.vaultRoot,
			getConfiguredNewSessionArgs: () => this.settings.newSessionArgs,
			checkCliGeneration: async () => {
				const cwd = this.settings.defaultWorkingDirectory || this.vaultRoot;
				const client = new OpencodeClient(this.settings.opencodePath || "opencode", cwd, this.settings.environmentVariables);
				return (await client.checkCompatibility()).generation;
			},
			discoverService: () => discoverOpencodeService({
				configuredEnvironment: this.settings.environmentVariables,
			}),
			resolveSessionDirectory: async (sessionId) => {
				const discovery = await discoverOpencodeService({
					configuredEnvironment: this.settings.environmentVariables,
				});
				if (discovery.status === "ready") {
					const fromService = await fetchServiceSessionDirectory(discovery.service, sessionId);
					if (fromService) return fromService;
				}
				return this.settings.defaultWorkingDirectory || this.vaultRoot;
			},
			seedTerminalSession: (session) => {
				if (session) {
					this.sessionState.setOpenSession(session.id, session.directory);
				} else {
					this.sessionState.sessionArgs = null;
					this.sessionState.sessionCwd = null;
				}
			},
			notice: (message) => { new Notice(message); },
		});

		const freshInstall = await this.loadSettings();
		if (this.app.vault.adapter instanceof FileSystemAdapter) {
			this.vaultRoot = this.app.vault.adapter.getBasePath();
		} else {
			this.vaultRoot = "/";
		}
		this.vaultConfigDir = this.app.vault.configDir;
		this.runeDraftNotes = new RuneDraftNotes(this.app);
		this.registerEvent(this.app.workspace.on("layout-change", () => {
			this.runeDraftNotes?.syncHeaderActions();
		}));
		this.setupStatusBar();
		if (this.settings.enableRuneGuiPlugin) {
			void this.syncRuneGuiPluginState();
		}

		// xterm's canvas/WebGL renderers build non-italic font strings that start
		// with whitespace; some Electron builds reject them and fall back to
		// 10px sans-serif. Install the guard after the settings load and before
		// any terminal view can be created.
		this.restoreCanvasFontTrim = installCanvasFontTrim();
		this.register(() => {
			this.restoreCanvasFontTrim?.();
			this.restoreCanvasFontTrim = null;
		});

		this.registerView(
			OPENCODE_TERMINAL_VIEW_TYPE,
			(leaf) => new OpencodeTerminalView(leaf, this)
		);

		this.registerView(
			OPENCODE_WEB_VIEW_TYPE,
			(leaf) => new OpencodeWebView(leaf, this)
		);

		this.registerView(
			OPENCODE_NOTE_SESSIONS_VIEW_TYPE,
			(leaf) => new OpencodeNoteSessionsView(leaf, this)
		);

		this.registerEvent(this.app.workspace.on("active-leaf-change", (leaf) => {
			if (!leaf) return;
			const type = leaf.view.getViewType();
			if (type === OPENCODE_TERMINAL_VIEW_TYPE) {
				this.viewCoordinator.noteSurfaceFocused("terminal");
			} else if (type === OPENCODE_WEB_VIEW_TYPE) {
				this.viewCoordinator.noteSurfaceFocused("web");
			}
		}));

		addIcon(OPENCODE_ICON_ID, OPENCODE_ICON_SVG);
		this.addRibbonIcon(OPENCODE_ICON_ID, "Opencode terminal", (_evt: MouseEvent) => {
			void this.activatePreferredView();
		});

		this.addCommand({
			id: "open-terminal",
			name: "Open terminal",
			callback: () => { void this.activateTerminalView(); },
		});

		this.addCommand({
			id: "open-web-ui",
			name: "Open web UI",
			callback: () => { void this.activateWebView(); },
		});

		this.addCommand({
			id: "switch-surface",
			name: "Switch between terminal and web UI",
			checkCallback: (checking) => {
				const target = this.findSwitchTargetLeaf();
				if (!target) return false;
				if (!checking) {
					void this.switchSurface(target);
				}
				return true;
			},
		});

		this.addCommand({
			id: "toggle-terminal-sidebar",
			name: "Toggle in sidebar",
			callback: () => { void this.toggleTerminalSidebar(); },
		});

		this.addCommand({
			id: "open-note-sessions",
			name: "Show sessions that changed this note",
			callback: () => { void this.activateNoteSessionsView(); },
		});

		this.addCommand({
			id: "toggle-terminal-tab-maximize",
			name: "Toggle terminal tab maximize",
			checkCallback: (checking) => {
				const views = this.app.workspace.getLeavesOfType(OPENCODE_TERMINAL_VIEW_TYPE)
					.map((leaf) => leaf.view)
					.filter((view): view is OpencodeTerminalView => view instanceof OpencodeTerminalView);
				const view = views.find((view) => view.isMaximized)
					?? this.app.workspace.getActiveViewOfType(OpencodeTerminalView)
					?? views[0];
				if (!view) return false;
				if (!checking) {
					void this.app.workspace.revealLeaf(view.leaf).then(() => view.toggleMaximize());
				}
				return true;
			},
		});

		this.addCommand({
			id: "new-session",
			name: "New session",
			callback: () => { void this.newSession(); },
		});

		this.addCommand({
			id: "copy-session-link",
			name: "Copy session link",
			callback: () => { void this.copyCurrentSessionLink(); },
		});
		this.registerObsidianProtocolHandler("opencode", (params) => {
			// Cold protocol launches can arrive before the workspace layout is ready.
			this.app.workspace.onLayoutReady(() => { void this.openSessionLink(params); });
		});

		this.addCommand({
			id: "continue-last-session",
			name: "Continue last session",
			callback: () => { void this.continueLastSession(); },
		});

		this.addCommand({
			id: "close-terminal",
			name: "Close terminal",
			checkCallback: (checking) => {
				const hasTerminal = this.app.workspace.getLeavesOfType(OPENCODE_TERMINAL_VIEW_TYPE).length > 0;
				if (hasTerminal && !checking) void this.viewCoordinator.closeTerminal();
				return hasTerminal;
			},
		});

		this.addCommand({
			id: "restart-terminal",
			name: "Restart terminal (reset size)",
			callback: () => { void this.openOrRestartTerminal(); },
		});

		this.addCommand({
			id: "edit-draft-in-obsidian",
			name: "Edit composer draft in Obsidian",
			checkCallback: (checking) => {
				const webView = this.findActiveOrSoleWebView();
				const ready = Boolean(webView && this.runeGuiBridge?.isConnected());
				if (!ready) return false;
				if (!checking && webView) {
					void this.editRuneDraftInObsidian(webView);
				}
				return true;
			},
		});

		this.addCommand({
			id: "return-draft",
			name: "Return draft",
			editorCheckCallback: (checking, _editor, view) => {
				const file = view.file;
				if (!file || !(view instanceof MarkdownView) || !this.runeDraftNotes?.has(file)) return false;
				if (!checking) {
					void this.runeDraftNotes.returnDraft(view);
				}
				return true;
			},
		});

		this.addCommand({
			id: "cancel-draft",
			name: "Cancel draft editing",
			editorCheckCallback: (checking, _editor, view) => {
				const file = view.file;
				if (!file || !(view instanceof MarkdownView) || !this.runeDraftNotes?.has(file)) return false;
				if (!checking) {
					void this.runeDraftNotes.cancelDraft(view);
				}
				return true;
			},
		});

		this.addCommand(activeLineReferenceCommand({
			findTerminal: () => {
				const view = this.app.workspace.getLeavesOfType(OPENCODE_TERMINAL_VIEW_TYPE)[0]?.view;
				return view instanceof OpencodeTerminalView ? view : null;
			},
			revealTerminal: () => this.activateTerminalView(),
			notice: (message) => { new Notice(message); },
			isWebTargetPreferred: () => this.isWebTargetPreferredForSharedCommand(),
			revealWeb: () => this.activateWebView(),
			deliverToWeb: async (reference) => {
				const view = this.app.workspace.getLeavesOfType(OPENCODE_WEB_VIEW_TYPE)[0]?.view;
				if (!(view instanceof OpencodeWebView)) return false;
				const attached = await view.insertFileReference(reference);
				if (attached) return true;
				return view.insertComposerText(` ${formatLineReferenceText(reference)} `);
			},
			copyToClipboard: (text) => navigator.clipboard.writeText(text),
		}));

		this.addSettingTab(new OpencodeSettingTab(this.app, this));

		this.registerEditorSuggest(new OpencodeEditorSuggest(this));

		this.app.workspace.onLayoutReady(() => {
			if (this.unloading || !this.settings.showReleaseNotes) return;
			const version = this.manifest.version;
			const message = releaseMessage(version, this.settings.previousRelease, freshInstall);
			if (!message) return;
			const modal = new ReleaseNotesModal(this.app, message, () => {
				if (this.unloading) return;
				this.settings.previousRelease = version;
				void this.saveSettings().catch(() => new Notice("Could not save the release notes preference."));
			});
			this.register(() => modal.close());
			modal.open();
		});
	}

	async loadSettings() {
		const data = (await this.loadData()) as Partial<OpencodePluginSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data ?? {});
		return data == null;
	}

	async saveSettings() {
		for (const leaf of this.app.workspace.getLeavesOfType(OPENCODE_TERMINAL_VIEW_TYPE)) {
			if (leaf.view instanceof OpencodeTerminalView) {
				leaf.view.setShiftEnterNewline(this.settings.shiftEnterNewline);
			}
		}
		await this.saveData(this.settings);
	}

	openSettings(): void {
		const settings = (this.app as typeof this.app & {
			setting?: { open(): void; openTabById(id: string): void };
		}).setting;
		settings?.open();
		settings?.openTabById(this.manifest.id);
	}

	createPtySession(): PtySession {
		return this.ptySessions.register(new PtySession());
	}

	async closePtySession(session: PtySession): Promise<void> {
		await this.ptySessions.close(session);
	}

	onunload(): void {
		this.unloading = true;
		this.restoreCanvasFontTrim?.();
		this.restoreCanvasFontTrim = null;
		this.noteAttributionIndex?.dispose();
		this.noteAttributionIndex = null;
		this.noteAttributionKey = "";
		this.runeDraftNotes?.dispose();
		this.runeDraftNotes = null;
		const bridge = this.runeGuiBridge;
		this.runeGuiBridge = null;
		if (bridge) {
			void bridge.stop().catch((error) => {
				console.debug("Unable to stop Rune GUI bridge cleanly during unload", error);
			});
		}
		for (const leaf of this.app.workspace.getLeavesOfType(OPENCODE_TERMINAL_VIEW_TYPE)) {
			if (leaf.view instanceof OpencodeTerminalView) void leaf.view.stopSessionTracking();
		}
		void this.ptySessions.closeAll().catch((error) => {
			console.error("Unable to stop every OpenCode PTY during plugin unload", error);
		});
	}

	private setupStatusBar(): void {
		if (!Platform.isDesktopApp) return;

		const item = this.addStatusBarItem();
		item.addClass("opencode-status-bar-item");
		this.statusButton = item.createEl("button", {
			cls: ["opencode-status", "clickable-icon", "is-idle"],
			attr: { type: "button" },
		});
		const icon = this.statusButton.createSpan({ cls: "opencode-status-icon", attr: { "aria-hidden": "true" } });
		setIcon(icon, "terminal");
		this.statusBadge = this.statusButton.createSpan({
			cls: "opencode-status-badge",
			attr: { "aria-hidden": "true" },
		});
		this.registerDomEvent(this.statusButton, "click", () => { void this.activateMostRecentOrPreferredView(); });

		this.noteHistoryButton = item.createEl("button", {
			cls: ["opencode-note-history-button", "clickable-icon"],
			attr: {
				type: "button",
				"aria-label": "Sessions that changed this note",
				title: "Sessions that changed this note",
			},
		});
		const historyIcon = this.noteHistoryButton.createSpan({
			cls: "opencode-status-icon",
			attr: { "aria-hidden": "true" },
		});
		setIcon(historyIcon, "history");
		this.registerDomEvent(this.noteHistoryButton, "click", () => {
			void this.activateNoteSessionsView();
		});

		this.statusTracker = new OpencodeStatusTracker();
		this.updateStatusActiveFile(this.app.workspace.getActiveFile());
		this.registerEvent(this.app.workspace.on("file-open", (file) => this.updateStatusActiveFile(file)));

		void this.startStatusTracking();
	}

	private async startStatusTracking(): Promise<void> {
		const client = new OpencodeClient(
			this.settings.opencodePath || "opencode",
			this.vaultRoot,
			this.settings.environmentVariables,
		);
		try {
			const compatibility = await client.checkCompatibility();
			if (this.unloading || compatibility.generation === "stable") return;
			this.statusSource = new OpencodeActivitySource(client, this.vaultRoot);
			await this.refreshStatus();
			if (this.unloading) return;
			this.registerInterval(window.setInterval(() => { void this.refreshStatus(); }, 1_500));
		} catch (error) {
			console.debug("OpenCode status tracking is unavailable", error);
		}
	}

	private async refreshStatus(): Promise<void> {
		if (!this.statusSource || !this.statusTracker || this.statusRefreshPending) return;
		this.statusRefreshPending = true;
		try {
			this.statusTracker.updateSessions(await this.statusSource.read());
			this.renderStatus(this.statusTracker.status);
		} catch (error) {
			console.debug("Unable to refresh OpenCode status", error);
		} finally {
			this.statusRefreshPending = false;
		}
	}

	private updateStatusActiveFile(file: TFile | null): void {
		if (!this.statusTracker) return;
		this.statusTracker.updateActiveFile(file ? path.join(this.vaultRoot, file.path) : null);
		this.renderStatus(this.statusTracker.status);
	}

	private renderStatus(status: OpencodeStatus): void {
		if (!this.statusButton || !this.statusBadge) return;
		const previousKind = this.lastRenderedStatusKind;
		this.lastRenderedStatusKind = status.kind;
		this.statusButton.removeClass("is-idle", "is-running", "is-touched");
		this.statusButton.addClass(`is-${status.kind}`);
		this.statusButton.setAttribute("aria-label", status.tooltip);
		this.statusButton.setAttribute("title", status.tooltip);
		this.statusBadge.setText(status.kind === "touched" ? "!" : "");
		this.noteHistoryButton?.toggleClass("is-touched", status.kind === "touched");
		if (status.kind === "touched" && previousKind !== "touched") {
			const activePath = this.app.workspace.getActiveFile()?.path ?? null;
			for (const leaf of this.app.workspace.getLeavesOfType(OPENCODE_NOTE_SESSIONS_VIEW_TYPE)) {
				if (leaf.view instanceof OpencodeNoteSessionsView) {
					leaf.view.notifyNoteActivity(activePath);
				}
			}
		}
	}

	async activateTerminalView() {
		await this.viewCoordinator.activateTerminalView();
	}

	async activateWebView(options: { sessionId?: string | null; directory?: string | null } = {}) {
		await this.viewCoordinator.activateWebView(options);
	}

	async activatePreferredView() {
		if (this.viewCoordinator.getPreferredSurface(this.settings.defaultView) === "web") {
			await this.activateWebView();
			return;
		}
		await this.activateTerminalView();
	}

	private async activateMostRecentOrPreferredView() {
		const lastFocused = this.viewCoordinator.getLastFocusedSurface();
		const hasWeb = this.app.workspace.getLeavesOfType(OPENCODE_WEB_VIEW_TYPE).length > 0;
		const hasTerminal = this.app.workspace.getLeavesOfType(OPENCODE_TERMINAL_VIEW_TYPE).length > 0;
		if (lastFocused === "web" && hasWeb) {
			await this.activateWebView();
			return;
		}
		if (lastFocused === "terminal" && hasTerminal) {
			await this.activateTerminalView();
			return;
		}
		if (hasWeb && !hasTerminal) {
			await this.activateWebView();
			return;
		}
		await this.activatePreferredView();
	}

	async reconnectWebViews(): Promise<void> {
		for (const leaf of this.app.workspace.getLeavesOfType(OPENCODE_WEB_VIEW_TYPE)) {
			if (leaf.view instanceof OpencodeWebView) {
				await leaf.view.reconnect();
			}
		}
	}

	createNoteAttributionIndex(): NoteSessionAttributionIndex {
		const cwd = this.settings.defaultWorkingDirectory || this.vaultRoot;
		const opencodePath = this.settings.opencodePath || "opencode";
		const nextKey = JSON.stringify({
			path: opencodePath,
			cwd,
			vaultRoot: this.vaultRoot,
			env: this.settings.environmentVariables,
		});
		if (!this.noteAttributionIndex || this.noteAttributionKey !== nextKey) {
			this.noteAttributionIndex?.dispose();
			this.noteAttributionKey = nextKey;
			const client = new OpencodeClient(opencodePath, cwd, this.settings.environmentVariables);
			const source = new ServiceFirstNoteAttributionSource({
				opencodePath,
				cwd,
				environmentVariables: this.settings.environmentVariables,
				fallback: client,
			});
			this.noteAttributionIndex = new NoteSessionAttributionIndex({
				source,
				vaultRoot: this.vaultRoot,
			});
		}
		return this.noteAttributionIndex;
	}

	async activateNoteSessionsView() {
		await this.viewCoordinator.activateNoteSessionsView();
	}

	async openSessionFromNoteHistory(context: SessionEditNavigationContext): Promise<void> {
		this.lastOpenedEditContext = context;
		const preferredSurface = this.viewCoordinator.getPreferredSurface(this.settings.defaultView);
		let openedInWeb = false;
		if (preferredSurface === "web") {
			const hasWebLeaf = this.app.workspace.getLeavesOfType(OPENCODE_WEB_VIEW_TYPE).length > 0;
			if (hasWebLeaf) {
				await this.openWebWithSession(context.sessionId, context.directory);
				openedInWeb = true;
			} else {
				const discovery = await discoverOpencodeService({
					configuredEnvironment: this.settings.environmentVariables,
				});
				if (discovery.status === "ready") {
					await this.openWebWithSession(context.sessionId, context.directory);
					openedInWeb = true;
				}
			}
		}
		if (!openedInWeb) {
			await this.openTerminalWithSession(context.sessionId, context.directory);
		}
		const targetRef = context.messageId
			? `${context.toolName} · ${context.messageId}`
			: context.toolName;
		new Notice(`Opened session (${targetRef}).`);
	}

	async toggleTerminalSidebar() {
		await this.viewCoordinator.toggleTerminalSidebar(
			this.viewCoordinator.getPreferredSurface(this.settings.defaultView)
		);
	}

	async newSession() {
		const prompt = this.sessionState.pendingPrompt;
		if (this.viewCoordinator.getPreferredSurface(this.settings.defaultView) === "web") {
			if (prompt) {
				const sentToWeb = await this.trySendPromptToWebUi(prompt);
				if (sentToWeb) {
					this.sessionState.pendingPrompt = null;
					return;
				}
			} else {
				const discovery = await discoverOpencodeService({
					configuredEnvironment: this.settings.environmentVariables,
				});
				if (discovery.status === "ready") {
					await this.activateWebView({ sessionId: null, directory: this.settings.defaultWorkingDirectory || this.vaultRoot });
					return;
				}
			}
		}
		this.sessionState.setNewSession();
		await this.openOrRestartTerminal();
	}

	async submitPromptFromSuggest(prompt: string): Promise<void> {
		if (this.isWebTargetPreferredForSharedCommand() || this.viewCoordinator.getPreferredSurface(this.settings.defaultView) === "web") {
			const sentToWeb = await this.trySendPromptToWebUi(prompt);
			if (sentToWeb) return;
		}
		this.pendingPrompt = prompt;
		this.sessionState.setNewSession();
		await this.openOrRestartTerminal();
	}

	private async trySendPromptToWebUi(prompt: string): Promise<boolean> {
		const discovery = await discoverOpencodeService({
			configuredEnvironment: this.settings.environmentVariables,
		});
		if (discovery.status !== "ready") return false;
		const directory = this.settings.defaultWorkingDirectory || this.vaultRoot;
		try {
			const sessionId = await createServiceSessionAndPrompt(discovery.service, {
				directory,
				prompt,
			});
			await this.activateWebView({ sessionId, directory });
			return true;
		} catch (error) {
			console.debug("Unable to send prompt to OpenCode web UI service", error);
			return false;
		}
	}

	async continueLastSession() {
		this.sessionState.setContinueLastSession();
		await this.openOrRestartTerminal();
	}

	async openTerminalWithSession(sessionId: string, directory: string) {
		this.sessionState.setOpenSession(sessionId, directory);
		await this.openOrRestartTerminal();
	}

	async openWebWithSession(sessionId: string, directory: string) {
		await this.activateWebView({ sessionId, directory });
	}

	async copySessionLink(session: SessionLink): Promise<void> {
		await copySessionUrl(this.app.vault.getName(), session,
			(url) => navigator.clipboard.writeText(url), (message) => { new Notice(message); });
	}

	async copyCurrentSessionLink(): Promise<void> {
		const activeTerminal = this.app.workspace.getActiveViewOfType(OpencodeTerminalView);
		const activeWeb = this.app.workspace.getActiveViewOfType(OpencodeWebView);
		let session: SessionLink | null = null;
		if (activeWeb) {
			session = await activeWeb.getCurrentSession();
		} else if (activeTerminal) {
			session = await activeTerminal.getCurrentSession();
		} else {
			const terminalViews = this.app.workspace.getLeavesOfType(OPENCODE_TERMINAL_VIEW_TYPE)
				.map((leaf) => leaf.view).filter((view): view is OpencodeTerminalView => view instanceof OpencodeTerminalView);
			const webViews = this.app.workspace.getLeavesOfType(OPENCODE_WEB_VIEW_TYPE)
				.map((leaf) => leaf.view).filter((view): view is OpencodeWebView => view instanceof OpencodeWebView);
			const total = terminalViews.length + webViews.length;
			if (total === 1) {
				session = webViews[0]
					? await webViews[0].getCurrentSession()
					: await terminalViews[0].getCurrentSession();
			} else if (this.viewCoordinator.getLastFocusedSurface() === "web" && webViews.length === 1) {
				session = await webViews[0].getCurrentSession();
			} else if (this.viewCoordinator.getLastFocusedSurface() === "terminal" && terminalViews.length === 1) {
				session = await terminalViews[0].getCurrentSession();
			}
		}
		if (!session) {
			new Notice("No opened session could be identified. Open a session in an opencode v2 terminal or web UI first.");
			return;
		}
		await this.copySessionLink(session);
	}

	async openSessionLink(params: Record<string, string>): Promise<void> {
		try {
			const session = parseSessionParams(params, this.app.vault.getName());
			const directory = await fs.stat(session.directory).catch(() => null);
			if (!directory?.isDirectory()) throw new Error("The session's working directory is unavailable on this machine.");
			const client = new OpencodeClient(this.settings.opencodePath, session.directory, this.settings.environmentVariables);
			const compatibility = await client.checkCompatibility();
			await client.requireSession(session.id, compatibility.generation);
			if (this.unloading) return;
			if (
				compatibility.generation === "v2"
				&& this.viewCoordinator.getPreferredSurface(this.settings.defaultView) === "web"
			) {
				const discovery = await discoverOpencodeService({
					configuredEnvironment: this.settings.environmentVariables,
				});
				if (discovery.status === "ready") {
					await this.openWebWithSession(session.id, session.directory);
					return;
				}
			}
			await this.openTerminalWithSession(session.id, session.directory);
		} catch (error) {
			new Notice(`Unable to open session link: ${error instanceof Error ? error.message : "session unavailable"}`);
		}
	}

	private findSwitchTargetLeaf(): WorkspaceLeaf | null {
		const activeTerminal = this.app.workspace.getActiveViewOfType(OpencodeTerminalView);
		if (activeTerminal) return activeTerminal.leaf;
		const activeWeb = this.app.workspace.getActiveViewOfType(OpencodeWebView);
		if (activeWeb) return activeWeb.leaf;

		const terminalLeaves = this.app.workspace.getLeavesOfType(OPENCODE_TERMINAL_VIEW_TYPE);
		const webLeaves = this.app.workspace.getLeavesOfType(OPENCODE_WEB_VIEW_TYPE);
		const lastFocused = this.viewCoordinator.getLastFocusedSurface();
		if (lastFocused === "web" && webLeaves.length > 0) return webLeaves[0];
		if (lastFocused === "terminal" && terminalLeaves.length > 0) return terminalLeaves[0];
		if (terminalLeaves.length + webLeaves.length === 1) {
			return terminalLeaves[0] ?? webLeaves[0] ?? null;
		}
		return terminalLeaves[0] ?? webLeaves[0] ?? null;
	}

	private async switchSurface(leaf: WorkspaceLeaf): Promise<boolean> {
		if (leaf.view instanceof OpencodeTerminalView) {
			return this.sessionSwitcher.switchTerminalToWeb(leaf, leaf.view);
		}
		if (leaf.view instanceof OpencodeWebView) {
			return this.sessionSwitcher.switchWebToTerminal(leaf, leaf.view);
		}
		return false;
	}

	private isWebTargetPreferredForSharedCommand(): boolean {
		const webLeaves = this.app.workspace.getLeavesOfType(OPENCODE_WEB_VIEW_TYPE);
		if (webLeaves.length === 0) return false;
		const terminalLeaves = this.app.workspace.getLeavesOfType(OPENCODE_TERMINAL_VIEW_TYPE);
		if (terminalLeaves.length === 0) return true;
		return this.viewCoordinator.getLastFocusedSurface() === "web";
	}

	getRuneGuiBridge(): RuneGuiBridge | null {
		return this.runeGuiBridge;
	}

	getRuneGuiBridgeStatus(): { status: RuneGuiBridgeStatus; port: number; pluginVersion: string | null } {
		if (!this.runeGuiBridge) {
			return { status: "stopped", port: 0, pluginVersion: null };
		}
		return {
			status: this.runeGuiBridge.getStatus(),
			port: this.runeGuiBridge.getPort(),
			pluginVersion: this.runeGuiBridge.getPluginVersion(),
		};
	}

	setRuneGuiBridgeAllowedOrigin(serviceUrl: string | null): void {
		this.runeGuiBridge?.setAllowedOrigin(serviceUrl);
	}

	async syncRuneGuiPluginState(options: { reconnectWebViews?: boolean } = {}): Promise<void> {
		const registrationOptions = {
			vaultRoot: this.vaultRoot,
			vaultConfigDir: this.vaultConfigDir,
			pluginId: this.manifest.id,
		};
		if (!this.settings.enableRuneGuiPlugin) {
			const existing = this.runeGuiBridge;
			this.runeGuiBridge = null;
			if (existing) {
				await existing.stop();
			}
			try {
				const removed = unregisterRuneGuiPlugin(registrationOptions);
				if (removed) {
					const discovery = await discoverOpencodeService({
						configuredEnvironment: this.settings.environmentVariables,
					});
					if (discovery.status === "ready") {
						await reloadOpencodeServiceLocation(discovery.service);
					}
				}
			} catch (error) {
				new Notice(`Could not update .opencode/opencode.json: ${error instanceof Error ? error.message : String(error)}`);
			}
			if (options.reconnectWebViews) {
				await this.reconnectWebViews();
			}
			return;
		}

		if (!this.runeGuiBridge) {
			this.runeGuiBridge = new RuneGuiBridge({
				onOpenLink: (event) => this.handleRuneOpenLink(event),
				onEditDraftRequested: (event) => this.handleRuneEditDraftRequest(event),
			});
		}

		try {
			const { port, token } = await this.runeGuiBridge.start();
			const discovery = await discoverOpencodeService({
				configuredEnvironment: this.settings.environmentVariables,
			});
			if (discovery.status === "ready") {
				this.runeGuiBridge.setAllowedOrigin(discovery.service.url);
			}
			const result = registerRuneGuiPlugin(registrationOptions, { bridgePort: port, token });
			if (discovery.status === "ready" && (result.configUpdated || result.filesUpdated)) {
				await reloadOpencodeServiceLocation(discovery.service);
			}
			if (options.reconnectWebViews) {
				await this.reconnectWebViews();
			}
		} catch (error) {
			new Notice(`Could not enable Rune GUI plugin: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async editRuneDraftInObsidian(targetView?: OpencodeWebView | null, initialText?: string): Promise<void> {
		if (!this.runeDraftNotes) return;
		const view = targetView ?? this.findActiveOrSoleWebView();
		if (!view) {
			new Notice("Open an opencode web UI tab first.");
			return;
		}
		if (!this.settings.enableRuneGuiPlugin) {
			new Notice("Enable the rune GUI plugin in settings -> opencode to edit drafts in Obsidian.");
			return;
		}
		const origin = view.createDraftOrigin();
		if (!origin) {
			new Notice("Rune GUI plugin is not connected yet. Approve the plugin prompt in rune or reconnect.");
			return;
		}
		try {
			await this.runeDraftNotes.openDraft(origin, initialText);
		} catch (error) {
			new Notice(`Could not open OpenCode draft: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private findActiveOrSoleWebView(): OpencodeWebView | null {
		const active = this.app.workspace.getActiveViewOfType(OpencodeWebView);
		if (active) return active;
		const leaves = this.app.workspace.getLeavesOfType(OPENCODE_WEB_VIEW_TYPE);
		const first = leaves[0]?.view;
		return first instanceof OpencodeWebView ? first : null;
	}

	private async handleRuneOpenLink(event: RuneOpenLinkEvent): Promise<void> {
		const resolved = resolveRuneMarkdownLink({
			href: event.href,
			vaultRoot: this.vaultRoot,
			base: event.base,
			directory: event.directory,
			allowExternalNotes: requireApiVersion("1.14.2"),
			hasVaultNote: (vaultPath) => Boolean(this.app.vault.getFileByPath(vaultPath)?.extension.toLowerCase() === "md"),
		});
		if (!resolved) {
			new Notice(`Could not open Markdown link in Obsidian: ${event.href}`);
			return;
		}
		const file = this.app.vault.getFileByPath(resolved.external ? `file:${resolved.path}` : resolved.path);
		if (!file) {
			new Notice(`Could not find note in Obsidian: ${resolved.path}`);
			return;
		}
		const leaf = this.app.workspace.getLeaf("tab");
		await leaf.openFile(file, {
			active: !event.background,
			state: resolved.line ? { mode: "source" } : undefined,
		});
		if (resolved.line && leaf.view instanceof MarkdownView) {
			const editor = leaf.view.editor;
			const line = Math.max(0, Math.min(resolved.line - 1, editor.lineCount() - 1));
			const ch = Math.max(0, Math.min((resolved.column ?? 1) - 1, editor.getLine(line).length));
			editor.setCursor({ line, ch });
			editor.scrollIntoView({ from: { line, ch }, to: { line, ch } }, true);
		} else if (resolved.heading && leaf.view instanceof MarkdownView) {
			await this.app.workspace.openLinkText(`${resolved.path}#${resolved.heading}`, "", false);
		}
	}

	private async handleRuneEditDraftRequest(event: RuneEditDraftRequestEvent): Promise<void> {
		const view = this.findActiveOrSoleWebView();
		await this.editRuneDraftInObsidian(view, event.text);
	}

	private async openOrRestartTerminal() {
		await this.viewCoordinator.openOrRestartTerminal(async () => {
			const leaf = this.app.workspace.getLeavesOfType(OPENCODE_TERMINAL_VIEW_TYPE)[0];
			if (leaf?.view instanceof OpencodeTerminalView) {
				await leaf.view.restartPty();
			}
		});
	}
}
