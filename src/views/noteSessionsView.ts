import { Component, ItemView, moment as obsidianMoment, setIcon, TAbstractFile, TFile, WorkspaceLeaf } from "obsidian";
import {
	NoteAttributionProgress,
	NoteAttributionResult,
	NoteSessionAttributionIndex,
	NoteSessionEdit,
	NoteSessionEntry,
	ServiceFirstNoteAttributionSource,
} from "../modules/noteSessionAttribution";
import { OpencodeClient } from "../utils/opencode";
import type { EnvironmentVariables } from "../utils/environment";

const moment: (input: number) => { format: (fmt: string) => string } = obsidianMoment;

export const OPENCODE_NOTE_SESSIONS_VIEW_TYPE = "opencode-note-sessions";

export interface SessionEditNavigationContext {
	sessionId: string;
	directory: string;
	filePath: string;
	messageId: string;
	toolCallId: string | null;
	toolName: string;
	timestamp: number;
}

export interface NoteSessionsPluginHost {
	readonly vaultRoot: string;
	readonly settings: {
		opencodePath: string;
		defaultWorkingDirectory: string;
		environmentVariables: EnvironmentVariables;
	};
	openSettings(): void;
	openSessionFromNoteHistory(context: SessionEditNavigationContext): Promise<void>;
	createNoteAttributionIndex?: () => NoteSessionAttributionIndex;
}

function formatEditTimestamp(timestamp: number): string {
	return moment(timestamp).format("YYYY-MM-DD HH:mm");
}

function formatTimeRange(entry: NoteSessionEntry): string {
	const latest = formatEditTimestamp(entry.latestEditAt);
	if (entry.edits.length <= 1) return latest;
	const earliest = formatEditTimestamp(entry.earliestEditAt);
	if (earliest === latest) {
		return `${latest} · ${entry.edits.length} edits`;
	}
	return `${latest} · ${entry.edits.length} edits (since ${earliest})`;
}

function shortIdentifier(value: string, maxLength = 16): string {
	if (value.length <= maxLength) return value;
	return `${value.slice(0, maxLength - 1)}…`;
}

function formatContextReference(edit: NoteSessionEdit): string {
	const parts = [edit.toolName];
	if (edit.messageId) {
		parts.push(shortIdentifier(edit.messageId));
	}
	return parts.join(" · ");
}

function renderDiffPreview(container: HTMLElement, preview: string, truncated: boolean): void {
	const block = container.createDiv({ cls: "opencode-note-session-diff" });
	for (const line of preview.split("\n")) {
		let lineClass = "opencode-note-session-diff-line";
		if (line.startsWith("@@")) {
			lineClass += " is-hunk";
		} else if (line.startsWith("+")) {
			lineClass += " is-added";
		} else if (line.startsWith("-")) {
			lineClass += " is-deleted";
		} else {
			lineClass += " is-context";
		}
		block.createDiv({ cls: lineClass, text: line });
	}
	if (truncated) {
		block.createDiv({ cls: "opencode-note-session-diff-truncated", text: "Preview truncated" });
	}
}

export class OpencodeNoteSessionsView extends ItemView {
	private activeNotePath: string | null = null;
	private noteLabelEl: HTMLElement | null = null;
	private bodyEl: HTMLElement | null = null;
	private renderScope: Component | null = null;
	private attributionIndex: NoteSessionAttributionIndex | null = null;
	private indexKey = "";
	private loadGeneration = 0;
	private lastResult: NoteAttributionResult | null = null;
	private closed = false;

	constructor(leaf: WorkspaceLeaf, private readonly plugin: NoteSessionsPluginHost) {
		super(leaf);
	}

	getViewType(): string {
		return OPENCODE_NOTE_SESSIONS_VIEW_TYPE;
	}

	getDisplayText(): string {
		return "Note sessions";
	}

	getIcon(): string {
		return "history";
	}

	getActiveNotePath(): string | null {
		return this.activeNotePath;
	}

	getLastResult(): NoteAttributionResult | null {
		return this.lastResult;
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		const container = this.containerEl.children[1] as HTMLElement;
		container.empty();
		container.addClass("opencode-note-sessions-container");

		const header = container.createDiv({ cls: "opencode-note-sessions-header" });
		const titleGroup = header.createDiv({ cls: "opencode-note-sessions-title-group" });
		titleGroup.createEl("h3", { text: "Note sessions" });
		this.noteLabelEl = titleGroup.createDiv({ cls: "opencode-note-sessions-note-path" });

		const actions = header.createDiv({ cls: "opencode-note-sessions-actions" });
		const refreshBtn = actions.createEl("button", {
			cls: "clickable-icon",
			attr: {
				type: "button",
				"aria-label": "Refresh note sessions",
				title: "Refresh note sessions",
			},
		});
		setIcon(refreshBtn, "refresh-cw");
		this.registerDomEvent(refreshBtn, "click", () => {
			void this.refresh(true);
		});

		this.bodyEl = container.createDiv({ cls: "opencode-note-sessions-body" });

		this.registerEvent(this.app.workspace.on("file-open", (file) => {
			void this.syncActiveFile(file);
		}));
		this.registerEvent(this.app.workspace.on("active-leaf-change", () => {
			void this.syncActiveFile(this.app.workspace.getActiveFile());
		}));
		this.registerEvent(this.app.vault.on("rename", (file: TAbstractFile, oldPath: string) => {
			if (this.activeNotePath === oldPath && file instanceof TFile) {
				this.activeNotePath = file.path;
				this.updateHeaderNotePath(file.path);
				void this.loadNoteSessions(file.path, false);
			}
		}));

		const initialFile = this.app.workspace.getActiveFile();
		this.activeNotePath = initialFile?.path ?? null;
		this.updateHeaderNotePath(this.activeNotePath);
		await this.loadNoteSessions(this.activeNotePath, false);
	}

	async onClose(): Promise<void> {
		this.closed = true;
		this.loadGeneration += 1;
		this.resetRenderScope();
		this.noteLabelEl = null;
		this.bodyEl = null;
		if (!this.plugin.createNoteAttributionIndex) {
			this.attributionIndex?.dispose();
			this.attributionIndex = null;
		}
	}

	private resetRenderScope(): Component {
		if (this.renderScope) {
			this.removeChild(this.renderScope);
			this.renderScope = null;
		}
		const scope = new Component();
		this.renderScope = scope;
		this.addChild(scope);
		return scope;
	}

	async refresh(forceRefresh = true): Promise<void> {
		const activeFile = this.app.workspace.getActiveFile();
		this.activeNotePath = activeFile?.path ?? null;
		this.updateHeaderNotePath(this.activeNotePath);
		await this.loadNoteSessions(this.activeNotePath, forceRefresh);
	}

	notifyNoteActivity(filePath?: string | null): void {
		if (this.closed || !this.activeNotePath) return;
		if (filePath && filePath !== this.activeNotePath) return;
		// Keep cached unchanged sessions; session fingerprints re-scan only updated sessions.
		void this.loadNoteSessions(this.activeNotePath, false);
	}

	private async syncActiveFile(file: TFile | null): Promise<void> {
		const nextPath = file?.path ?? null;
		if (nextPath === this.activeNotePath) return;
		this.activeNotePath = nextPath;
		this.updateHeaderNotePath(nextPath);
		await this.loadNoteSessions(nextPath, false);
	}

	private updateHeaderNotePath(notePath: string | null): void {
		if (!this.noteLabelEl) return;
		if (!notePath) {
			this.noteLabelEl.setText("No active note");
			this.noteLabelEl.removeAttribute("title");
			return;
		}
		this.noteLabelEl.setText(notePath);
		this.noteLabelEl.setAttribute("title", notePath);
	}

	private getAttributionIndex(): NoteSessionAttributionIndex {
		if (this.plugin.createNoteAttributionIndex) {
			if (!this.attributionIndex) {
				this.attributionIndex = this.plugin.createNoteAttributionIndex();
			}
			return this.attributionIndex;
		}
		const cwd = this.plugin.settings.defaultWorkingDirectory || this.plugin.vaultRoot;
		const nextKey = JSON.stringify({
			path: this.plugin.settings.opencodePath || "opencode",
			cwd,
			vaultRoot: this.plugin.vaultRoot,
			env: this.plugin.settings.environmentVariables,
		});
		if (!this.attributionIndex || this.indexKey !== nextKey) {
			this.attributionIndex?.dispose();
			this.indexKey = nextKey;
			const opencodePath = this.plugin.settings.opencodePath || "opencode";
			const client = new OpencodeClient(
				opencodePath,
				cwd,
				this.plugin.settings.environmentVariables
			);
			const source = new ServiceFirstNoteAttributionSource({
				opencodePath,
				cwd,
				environmentVariables: this.plugin.settings.environmentVariables,
				fallback: client,
			});
			this.attributionIndex = new NoteSessionAttributionIndex({
				source,
				vaultRoot: this.plugin.vaultRoot,
			});
		}
		return this.attributionIndex;
	}

	private async loadNoteSessions(notePath: string | null, forceRefresh: boolean): Promise<void> {
		if (this.closed || !this.bodyEl) return;
		const generation = ++this.loadGeneration;

		if (!notePath) {
			const emptyResult: NoteAttributionResult = { status: "no-active-note" };
			this.lastResult = emptyResult;
			this.renderResult(emptyResult);
			return;
		}

		this.bodyEl.empty();
		this.bodyEl.createDiv({
			cls: "opencode-loading",
			text: "Scanning OpenCode sessions...",
		});

		const result = await this.getAttributionIndex().getSessionsForNote(notePath, {
			forceRefresh,
			onProgress: (progress) => {
				if (this.closed || generation !== this.loadGeneration) return;
				this.renderProgress(progress);
			},
		});
		if (this.closed || generation !== this.loadGeneration) return;

		this.lastResult = result;
		this.renderResult(result);
	}

	private renderProgress(progress: NoteAttributionProgress): void {
		if (!this.bodyEl) return;
		const scope = this.resetRenderScope();
		this.bodyEl.empty();

		if (progress.entries.length > 0) {
			const listEl = this.bodyEl.createDiv({ cls: "opencode-note-sessions-list" });
			for (const entry of progress.entries) {
				this.renderSessionCard(listEl, progress.notePath, entry, scope);
			}
			this.bodyEl.createDiv({
				cls: "opencode-note-sessions-scanning",
				text: `Checking older sessions (${progress.scannedSessions}/${progress.totalSessions})...`,
			});
			return;
		}

		this.bodyEl.createDiv({
			cls: "opencode-loading",
			text: `Scanning OpenCode sessions (${progress.scannedSessions}/${progress.totalSessions})...`,
		});
	}

	private renderResult(result: NoteAttributionResult): void {
		if (!this.bodyEl) return;
		const scope = this.resetRenderScope();
		this.bodyEl.empty();

		if (result.status === "no-active-note") {
			const state = this.bodyEl.createDiv({ cls: "opencode-note-sessions-state" });
			state.createEl("h4", { text: "No active note" });
			state.createEl("p", {
				text: "Open a note to see which sessions changed it.",
			});
			return;
		}

		if (result.status === "unavailable") {
			const state = this.bodyEl.createDiv({ cls: "opencode-note-sessions-state is-unavailable" });
			state.createEl("h4", { text: "Session history unavailable" });
			state.createEl("p", { text: result.reason });
			if (result.detail) {
				state.createEl("p", { cls: "opencode-note-sessions-detail", text: result.detail });
			}
			const actions = state.createDiv({ cls: "opencode-note-sessions-state-actions" });
			const retryBtn = actions.createEl("button", {
				text: "Retry",
				cls: "mod-cta",
				attr: { type: "button" },
			});
			scope.registerDomEvent(retryBtn, "click", () => {
				void this.refresh(true);
			});
			const settingsBtn = actions.createEl("button", {
				text: "Open settings",
				attr: { type: "button" },
			});
			scope.registerDomEvent(settingsBtn, "click", () => {
				this.plugin.openSettings();
			});
			return;
		}

		if (result.completeness === "partial" && result.incompleteReasons.length > 0) {
			const banner = this.bodyEl.createDiv({
				cls: "opencode-note-sessions-notice is-partial",
				attr: { role: "status" },
			});
			banner.createDiv({ cls: "opencode-note-sessions-notice-title", text: "Partial history" });
			const list = banner.createEl("ul", { cls: "opencode-note-sessions-notice-list" });
			for (const reason of result.incompleteReasons) {
				list.createEl("li", { text: reason });
			}
		}

		if (result.entries.length === 0) {
			const state = this.bodyEl.createDiv({ cls: "opencode-note-sessions-state" });
			state.createEl("h4", {
				text: result.completeness === "partial"
					? "No recorded edits found in scanned history"
					: "No recorded session edits",
			});
			state.createEl("p", {
				text: result.completeness === "partial"
					? "Some sessions could not be checked, so earlier edits to this note may be missing."
					: "Only successful OpenCode edits to this note are shown. Read-only sessions and manual edits are excluded.",
			});
			return;
		}

		const listEl = this.bodyEl.createDiv({ cls: "opencode-note-sessions-list" });
		for (const entry of result.entries) {
			this.renderSessionCard(listEl, result.notePath, entry, scope);
		}
	}

	private renderSessionCard(
		container: HTMLElement,
		notePath: string,
		entry: NoteSessionEntry,
		scope: Component
	): void {
		const card = container.createDiv({
			cls: [
				"opencode-note-session-card",
				entry.revertState === "all" ? "is-reverted" : "",
			].filter(Boolean),
		});

		const trigger = card.createEl("button", {
			cls: "opencode-note-session-trigger",
			attr: {
				type: "button",
				"aria-label": `Open session ${entry.session.title || "Untitled session"}`,
			},
		});
		scope.registerDomEvent(trigger, "click", () => {
			const latestEdit = entry.edits[0];
			void this.plugin.openSessionFromNoteHistory({
				sessionId: entry.session.id,
				directory: entry.session.directory,
				filePath: notePath,
				messageId: latestEdit.messageId,
				toolCallId: latestEdit.toolCallId,
				toolName: latestEdit.toolName,
				timestamp: latestEdit.timestamp,
			});
		});

		const topRow = trigger.createDiv({ cls: "opencode-note-session-top" });
		topRow.createSpan({
			cls: "opencode-note-session-title",
			text: entry.session.title || "Untitled session",
		});
		if (entry.revertState === "all") {
			topRow.createSpan({
				cls: "opencode-note-session-badge is-reverted",
				text: "Reverted",
			});
		} else if (entry.revertState === "partial") {
			topRow.createSpan({
				cls: "opencode-note-session-badge is-reverted",
				text: "Partially reverted",
			});
		}

		trigger.createDiv({
			cls: "opencode-note-session-meta",
			text: formatTimeRange(entry),
		});

		const summaryRow = trigger.createDiv({ cls: "opencode-note-session-summary-row" });
		summaryRow.createSpan({
			cls: "opencode-note-session-summary",
			text: entry.summary,
		});
		summaryRow.createSpan({
			cls: "opencode-note-session-context",
			text: formatContextReference(entry.edits[0]),
			attr: {
				title: entry.edits[0].toolCallId
					? `Message ${entry.edits[0].messageId} (${entry.edits[0].toolCallId})`
					: `Message ${entry.edits[0].messageId}`,
			},
		});

		if (entry.diffPreview) {
			renderDiffPreview(card, entry.diffPreview, entry.diffTruncated);
		}

		if (entry.edits.length > 1) {
			const toggleBtn = card.createEl("button", {
				cls: "opencode-note-session-edits-toggle",
				text: `Show all ${entry.edits.length} edits`,
				attr: {
					type: "button",
					"aria-expanded": "false",
				},
			});
			const editsList = card.createDiv({ cls: "opencode-note-session-edits-list is-collapsed" });
			for (const edit of entry.edits) {
				this.renderIndividualEditRow(editsList, notePath, entry, edit, scope);
			}
			scope.registerDomEvent(toggleBtn, "click", () => {
				const expanded = toggleBtn.getAttribute("aria-expanded") === "true";
				const nextExpanded = !expanded;
				toggleBtn.setAttribute("aria-expanded", String(nextExpanded));
				toggleBtn.setText(nextExpanded ? "Hide individual edits" : `Show all ${entry.edits.length} edits`);
				editsList.toggleClass("is-collapsed", !nextExpanded);
			});
		}
	}

	private renderIndividualEditRow(
		container: HTMLElement,
		notePath: string,
		entry: NoteSessionEntry,
		edit: NoteSessionEdit,
		scope: Component
	): void {
		const item = container.createDiv({
			cls: [
				"opencode-note-session-edit-item",
				edit.reverted ? "is-reverted" : "",
			].filter(Boolean),
		});
		const rowBtn = item.createEl("button", {
			cls: "opencode-note-session-edit-trigger",
			attr: {
				type: "button",
				"aria-label": `Open session at ${formatEditTimestamp(edit.timestamp)} ${edit.summary}`,
			},
		});
		scope.registerDomEvent(rowBtn, "click", () => {
			void this.plugin.openSessionFromNoteHistory({
				sessionId: entry.session.id,
				directory: entry.session.directory,
				filePath: notePath,
				messageId: edit.messageId,
				toolCallId: edit.toolCallId,
				toolName: edit.toolName,
				timestamp: edit.timestamp,
			});
		});

		const header = rowBtn.createDiv({ cls: "opencode-note-session-edit-header" });
		header.createSpan({
			cls: "opencode-note-session-edit-time",
			text: formatEditTimestamp(edit.timestamp),
		});
		header.createSpan({
			cls: "opencode-note-session-edit-summary",
			text: edit.summary,
		});
		if (edit.reverted) {
			header.createSpan({
				cls: "opencode-note-session-badge is-reverted",
				text: "Reverted",
			});
		}
		rowBtn.createDiv({
			cls: "opencode-note-session-context",
			text: formatContextReference(edit),
			attr: {
				title: edit.toolCallId
					? `Message ${edit.messageId} (${edit.toolCallId})`
					: `Message ${edit.messageId}`,
			},
		});

		if (edit.diffPreview) {
			renderDiffPreview(item, edit.diffPreview, edit.diffTruncated);
		}
	}
}
