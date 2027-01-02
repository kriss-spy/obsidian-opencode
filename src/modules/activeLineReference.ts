import { hasControlCharacter } from "./controlCharacters";
import type { Command, Editor, EditorPosition } from "obsidian";
import { isAbsolute, join } from "node:path";

export interface FileLineReference {
	filePath: string;
	lineStart: number;
	lineEnd: number;
	selectedText?: string;
	partialLine?: boolean;
}

export interface LineSelectionSnapshot {
	text?: string;
	endLineLength?: number;
}

export type ReferenceDelivery = "bridge" | "mention" | "text" | false;

export interface ActiveLineReferenceTarget {
	addFileReference(reference: FileLineReference): ReferenceDelivery;
}

export function absoluteLineReference(reference: FileLineReference, vaultRoot: string): FileLineReference {
	return { ...reference, filePath: isAbsolute(reference.filePath) ? reference.filePath : join(vaultRoot, reference.filePath) };
}

/** Obsidian positions are zero-based; an end at column zero excludes that line. */
export function captureLineReference(
	filePath: string,
	from: EditorPosition,
	to: EditorPosition,
	selection?: LineSelectionSnapshot
): FileLineReference {
	const endLine = to.line > from.line && to.ch === 0 ? to.line - 1 : to.line;
	const base: FileLineReference = { filePath, lineStart: from.line + 1, lineEnd: endLine + 1 };
	const selectedText = selection?.text;
	if (!selectedText) {
		return base;
	}
	const startsMidLine = from.ch > 0;
	const endsAtLineBoundary = (to.line > from.line && to.ch === 0)
		|| (typeof selection.endLineLength === "number" && to.ch >= selection.endLineLength);
	const partialLine = startsMidLine || !endsAtLineBoundary;
	return {
		...base,
		selectedText,
		...(partialLine ? { partialLine: true } : {}),
	};
}

export function deliverLineReference(
	reference: FileLineReference,
	context: {
		ready: boolean;
		notify?: (reference: FileLineReference) => boolean;
		paste: (text: string) => void;
	},
): ReferenceDelivery {
	if (!context.ready) return false;
	if (context.notify?.(reference)) return "bridge";
	const range = reference.lineStart === reference.lineEnd
		? String(reference.lineStart)
		: `${reference.lineStart}-${reference.lineEnd}`;
	// Both v1 and v2 autocomplete parse #5-9. #L5-9 is not accepted by the TUI.
	// Whitespace ends an autocomplete query, so preserve these paths as explicit
	// text instead of creating an attachment that points to the wrong note.
	if (/[\s@]/.test(reference.filePath) || hasControlCharacter(reference.filePath)) {
		context.paste(` File ${JSON.stringify(reference.filePath)} (lines ${range}) `);
		return "text";
	}
	context.paste(` @${reference.filePath}#${range}`);
	return "mention";
}

export function formatLineReferenceText(reference: FileLineReference): string {
	const range = reference.lineStart === reference.lineEnd
		? String(reference.lineStart)
		: `${reference.lineStart}-${reference.lineEnd}`;
	const location = /[\s@]/.test(reference.filePath) || hasControlCharacter(reference.filePath)
		? `File ${JSON.stringify(reference.filePath)} (lines ${range})`
		: `@${reference.filePath}#${range}`;
	if (reference.partialLine && reference.selectedText) {
		const trimmed = reference.selectedText.trim();
		if (trimmed) {
			if (trimmed.includes("\n")) {
				const quoted = trimmed.split(/\r?\n/).map((line) => `> ${line}`).join("\n");
				return `${location}\n${quoted}`;
			}
			return `${location}: ${JSON.stringify(trimmed)}`;
		}
	}
	return location;
}

export function activeLineReferenceCommand(context: {
	findTerminal: () => ActiveLineReferenceTarget | null;
	revealTerminal: () => Promise<void>;
	notice: (message: string) => void;
	isWebTargetPreferred?: () => boolean;
	revealWeb?: () => Promise<void>;
	deliverToWeb?: (reference: FileLineReference) => Promise<boolean>;
	copyToClipboard?: (text: string) => Promise<void>;
}): Command {
	return {
		id: "reference-active-line",
		name: "Add active line or selection",
		editorCheckCallback: (checking, editor: Editor, view) => {
			const file = view.file;
			if (!file || file.extension !== "md") return false;
			if (checking) return true;
			// Capture and deliver before reveal can change the active editor/session.
			const from = editor.getCursor("from");
			const to = editor.getCursor("to");
			const hasSelection = from.line !== to.line || from.ch !== to.ch;
			const selectedText = hasSelection && typeof editor.getSelection === "function"
				? editor.getSelection()
				: undefined;
			const endLineLength = hasSelection && typeof editor.getLine === "function"
				? editor.getLine(to.line)?.length
				: undefined;
			const reference = captureLineReference(
				file.path,
				from,
				to,
				selectedText ? { text: selectedText, endLineLength } : undefined
			);
			const terminal = context.findTerminal();
			const preferWeb = context.isWebTargetPreferred?.() ?? false;
			if (preferWeb) {
				const formatted = formatLineReferenceText(reference);
				const fallbackToClipboard = () => {
					if (!context.copyToClipboard) {
						context.notice("Could not insert into the web UI composer. Open a session first.");
						return;
					}
					void context.copyToClipboard(formatted)
						.then(() => context.notice("Copied line reference to clipboard. Paste it into the web UI composer, or switch to terminal for direct attachments."))
						.catch(() => context.notice("Unable to copy line reference to clipboard."));
				};
				if (context.deliverToWeb) {
					void (async () => {
						try {
							await context.revealWeb?.();
							const inserted = await context.deliverToWeb!(reference);
							if (!inserted) fallbackToClipboard();
						} catch {
							fallbackToClipboard();
						}
					})();
					return true;
				}
				fallbackToClipboard();
				return true;
			}
			const delivered = terminal?.addFileReference(reference) ?? false;
			if (!delivered) {
				context.notice("Open or restart the OpenCode terminal before adding a line reference.");
				return true;
			}
			if (delivered === "mention") context.notice("Confirm the file suggestion in OpenCode to attach the line reference.");
			if (delivered === "text") context.notice("Added the file path and line range as text. The editor bridge is unavailable for this path.");
			void context.revealTerminal().catch(() => context.notice("Added the line reference, but could not reveal the OpenCode terminal."));
			return true;
		},
	};
}
