import { realpathSync } from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import {
	MalformedCliOutputError,
	OpencodeError,
	OpencodeSession,
	OpencodeV2Message,
	OpencodeV2MessagePart,
	parseV2MessagePage,
	parseV2SessionPage,
} from "../utils/opencode";
import type { EnvironmentVariables } from "../utils/environment";
import type { OpenCodeCliGeneration } from "../utils/opencodeExecutable";
import {
	buildBasicAuthHeader,
	discoverOpencodeService,
	loopbackHttpRequest,
	LoopbackRequestFn,
	OpencodeServiceDiscoveryResult,
	OpencodeServiceRecord,
} from "./opencodeService";
import { sessionListErrorMessage } from "./sessionErrors";

export type NoteEditChangeKind = "added" | "modified" | "deleted" | "renamed";

export type NoteSessionRevertState = "none" | "partial" | "all";

export type NoteAttributionCompleteness = "complete" | "partial";

export interface NoteSessionEdit {
	sessionId: string;
	messageId: string;
	toolCallId: string | null;
	toolName: string;
	changeKind: NoteEditChangeKind;
	timestamp: number;
	additions: number | null;
	deletions: number | null;
	summary: string;
	diffPreview: string | null;
	diffTruncated: boolean;
	reverted: boolean;
}

export interface NoteSessionEntry {
	session: OpencodeSession;
	edits: NoteSessionEdit[];
	latestEditAt: number;
	earliestEditAt: number;
	totalAdditions: number | null;
	totalDeletions: number | null;
	summary: string;
	diffPreview: string | null;
	diffTruncated: boolean;
	revertState: NoteSessionRevertState;
	latestMessageId: string;
	latestToolCallId: string | null;
}

export type NoteAttributionResult =
	| { status: "no-active-note" }
	| {
		status: "unavailable";
		reason: string;
		detail?: string;
		error?: unknown;
	}
	| {
		status: "ready";
		notePath: string;
		entries: NoteSessionEntry[];
		completeness: NoteAttributionCompleteness;
		incompleteReasons: string[];
		scannedSessions: number;
	};

export interface NoteAttributionProgress {
	notePath: string;
	entries: NoteSessionEntry[];
	scannedSessions: number;
	totalSessions: number;
}

export interface NoteAttributionSource {
	readonly preferredConcurrency?: number;
	checkCompatibility(): Promise<{ generation: OpenCodeCliGeneration }>;
	listV2SessionsPage(options?: { cursor?: string; limit?: number }): Promise<{
		sessions: OpencodeSession[];
		nextCursor?: string;
	}>;
	listV2SessionMessagesPage(
		sessionId: string,
		options?: { cursor?: string; limit?: number }
	): Promise<{
		messages: OpencodeV2Message[];
		nextCursor?: string;
	}>;
	dispose?(): void;
}

const DEFAULT_OPENCODE_BASENAMES = new Set(["opencode", "opencode2"]);
const SAFE_SERVICE_SESSION_ID_RE = /^[a-zA-Z0-9._:-]+$/;

export function shouldPreferServiceHttp(opencodePath: string): boolean {
	const trimmed = opencodePath.trim();
	if (!trimmed) return true;
	const base = path.basename(trimmed.replace(/\\/g, "/"))
		.replace(/\.(?:exe|cmd|bat|ps1)$/i, "")
		.toLowerCase();
	return DEFAULT_OPENCODE_BASENAMES.has(base);
}

export interface ServiceFirstAttributionSourceOptions {
	opencodePath: string;
	cwd: string;
	environmentVariables?: EnvironmentVariables;
	fallback: NoteAttributionSource;
	discoverService?: () => Promise<OpencodeServiceDiscoveryResult>;
	request?: LoopbackRequestFn;
	httpConcurrency?: number;
	fallbackConcurrency?: number;
	timeoutMs?: number;
}

export class ServiceFirstNoteAttributionSource implements NoteAttributionSource {
	private activeService: OpencodeServiceRecord | null = null;
	private readonly opencodePath: string;
	private readonly cwd: string;
	private readonly fallback: NoteAttributionSource;
	private readonly discoverService: () => Promise<OpencodeServiceDiscoveryResult>;
	private readonly request: LoopbackRequestFn;
	private readonly agent: http.Agent | undefined;
	private readonly httpConcurrency: number;
	private readonly fallbackConcurrency: number;
	private readonly timeoutMs: number;

	constructor(options: ServiceFirstAttributionSourceOptions) {
		this.opencodePath = options.opencodePath;
		this.cwd = options.cwd;
		this.fallback = options.fallback;
		this.discoverService = options.discoverService ?? (() => discoverOpencodeService({
			configuredEnvironment: options.environmentVariables,
		}));
		this.request = options.request ?? loopbackHttpRequest;
		this.agent = options.request ? undefined : new http.Agent({ keepAlive: true, maxSockets: 16 });
		this.httpConcurrency = options.httpConcurrency ?? 12;
		this.fallbackConcurrency = options.fallbackConcurrency ?? 4;
		this.timeoutMs = options.timeoutMs ?? 5_000;
	}

	get preferredConcurrency(): number {
		return this.activeService ? this.httpConcurrency : this.fallbackConcurrency;
	}

	dispose(): void {
		this.activeService = null;
		this.agent?.destroy();
		this.fallback.dispose?.();
	}

	async checkCompatibility(): Promise<{ generation: OpenCodeCliGeneration }> {
		if (shouldPreferServiceHttp(this.opencodePath)) {
			try {
				const discovery = await this.discoverService();
				if (discovery.status === "ready") {
					this.activeService = discovery.service;
					return { generation: "v2" };
				}
			} catch {
				// Fall back to CLI compatibility probe.
			}
		}
		this.activeService = null;
		return this.fallback.checkCompatibility();
	}

	async listV2SessionsPage(options: { cursor?: string; limit?: number } = {}): Promise<{
		sessions: OpencodeSession[];
		nextCursor?: string;
	}> {
		const service = this.activeService;
		if (service) {
			const limit = options.limit ?? 50;
			const query = `/api/session?directory=${encodeURIComponent(this.cwd)}&roots=true&limit=${limit}${
				options.cursor ? `&cursor=${encodeURIComponent(options.cursor)}` : "&order=desc"
			}`;
			try {
				const response = await this.request({
					url: `${service.url}${query}`,
					method: "GET",
					headers: { Authorization: buildBasicAuthHeader(service.password) },
					timeoutMs: this.timeoutMs,
					agent: this.agent,
				});
				if (response.status >= 200 && response.status < 300) {
					return parseV2SessionPage(response.body);
				}
			} catch {
				// Fall through to CLI fallback if the service restarted or stopped.
			}
			this.activeService = null;
		}
		try {
			return await this.fallback.listV2SessionsPage(options);
		} catch (error) {
			if (error instanceof OpencodeError) throw error;
			throw new MalformedCliOutputError(error);
		}
	}

	async listV2SessionMessagesPage(
		sessionId: string,
		options: { cursor?: string; limit?: number } = {}
	): Promise<{
		messages: OpencodeV2Message[];
		nextCursor?: string;
	}> {
		if (!SAFE_SERVICE_SESSION_ID_RE.test(sessionId)) {
			throw new Error(`Invalid session ID: ${sessionId}`);
		}
		const service = this.activeService;
		if (service) {
			const limit = options.limit ?? 50;
			const query = `/api/session/${encodeURIComponent(sessionId)}/message?limit=${limit}${
				options.cursor ? `&cursor=${encodeURIComponent(options.cursor)}` : "&order=desc"
			}`;
			try {
				const response = await this.request({
					url: `${service.url}${query}`,
					method: "GET",
					headers: { Authorization: buildBasicAuthHeader(service.password) },
					timeoutMs: this.timeoutMs,
					agent: this.agent,
				});
				if (response.status >= 200 && response.status < 300) {
					return parseV2MessagePage(response.body);
				}
			} catch {
				// Fall through to CLI fallback.
			}
		}
		return this.fallback.listV2SessionMessagesPage(sessionId, options);
	}
}

export interface PathCanonicalizationOptions {
	platform?: NodeJS.Platform;
	realpath?: (filePath: string) => string;
}

export interface NoteSessionAttributionOptions extends PathCanonicalizationOptions {
	source: NoteAttributionSource;
	vaultRoot: string;
	maxSessions?: number;
	maxMessagePagesPerSession?: number;
	pageSize?: number;
	concurrency?: number;
}

const EDIT_TOOL_NAMES = new Set([
	"edit",
	"write",
	"patch",
	"apply_patch",
	"multiedit",
	"multi_edit",
]);

const NO_OP_OUTPUT_RE = /\b(no changes?(?: made| detected)?|unchanged|identical content|already up to date|0 replacements?|nothing changed)\b/i;
const ERROR_OUTPUT_RE = /^\s*(error|failed|unable to|permission denied|enoent|eacces)\b/i;
const MONOTONIC_MESSAGE_ID_RE = /^msg_[0-9a-f]+/i;
const MAX_DIFF_PREVIEW_LINES = 12;
const MAX_DIFF_PREVIEW_LINE_CHARS = 160;
const MAX_WRITE_PREVIEW_LINES = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultRealpath(filePath: string): string {
	return realpathSync.native(filePath);
}

function resolveWithExistingAncestor(
	targetPath: string,
	pathApi: path.PlatformPath,
	realpath: (filePath: string) => string
): string {
	const normalized = pathApi.resolve(targetPath);
	try {
		return realpath(normalized);
	} catch {
		// Walk up until we find an existing ancestor so symlinked vault roots still match
		// notes that were renamed, moved, or deleted after being edited.
	}
	const trailingSegments: string[] = [];
	let current = normalized;
	while (true) {
		const parent = pathApi.dirname(current);
		if (parent === current) {
			return normalized;
		}
		trailingSegments.unshift(pathApi.basename(current));
		current = parent;
		try {
			const resolvedParent = realpath(current);
			return pathApi.join(resolvedParent, ...trailingSegments);
		} catch {
			// Keep walking upward.
		}
	}
}

export function canonicalizeFilePath(
	filePath: string,
	baseDirectory?: string,
	options: PathCanonicalizationOptions = {}
): string {
	const platform = options.platform ?? process.platform;
	const isWindows = platform === "win32";
	const pathApi = isWindows ? path.win32 : path.posix;
	const realpath = options.realpath ?? defaultRealpath;

	const trimmed = filePath.trim();
	const normalizedInput = isWindows
		? trimmed.replace(/\//g, "\\")
		: trimmed.replace(/\\/g, "/");
	const normalizedBase = baseDirectory
		? (isWindows ? baseDirectory.trim().replace(/\//g, "\\") : baseDirectory.trim().replace(/\\/g, "/"))
		: undefined;

	const combined = pathApi.isAbsolute(normalizedInput)
		? pathApi.normalize(normalizedInput)
		: normalizedBase
			? pathApi.resolve(normalizedBase, normalizedInput)
			: pathApi.resolve(normalizedInput);

	const canonical = resolveWithExistingAncestor(combined, pathApi, realpath);
	return isWindows ? canonical.toLowerCase() : canonical;
}

function directoriesOverlap(
	left: string,
	right: string,
	options: PathCanonicalizationOptions = {}
): boolean {
	const platform = options.platform ?? process.platform;
	const pathApi = platform === "win32" ? path.win32 : path.posix;
	const leftCanonical = canonicalizeFilePath(left, undefined, options);
	const rightCanonical = canonicalizeFilePath(right, undefined, options);
	const isSameOrInside = (parent: string, candidate: string): boolean => {
		const rel = pathApi.relative(parent, candidate);
		return rel === "" || (!rel.startsWith(`..${pathApi.sep}`) && rel !== ".." && !pathApi.isAbsolute(rel));
	};
	return isSameOrInside(leftCanonical, rightCanonical) || isSameOrInside(rightCanonical, leftCanonical);
}

function truncateLine(line: string, maxLength = MAX_DIFF_PREVIEW_LINE_CHARS): string {
	if (line.length <= maxLength) return line;
	return `${line.slice(0, maxLength - 1)}…`;
}

function countDiffLines(patch: string): { additions: number; deletions: number; hasHunkChanges: boolean } {
	let additions = 0;
	let deletions = 0;
	for (const line of patch.split(/\r?\n/)) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (line.startsWith("+")) additions += 1;
		else if (line.startsWith("-")) deletions += 1;
	}
	return { additions, deletions, hasHunkChanges: additions > 0 || deletions > 0 };
}

export function buildDiffPreview(
	patch: string | null | undefined,
	maxLines = MAX_DIFF_PREVIEW_LINES
): { preview: string | null; truncated: boolean } {
	if (!patch || !patch.trim()) return { preview: null, truncated: false };
	const rawLines = patch.split(/\r?\n/);
	const meaningful: string[] = [];
	for (const rawLine of rawLines) {
		if (
			rawLine.startsWith("Index:")
			|| rawLine.startsWith("====")
			|| rawLine.startsWith("diff --git")
			|| rawLine.startsWith("--- ")
			|| rawLine.startsWith("+++ ")
			|| rawLine === "\\ No newline at end of file"
		) {
			continue;
		}
		if (meaningful.length === 0 && !rawLine.trim()) continue;
		meaningful.push(truncateLine(rawLine));
	}
	while (meaningful.length > 0 && !meaningful[meaningful.length - 1].trim()) {
		meaningful.pop();
	}
	if (meaningful.length === 0) return { preview: null, truncated: false };
	if (meaningful.length <= maxLines) {
		return { preview: meaningful.join("\n"), truncated: false };
	}
	return {
		preview: meaningful.slice(0, maxLines).join("\n"),
		truncated: true,
	};
}

function buildWriteContentPreview(
	content: string | null | undefined,
	changeKind: NoteEditChangeKind
): { preview: string | null; truncated: boolean; lineCount: number } {
	if (typeof content !== "string" || content.length === 0) {
		return { preview: null, truncated: false, lineCount: 0 };
	}
	const lines = content.split(/\r?\n/);
	const prefix = changeKind === "added" ? "+ " : "  ";
	const shown = lines.slice(0, MAX_WRITE_PREVIEW_LINES).map((line) => truncateLine(`${prefix}${line}`));
	return {
		preview: shown.join("\n"),
		truncated: lines.length > MAX_WRITE_PREVIEW_LINES,
		lineCount: lines.length,
	};
}

function normalizeChangeKind(rawStatus: unknown, toolName: string): NoteEditChangeKind | "unchanged" {
	if (typeof rawStatus === "string") {
		const lower = rawStatus.trim().toLowerCase();
		if (lower === "added" || lower === "created" || lower === "create" || lower === "new") return "added";
		if (lower === "deleted" || lower === "removed" || lower === "delete") return "deleted";
		if (lower === "renamed" || lower === "moved" || lower === "rename") return "renamed";
		if (lower === "unchanged" || lower === "noop" || lower === "no-op") return "unchanged";
		if (lower === "modified" || lower === "updated" || lower === "changed" || lower === "edited") return "modified";
	}
	return toolName === "write" ? "modified" : "modified";
}

function formatDelta(additions: number | null, deletions: number | null): string {
	const parts: string[] = [];
	if (additions !== null && additions > 0) parts.push(`+${additions}`);
	if (deletions !== null && deletions > 0) parts.push(`-${deletions}`);
	if (parts.length === 0 && additions === 0 && deletions === 0) return "";
	return parts.join(" / ");
}

function formatEditSummary(
	changeKind: NoteEditChangeKind,
	toolName: string,
	additions: number | null,
	deletions: number | null,
	writtenLines?: number
): string {
	const delta = formatDelta(additions, deletions);
	if (changeKind === "added") {
		if (delta) return `Created (${delta})`;
		if (writtenLines !== undefined && writtenLines > 0) {
			return `Created (${writtenLines} ${writtenLines === 1 ? "line" : "lines"})`;
		}
		return "Created file";
	}
	if (changeKind === "deleted") {
		return delta ? `Deleted (${delta})` : "Deleted file";
	}
	if (changeKind === "renamed") {
		return delta ? `Renamed (${delta})` : "Renamed file";
	}
	if (delta) return `Edited (${delta})`;
	if (toolName === "write" && writtenLines !== undefined && writtenLines > 0) {
		return `Wrote file (${writtenLines} ${writtenLines === 1 ? "line" : "lines"})`;
	}
	return toolName === "write" ? "Wrote file" : "Edited file";
}

function extractToolTextOutput(part: OpencodeV2MessagePart): string {
	const chunks: string[] = [];
	const state = part.state;
	if (!state) return "";
	if (typeof state.output === "string" && state.output.trim()) {
		chunks.push(state.output.trim());
	}
	if (Array.isArray(state.content)) {
		for (const item of state.content) {
			if (isRecord(item) && typeof item.text === "string" && item.text.trim()) {
				chunks.push(item.text.trim());
			}
		}
	}
	return chunks.join("\n");
}

function extractStringField(record: Record<string, unknown> | undefined, keys: string[]): string | null {
	if (!record) return null;
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) {
			return value.trim();
		}
	}
	return null;
}

function resolveEditTimestamp(
	part: OpencodeV2MessagePart,
	message: OpencodeV2Message,
	session: OpencodeSession
): number {
	const partTime = part.state?.time;
	if (typeof partTime?.completed === "number") return partTime.completed;
	if (typeof partTime?.end === "number") return partTime.end;
	if (typeof partTime?.start === "number") return partTime.start;
	if (typeof partTime?.created === "number") return partTime.created;
	if (typeof message.time?.completed === "number") return message.time.completed;
	if (typeof message.time?.created === "number") return message.time.created;
	return session.updated;
}

function isPartReverted(
	session: OpencodeSession,
	message: OpencodeV2Message,
	messageIndexChronological: number,
	revertMessageIndex: number,
	part: OpencodeV2MessagePart,
	partIndex: number,
	revertPartIndex: number,
	truncatedMessages: boolean
): boolean {
	if (message.reverted === true || part.reverted === true || part.state?.reverted === true) {
		return true;
	}
	const revert = session.revert;
	if (!revert?.messageID) return false;
	if (revertMessageIndex >= 0) {
		if (messageIndexChronological > revertMessageIndex) return true;
		if (messageIndexChronological === revertMessageIndex) {
			if (!revert.partID) return true;
			if (revertPartIndex >= 0) return partIndex >= revertPartIndex;
			return true;
		}
		return false;
	}
	// If message scanning stopped before reaching revert.messageID, fall back to
	// monotonic OpenCode message IDs (msg_<timestamp_hex>...).
	if (
		truncatedMessages
		&& MONOTONIC_MESSAGE_ID_RE.test(message.id)
		&& MONOTONIC_MESSAGE_ID_RE.test(revert.messageID)
	) {
		return message.id >= revert.messageID;
	}
	return false;
}

function extractFileEditsFromToolPart(
	session: OpencodeSession,
	message: OpencodeV2Message,
	part: OpencodeV2MessagePart,
	reverted: boolean,
	options: PathCanonicalizationOptions
): Array<{ canonicalPath: string; edit: NoteSessionEdit }> {
	if (part.type !== "tool") return [];
	const toolName = typeof part.name === "string" ? part.name.trim().toLowerCase() : "";
	if (!EDIT_TOOL_NAMES.has(toolName)) return [];

	const state = part.state;
	if (!isRecord(state) || state.status !== "completed") return [];
	if (state.isError === true || (state.error !== undefined && state.error !== null && state.error !== false && state.error !== "")) {
		return [];
	}

	const metadata = isRecord(state.metadata) ? state.metadata : undefined;
	const input = isRecord(state.input) ? state.input : undefined;
	const timestamp = resolveEditTimestamp(part, message, session);
	const toolCallId = (typeof part.id === "string" && part.id.trim())
		? part.id.trim()
		: (typeof part.callID === "string" && part.callID.trim() ? part.callID.trim() : null);

	// 1. Primary evidence: structured metadata.files entries from OpenCode edit/patch/write tools.
	if (metadata && Array.isArray(metadata.files)) {
		const results: Array<{ canonicalPath: string; edit: NoteSessionEdit }> = [];
		for (const rawFileEntry of metadata.files) {
			if (!isRecord(rawFileEntry)) continue;
			const rawFilePath = extractStringField(rawFileEntry, ["file", "path", "newFile", "movePath"]);
			if (!rawFilePath) continue;

			const kind = normalizeChangeKind(rawFileEntry.status, toolName);
			if (kind === "unchanged") continue;

			const patchText = typeof rawFileEntry.patch === "string"
				? rawFileEntry.patch
				: (typeof rawFileEntry.diff === "string" ? rawFileEntry.diff : undefined);
			const patchCounts = patchText ? countDiffLines(patchText) : null;

			const additions = typeof rawFileEntry.additions === "number"
				? rawFileEntry.additions
				: (patchCounts ? patchCounts.additions : null);
			const deletions = typeof rawFileEntry.deletions === "number"
				? rawFileEntry.deletions
				: (patchCounts ? patchCounts.deletions : null);

			// Exclude no-op edits where content did not actually change.
			if (typeof rawFileEntry.before === "string" && typeof rawFileEntry.after === "string" && rawFileEntry.before === rawFileEntry.after) {
				continue;
			}
			if (
				toolName === "edit"
				&& typeof input?.oldString === "string"
				&& typeof input?.newString === "string"
				&& input.oldString === input.newString
				&& (additions === null || additions === 0)
				&& (deletions === null || deletions === 0)
			) {
				continue;
			}
			const hasRealModification = kind === "added"
				|| kind === "deleted"
				|| kind === "renamed"
				|| (additions !== null && additions > 0)
				|| (deletions !== null && deletions > 0)
				|| Boolean(patchCounts?.hasHunkChanges);
			if (!hasRealModification) continue;

			const { preview, truncated } = buildDiffPreview(patchText);
			const summary = formatEditSummary(kind, toolName, additions, deletions);

			const targetPaths = new Set<string>([
				canonicalizeFilePath(rawFilePath, session.directory, options),
			]);
			const movePath = extractStringField(rawFileEntry, ["movePath", "newFile"]);
			if (movePath) {
				targetPaths.add(canonicalizeFilePath(movePath, session.directory, options));
			}

			for (const canonicalPath of targetPaths) {
				results.push({
					canonicalPath,
					edit: {
						sessionId: session.id,
						messageId: message.id,
						toolCallId,
						toolName,
						changeKind: kind,
						timestamp,
						additions,
						deletions,
						summary,
						diffPreview: preview,
						diffTruncated: truncated,
						reverted,
					},
				});
			}
		}
		return results;
	}

	// 2. Fallback for OpenCode v2 `write` (and single-diff `edit`) tool results that omit metadata.files.
	const rawTargetPath = extractStringField(metadata, ["file", "filepath", "filePath", "path"])
		?? extractStringField(input, ["path", "filePath", "file_path", "file"]);
	if (!rawTargetPath) return [];

	if (metadata?.unchanged === true || metadata?.changed === false) return [];

	const outputText = extractToolTextOutput(part);
	if (outputText && (NO_OP_OUTPUT_RE.test(outputText) || ERROR_OUTPUT_RE.test(outputText))) {
		return [];
	}

	const singlePatch = extractStringField(metadata, ["patch", "diff"]);
	if (singlePatch) {
		const counts = countDiffLines(singlePatch);
		const kind = normalizeChangeKind(metadata?.status, toolName);
		if (kind === "unchanged") return [];
		if (kind === "modified" && !counts.hasHunkChanges) return [];
		const { preview, truncated } = buildDiffPreview(singlePatch);
		return [{
			canonicalPath: canonicalizeFilePath(rawTargetPath, session.directory, options),
			edit: {
				sessionId: session.id,
				messageId: message.id,
				toolCallId,
				toolName,
				changeKind: kind,
				timestamp,
				additions: counts.additions,
				deletions: counts.deletions,
				summary: formatEditSummary(kind, toolName, counts.additions, counts.deletions),
				diffPreview: preview,
				diffTruncated: truncated,
				reverted,
			},
		}];
	}

	if (toolName === "write") {
		// In OpenCode v2.7+, `write` returns `state.content` confirming "Created file successfully: ..."
		// or "Wrote file successfully: ..." with metadata `{ truncated: false }`.
		const createdMatch = /\bcreated file\b/i.test(outputText);
		const wroteMatch = /\bwrote file\b|\bfile written\b|\bsuccessfully wrote\b/i.test(outputText);
		if (!createdMatch && !wroteMatch) return [];

		const changeKind: NoteEditChangeKind = createdMatch ? "added" : "modified";
		const writtenContent = typeof input?.content === "string" ? input.content : null;
		const { preview, truncated, lineCount } = buildWriteContentPreview(writtenContent, changeKind);
		const additions = changeKind === "added" && lineCount > 0 ? lineCount : null;
		return [{
			canonicalPath: canonicalizeFilePath(rawTargetPath, session.directory, options),
			edit: {
				sessionId: session.id,
				messageId: message.id,
				toolCallId,
				toolName,
				changeKind,
				timestamp,
				additions,
				deletions: null,
				summary: formatEditSummary(changeKind, toolName, additions, null, lineCount),
				diffPreview: preview,
				diffTruncated: truncated,
				reverted,
			},
		}];
	}

	return [];
}

export function extractEditsFromSessionMessages(
	session: OpencodeSession,
	messagesDesc: OpencodeV2Message[],
	options: PathCanonicalizationOptions & { truncatedMessages?: boolean } = {}
): Map<string, NoteSessionEdit[]> {
	const chronological = [...messagesDesc].reverse();
	const revertMessageId = session.revert?.messageID;
	const revertPartId = session.revert?.partID;
	const revertMessageIndex = revertMessageId
		? chronological.findIndex((msg) => msg.id === revertMessageId)
		: -1;
	const truncatedMessages = options.truncatedMessages ?? false;

	const editsByFile = new Map<string, NoteSessionEdit[]>();
	for (let msgIdx = 0; msgIdx < chronological.length; msgIdx += 1) {
		const message = chronological[msgIdx];
		if (message.type !== "assistant" || !Array.isArray(message.content)) continue;

		const revertPartIndex = (revertMessageIndex === msgIdx && revertPartId)
			? message.content.findIndex((part) => part.id === revertPartId || part.callID === revertPartId)
			: -1;

		for (let partIdx = 0; partIdx < message.content.length; partIdx += 1) {
			const part = message.content[partIdx];
			const reverted = isPartReverted(
				session,
				message,
				msgIdx,
				revertMessageIndex,
				part,
				partIdx,
				revertPartIndex,
				truncatedMessages
			);
			const extracted = extractFileEditsFromToolPart(session, message, part, reverted, options);
			for (const { canonicalPath, edit } of extracted) {
				const list = editsByFile.get(canonicalPath);
				if (list) list.push(edit);
				else editsByFile.set(canonicalPath, [edit]);
			}
		}
	}

	// Keep edits newest-first per file for direct UI display.
	for (const list of editsByFile.values()) {
		list.sort((a, b) => b.timestamp - a.timestamp);
	}
	return editsByFile;
}

function summarizeSessionEdits(edits: NoteSessionEdit[]): {
	summary: string;
	totalAdditions: number | null;
	totalDeletions: number | null;
	revertState: NoteSessionRevertState;
} {
	let additionsTotal = 0;
	let hasAdditions = false;
	let deletionsTotal = 0;
	let hasDeletions = false;
	let revertedCount = 0;

	for (const edit of edits) {
		if (edit.additions !== null) {
			additionsTotal += edit.additions;
			hasAdditions = true;
		}
		if (edit.deletions !== null) {
			deletionsTotal += edit.deletions;
			hasDeletions = true;
		}
		if (edit.reverted) {
			revertedCount += 1;
		}
	}

	const totalAdditions = hasAdditions ? additionsTotal : null;
	const totalDeletions = hasDeletions ? deletionsTotal : null;
	const revertState: NoteSessionRevertState = revertedCount === 0
		? "none"
		: revertedCount === edits.length
			? "all"
			: "partial";

	if (edits.length === 1) {
		return {
			summary: edits[0].summary,
			totalAdditions,
			totalDeletions,
			revertState,
		};
	}

	const delta = formatDelta(totalAdditions, totalDeletions);
	return {
		summary: delta ? `${edits.length} edits (${delta})` : `${edits.length} edits`,
		totalAdditions,
		totalDeletions,
		revertState,
	};
}

interface CachedSessionScan {
	fingerprint: string;
	editsByFile: Map<string, NoteSessionEdit[]>;
	messagesTruncated: boolean;
}

function sessionFingerprint(session: OpencodeSession): string {
	return [
		session.id,
		String(session.updated),
		session.revert?.messageID ?? "",
		session.revert?.partID ?? "",
	].join("|");
}

async function mapWithConcurrency<T, R>(
	items: T[],
	concurrency: number,
	worker: (item: T) => Promise<R>
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const runners = Array.from({ length: limit }, async () => {
		while (true) {
			const current = nextIndex;
			nextIndex += 1;
			if (current >= items.length) return;
			results[current] = await worker(items[current]);
		}
	});
	await Promise.all(runners);
	return results;
}

export class NoteSessionAttributionIndex {
	private readonly source: NoteAttributionSource;
	private readonly vaultRoot: string;
	private readonly maxSessions: number;
	private readonly maxMessagePagesPerSession: number;
	private readonly pageSize: number;
	private readonly concurrency: number | undefined;
	private readonly pathOptions: PathCanonicalizationOptions;
	private readonly sessionCache = new Map<string, CachedSessionScan>();

	constructor(options: NoteSessionAttributionOptions) {
		this.source = options.source;
		this.vaultRoot = options.vaultRoot;
		this.maxSessions = options.maxSessions ?? 50;
		this.maxMessagePagesPerSession = options.maxMessagePagesPerSession ?? 10;
		this.pageSize = options.pageSize ?? 50;
		this.concurrency = options.concurrency;
		this.pathOptions = {
			platform: options.platform,
			realpath: options.realpath,
		};
	}

	clearCache(): void {
		this.sessionCache.clear();
	}

	dispose(): void {
		this.sessionCache.clear();
		this.source.dispose?.();
	}

	async getSessionsForNote(
		noteRelativePath: string | null,
		options: {
			forceRefresh?: boolean;
			onProgress?: (progress: NoteAttributionProgress) => void;
		} = {}
	): Promise<NoteAttributionResult> {
		if (!noteRelativePath || !noteRelativePath.trim()) {
			return { status: "no-active-note" };
		}

		if (options.forceRefresh) {
			this.sessionCache.clear();
		}

		let generation: OpenCodeCliGeneration;
		try {
			const compatibility = await this.source.checkCompatibility();
			generation = compatibility.generation;
		} catch (error) {
			return {
				status: "unavailable",
				reason: sessionListErrorMessage(error),
				error,
			};
		}

		if (generation === "stable") {
			return {
				status: "unavailable",
				reason: "Per-note edit attribution requires OpenCode v2.",
				detail: "OpenCode v1 does not provide structured tool edit history.",
			};
		}

		const sessions: OpencodeSession[] = [];
		const seenSessionIds = new Set<string>();
		const seenCursors = new Set<string>();
		let sessionListTruncated = false;
		let cursor: string | undefined;

		try {
			while (sessions.length < this.maxSessions) {
				const remaining = this.maxSessions - sessions.length;
				const limit = Math.min(this.pageSize, remaining);
				const page = await this.source.listV2SessionsPage({ cursor, limit });
				let skippedInPage = false;
				for (const session of page.sessions) {
					if (seenSessionIds.has(session.id)) continue;
					seenSessionIds.add(session.id);
					if (!directoriesOverlap(this.vaultRoot, session.directory, this.pathOptions)) continue;
					if (sessions.length >= this.maxSessions) {
						skippedInPage = true;
						break;
					}
					sessions.push(session);
				}
				if (skippedInPage) {
					sessionListTruncated = true;
					break;
				}
				cursor = page.nextCursor;
				if (!cursor) break;
				if (seenCursors.has(cursor)) {
					sessionListTruncated = true;
					break;
				}
				seenCursors.add(cursor);
				if (sessions.length >= this.maxSessions) {
					sessionListTruncated = true;
					break;
				}
			}
		} catch (error) {
			return {
				status: "unavailable",
				reason: sessionListErrorMessage(error),
				error,
			};
		}

		sessions.sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id));

		const targetCanonicalPath = canonicalizeFilePath(noteRelativePath, this.vaultRoot, this.pathOptions);
		const concurrency = this.concurrency ?? this.source.preferredConcurrency ?? 4;
		const progressiveEntries: NoteSessionEntry[] = [];
		let completedCount = 0;

		const buildEntry = (session: OpencodeSession, matchedEdits: NoteSessionEdit[]): NoteSessionEntry => {
			const latestEdit = matchedEdits[0];
			const earliestEdit = matchedEdits[matchedEdits.length - 1];
			const rollup = summarizeSessionEdits(matchedEdits);
			return {
				session,
				edits: matchedEdits,
				latestEditAt: latestEdit.timestamp,
				earliestEditAt: earliestEdit.timestamp,
				totalAdditions: rollup.totalAdditions,
				totalDeletions: rollup.totalDeletions,
				summary: rollup.summary,
				diffPreview: latestEdit.diffPreview,
				diffTruncated: latestEdit.diffTruncated,
				revertState: rollup.revertState,
				latestMessageId: latestEdit.messageId,
				latestToolCallId: latestEdit.toolCallId,
			};
		};

		const sortEntries = (list: NoteSessionEntry[]): void => {
			list.sort((a, b) => (
				b.latestEditAt - a.latestEditAt
				|| b.session.updated - a.session.updated
				|| a.session.id.localeCompare(b.session.id)
			));
		};

		const scanOutcomes = await mapWithConcurrency(sessions, concurrency, async (session) => {
			const outcome = await this.scanSession(session);
			completedCount += 1;
			if (options.onProgress) {
				let matched = false;
				if (outcome.status === "ok") {
					const matchedEdits = outcome.editsByFile.get(targetCanonicalPath);
					if (matchedEdits && matchedEdits.length > 0) {
						progressiveEntries.push(buildEntry(session, matchedEdits));
						sortEntries(progressiveEntries);
						matched = true;
					}
				}
				if (matched || completedCount === 1 || completedCount % 8 === 0 || completedCount === sessions.length) {
					options.onProgress({
						notePath: noteRelativePath,
						entries: [...progressiveEntries],
						scannedSessions: completedCount,
						totalSessions: sessions.length,
					});
				}
			}
			return outcome;
		});

		const entries: NoteSessionEntry[] = [];
		let failedSessionCount = 0;
		let truncatedMessageSessionCount = 0;
		let firstScanError: unknown;

		for (let i = 0; i < sessions.length; i += 1) {
			const session = sessions[i];
			const outcome = scanOutcomes[i];
			if (outcome.status === "failed") {
				failedSessionCount += 1;
				if (firstScanError === undefined) firstScanError = outcome.error;
				continue;
			}
			if (outcome.messagesTruncated) {
				truncatedMessageSessionCount += 1;
			}
			const matchedEdits = outcome.editsByFile.get(targetCanonicalPath);
			if (!matchedEdits || matchedEdits.length === 0) continue;

			entries.push(buildEntry(session, matchedEdits));
		}

		if (sessions.length > 0 && failedSessionCount === sessions.length) {
			return {
				status: "unavailable",
				reason: "Could not read OpenCode session history.",
				detail: firstScanError instanceof Error ? firstScanError.message : undefined,
				error: firstScanError,
			};
		}

		sortEntries(entries);

		const incompleteReasons: string[] = [];
		if (sessionListTruncated) {
			incompleteReasons.push(`Scanned the ${this.maxSessions} most recent sessions; older sessions were not checked.`);
		}
		if (truncatedMessageSessionCount > 0) {
			incompleteReasons.push(
				truncatedMessageSessionCount === 1
					? "1 session exceeded the message history scan limit."
					: `${truncatedMessageSessionCount} sessions exceeded the message history scan limit.`
			);
		}
		if (failedSessionCount > 0) {
			incompleteReasons.push(
				failedSessionCount === 1
					? "Could not read message history for 1 session."
					: `Could not read message history for ${failedSessionCount} sessions.`
			);
		}

		return {
			status: "ready",
			notePath: noteRelativePath,
			entries,
			completeness: incompleteReasons.length > 0 ? "partial" : "complete",
			incompleteReasons,
			scannedSessions: sessions.length,
		};
	}

	private async scanSession(
		session: OpencodeSession
	): Promise<
		| { status: "ok"; editsByFile: Map<string, NoteSessionEdit[]>; messagesTruncated: boolean }
		| { status: "failed"; error: unknown }
	> {
		const fingerprint = sessionFingerprint(session);
		const cached = this.sessionCache.get(session.id);
		if (cached && cached.fingerprint === fingerprint) {
			return {
				status: "ok",
				editsByFile: cached.editsByFile,
				messagesTruncated: cached.messagesTruncated,
			};
		}

		const messages: OpencodeV2Message[] = [];
		const seenCursors = new Set<string>();
		let cursor: string | undefined;
		let pagesFetched = 0;
		let messagesTruncated = false;

		try {
			while (pagesFetched < this.maxMessagePagesPerSession) {
				const page = await this.source.listV2SessionMessagesPage(session.id, {
					cursor,
					limit: this.pageSize,
				});
				messages.push(...page.messages);
				pagesFetched += 1;
				cursor = page.nextCursor;
				if (!cursor) break;
				if (seenCursors.has(cursor) || pagesFetched >= this.maxMessagePagesPerSession) {
					messagesTruncated = true;
					break;
				}
				seenCursors.add(cursor);
			}
		} catch (error) {
			return { status: "failed", error };
		}

		const editsByFile = extractEditsFromSessionMessages(session, messages, {
			...this.pathOptions,
			truncatedMessages: messagesTruncated,
		});
		this.sessionCache.set(session.id, {
			fingerprint,
			editsByFile,
			messagesTruncated,
		});
		return { status: "ok", editsByFile, messagesTruncated };
	}
}
