import { randomBytes } from "node:crypto";
import { App, HeadingCache, MarkdownView, Notice, TFile, WorkspaceLeaf, WorkspaceTabs } from "obsidian";
import { formatLineReferenceText } from "./activeLineReference";
import type { RuneDraftSnapshot, RuneSetDraftResult } from "./runeGuiBridge";

export interface RuneDraftOrigin {
	leaf: WorkspaceLeaf;
	sessionId: string | null;
	directory: string | null;
	isCurrent: () => boolean;
	getDraft: () => Promise<RuneDraftSnapshot>;
	setDraft: (text: string, expectedSessionId: string | null) => Promise<RuneSetDraftResult>;
	revealOrigin: () => Promise<void>;
}

interface ActiveRuneDraft {
	id: string;
	file: TFile;
	origin: RuneDraftOrigin;
	busy: boolean;
}

interface DraftHeaderActions {
	returnEl: HTMLElement;
	cancelEl: HTMLElement;
}

export interface HeadingSectionTarget {
	filePath: string;
	headings: HeadingCache[];
	totalLines: number;
}

const WIKILINK_RE = /(!?)\[\[([^[\]]+)\]\]/g;

function normalizeHeadingName(value: string): string {
	return value.trim().replace(/\s+/g, " ").toLowerCase();
}

export function findHeadingSectionRange(
	headings: HeadingCache[],
	headingQuery: string,
	totalLines: number
): { lineStart: number; lineEnd: number } | null {
	const wanted = normalizeHeadingName(headingQuery);
	if (!wanted) return null;

	const idx = headings.findIndex((h) => normalizeHeadingName(h.heading) === wanted);
	if (idx < 0) return null;

	const matched = headings[idx];
	const lineStart = matched.position.start.line + 1;
	let lineEnd = Math.max(lineStart, totalLines);
	for (let nextIdx = idx + 1; nextIdx < headings.length; nextIdx += 1) {
		const candidate = headings[nextIdx];
		if (candidate.level <= matched.level) {
			lineEnd = Math.max(lineStart, candidate.position.start.line);
			break;
		}
	}
	return { lineStart, lineEnd };
}

function formatVaultFileReference(filePath: string, range?: { lineStart: number; lineEnd: number }): string {
	if (range) {
		return formatLineReferenceText({
			filePath,
			lineStart: range.lineStart,
			lineEnd: range.lineEnd,
		});
	}
	if (/[\s@]/.test(filePath)) {
		return JSON.stringify(filePath);
	}
	return `@${filePath}`;
}

export function resolveDraftWikilinks(
	draftText: string,
	resolveTarget: (linkPath: string) => HeadingSectionTarget | { ambiguous: string[] } | null
): { text: string; errors: string[] } {
	const errors: string[] = [];
	const replaced = draftText.replace(WIKILINK_RE, (fullMatch, _embed: string, inner: string) => {
		const withoutAlias = inner.split("|")[0] ?? "";
		const hashIdx = withoutAlias.indexOf("#");
		const rawPath = (hashIdx >= 0 ? withoutAlias.slice(0, hashIdx) : withoutAlias).trim();
		const rawSubpath = hashIdx >= 0 ? withoutAlias.slice(hashIdx + 1).trim() : "";
		if (!rawPath) return fullMatch;

		const target = resolveTarget(rawPath);
		if (!target) {
			errors.push(`Unresolved note link: ${fullMatch}`);
			return fullMatch;
		}
		if ("ambiguous" in target) {
			errors.push(`Ambiguous note link ${fullMatch} (matches: ${target.ambiguous.slice(0, 3).join(", ")})`);
			return fullMatch;
		}

		if (rawSubpath && !rawSubpath.startsWith("^")) {
			const range = findHeadingSectionRange(target.headings, rawSubpath, target.totalLines);
			if (!range) {
				errors.push(`Heading not found in ${target.filePath}: #${rawSubpath}`);
				return fullMatch;
			}
			return formatVaultFileReference(target.filePath, range);
		}
		return formatVaultFileReference(target.filePath);
	});
	return { text: replaced, errors };
}

export class RuneDraftNotes {
	private readonly drafts = new Map<TFile, ActiveRuneDraft>();
	private readonly headerActions = new Map<MarkdownView, DraftHeaderActions>();

	constructor(private readonly app: App) {}

	has(file: TFile | null): boolean {
		return Boolean(file && this.drafts.has(file));
	}

	async openDraft(origin: RuneDraftOrigin, initialText?: string): Promise<TFile> {
		if (!origin.isCurrent()) {
			throw new Error("The originating OpenCode web UI tab is no longer available.");
		}
		const snapshot = initialText !== undefined
			? { text: initialText, sessionId: origin.sessionId, directory: origin.directory, isEmpty: initialText.length === 0 }
			: await origin.getDraft();
		const resolvedOrigin: RuneDraftOrigin = {
			...origin,
			sessionId: snapshot.sessionId ?? origin.sessionId,
			directory: snapshot.directory ?? origin.directory,
		};

		const id = randomBytes(4).toString("hex");
		const fileName = `OpenCode draft ${id}.md`;
		const file = await this.app.vault.create(fileName, snapshot.text);
		const draft: ActiveRuneDraft = { id, file, origin: resolvedOrigin, busy: false };
		this.drafts.set(file, draft);

		try {
			const leaf = this.createDraftLeafInSameArea(origin.leaf);
			await leaf.openFile(file, { active: true, state: { mode: "source" } });
			await this.app.workspace.revealLeaf(leaf);
			this.syncHeaderActions();
			new Notice("Editing opencode draft. Use return draft to opencode when ready.");
			return file;
		} catch (error) {
			this.drafts.delete(file);
			throw error;
		}
	}

	async returnDraft(view: MarkdownView): Promise<boolean> {
		const file = view.file;
		if (!file) return false;
		const draft = this.drafts.get(file);
		if (!draft) {
			new Notice("This note is not an active opencode draft.");
			return false;
		}
		if (draft.busy) return false;
		draft.busy = true;
		try {
			await view.save();
			const rawText = view.editor.getValue();
			const { text, errors } = await this.formatDraftLinks(rawText, file);
			if (errors.length > 0) {
				new Notice(`Draft was not returned: ${errors[0]} Your draft note is preserved.`);
				return false;
			}
			if (!draft.origin.isCurrent()) {
				new Notice("The originating opencode web UI tab is gone. Your draft note is preserved.");
				return false;
			}

			const result = await draft.origin.setDraft(text, draft.origin.sessionId);
			if (!result.matched) {
				new Notice("Opencode did not confirm the updated draft text. Your draft note is preserved.");
				return false;
			}

			this.drafts.delete(file);
			await this.closeAndTrashDraft(file);
			await draft.origin.revealOrigin();
			new Notice("Returned draft to opencode.");
			return true;
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			new Notice(`Could not return draft to OpenCode: ${reason} Your draft note is preserved.`);
			return false;
		} finally {
			draft.busy = false;
			this.syncHeaderActions();
		}
	}

	async cancelDraft(view: MarkdownView): Promise<boolean> {
		const file = view.file;
		if (!file) return false;
		const draft = this.drafts.get(file);
		if (!draft) {
			new Notice("This note is not an active opencode draft.");
			return false;
		}
		if (draft.busy) return false;
		draft.busy = true;
		try {
			this.drafts.delete(file);
			await this.closeAndTrashDraft(file);
			if (draft.origin.isCurrent()) {
				await draft.origin.revealOrigin();
			}
			new Notice("Canceled opencode draft editing.");
			return true;
		} finally {
			draft.busy = false;
			this.syncHeaderActions();
		}
	}

	syncHeaderActions(): void {
		const activeViews = new Set<MarkdownView>();
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			if (!(leaf.view instanceof MarkdownView)) continue;
			const view = leaf.view;
			if (!view.file || !this.drafts.has(view.file)) continue;
			activeViews.add(view);
			if (!this.headerActions.has(view)) {
				const returnEl = view.addAction("send", "Return draft to OpenCode", () => {
					void this.returnDraft(view);
				});
				const cancelEl = view.addAction("x", "Cancel OpenCode draft editing", () => {
					void this.cancelDraft(view);
				});
				this.headerActions.set(view, { returnEl, cancelEl });
			}
		}

		for (const [view, actions] of this.headerActions.entries()) {
			if (!activeViews.has(view)) {
				actions.returnEl.remove();
				actions.cancelEl.remove();
				this.headerActions.delete(view);
			}
		}
	}

	dispose(): void {
		for (const actions of this.headerActions.values()) {
			actions.returnEl.remove();
			actions.cancelEl.remove();
		}
		this.headerActions.clear();
		this.drafts.clear();
	}

	private createDraftLeafInSameArea(originLeaf: WorkspaceLeaf): WorkspaceLeaf {
		const parent = originLeaf.parent;
		if (parent instanceof WorkspaceTabs && typeof this.app.workspace.createLeafInParent === "function") {
			return this.app.workspace.createLeafInParent(parent, -1);
		}
		return this.app.workspace.getLeaf("tab");
	}

	private async closeAndTrashDraft(file: TFile): Promise<void> {
		const leaves = this.app.workspace.getLeavesOfType("markdown").filter(
			(leaf) => leaf.view instanceof MarkdownView && leaf.view.file === file
		);
		for (const leaf of leaves) {
			if (leaf.view instanceof MarkdownView) {
				await leaf.view.save();
			}
		}
		for (const leaf of leaves) {
			leaf.detach();
		}
		await this.app.fileManager.trashFile(file);
	}

	private async formatDraftLinks(draftText: string, draftFile: TFile): Promise<{ text: string; errors: string[] }> {
		const allFiles = this.app.vault.getFiles();
		const lineCounts = new Map<string, number>();

		const matches = Array.from(draftText.matchAll(WIKILINK_RE));
		for (const match of matches) {
			const inner = match[2] ?? "";
			const withoutAlias = inner.split("|")[0] ?? "";
			const hashIdx = withoutAlias.indexOf("#");
			const rawPath = (hashIdx >= 0 ? withoutAlias.slice(0, hashIdx) : withoutAlias).trim();
			if (!rawPath) continue;
			const resolved = this.app.metadataCache.getFirstLinkpathDest(rawPath, draftFile.path);
			if (resolved && resolved.extension.toLowerCase() === "md" && !lineCounts.has(resolved.path)) {
				const content = await this.app.vault.read(resolved);
				lineCounts.set(resolved.path, content.split(/\r?\n/).length);
			}
		}

		return resolveDraftWikilinks(draftText, (linkPath) => {
			const normalized = linkPath.replace(/\.md$/i, "");
			const exactMatches = allFiles.filter(
				(candidate) => candidate !== draftFile && (
					candidate.path === linkPath
					|| candidate.path.replace(/\.md$/i, "") === normalized
				)
			);
			if (exactMatches.length === 1) {
				const file = exactMatches[0];
				return {
					filePath: file.path,
					headings: this.app.metadataCache.getFileCache(file)?.headings ?? [],
					totalLines: lineCounts.get(file.path) ?? 1,
				};
			}

			const suffixMatches = allFiles.filter(
				(candidate) => candidate !== draftFile && (
					candidate.path.replace(/\.md$/i, "").endsWith(`/${normalized}`)
					|| candidate.path.endsWith(`/${linkPath}`)
				)
			);
			if (suffixMatches.length > 1) {
				return { ambiguous: suffixMatches.map((f) => f.path) };
			}

			const file = suffixMatches[0] ?? this.app.metadataCache.getFirstLinkpathDest(linkPath, draftFile.path);
			if (!file || file === draftFile) return null;
			return {
				filePath: file.path,
				headings: this.app.metadataCache.getFileCache(file)?.headings ?? [],
				totalLines: lineCounts.get(file.path) ?? 1,
			};
		});
	}
}
