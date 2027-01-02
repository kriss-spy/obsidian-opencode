import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
	buildDiffPreview,
	canonicalizeFilePath,
	extractEditsFromSessionMessages,
	NoteAttributionSource,
	NoteSessionAttributionIndex,
} from "./noteSessionAttribution";
import { CliNotFoundError, OpencodeSession, OpencodeV2Message } from "../utils/opencode";

function makeSession(overrides: Partial<OpencodeSession> & { id: string }): OpencodeSession {
	return {
		title: `Session ${overrides.id}`,
		created: 1_000,
		updated: 2_000,
		projectId: "proj_1",
		directory: "/vault",
		...overrides,
	};
}

function makeEditMessage(options: {
	id: string;
	created: number;
	completed?: number;
	toolName?: string;
	toolCallId?: string;
	status?: string;
	files?: Array<Record<string, unknown>>;
	input?: Record<string, unknown>;
	content?: Array<{ type?: string; text?: string }>;
	metadata?: Record<string, unknown>;
	reverted?: boolean;
	error?: unknown;
	isError?: boolean;
}): OpencodeV2Message {
	const metadata: Record<string, unknown> = { ...(options.metadata ?? {}) };
	if (options.files !== undefined) {
		metadata.files = options.files;
	}
	return {
		id: options.id,
		type: "assistant",
		reverted: options.reverted,
		time: { created: options.created, completed: options.completed ?? options.created },
		content: [{
			type: "tool",
			id: options.toolCallId ?? `call_${options.id}`,
			name: options.toolName ?? "edit",
			state: {
				status: options.status ?? "completed",
				error: options.error,
				isError: options.isError,
				input: options.input,
				content: options.content,
				metadata,
			},
		}],
	};
}

describe("buildDiffPreview", () => {
	it("strips boilerplate diff headers and truncates long patches", () => {
		const patch = [
			"Index: /vault/Notes/plan.md",
			"===================================================================",
			"--- /vault/Notes/plan.md",
			"+++ /vault/Notes/plan.md",
			"@@ -1,3 +1,4 @@",
			" # Plan",
			"-Old line",
			"+New line",
			"+Second line",
			"\\ No newline at end of file",
		].join("\n");

		expect(buildDiffPreview(patch, 3)).toEqual({
			preview: "@@ -1,3 +1,4 @@\n # Plan\n-Old line",
			truncated: true,
		});
		expect(buildDiffPreview(patch, 10)).toEqual({
			preview: "@@ -1,3 +1,4 @@\n # Plan\n-Old line\n+New line\n+Second line",
			truncated: false,
		});
	});
});

describe("extractEditsFromSessionMessages", () => {
	it("includes successful edit, patch, and write results while excluding read-only, mentions, failed, and no-op writes", () => {
		const session = makeSession({ id: "ses_1", directory: "/vault" });
		const messagesDesc: OpencodeV2Message[] = [
			// Failed edit -> excluded
			makeEditMessage({
				id: "msg_6",
				created: 6_000,
				status: "error",
				files: [{ file: "Notes/plan.md", status: "modified", additions: 2, deletions: 0, patch: "+fail" }],
			}),
			// Pending/running edit -> excluded
			makeEditMessage({
				id: "msg_5",
				created: 5_000,
				status: "running",
				files: [{ file: "Notes/plan.md", status: "modified", additions: 1, deletions: 0, patch: "+wip" }],
			}),
			// No-op edit (+0 -0 on modified) -> excluded
			makeEditMessage({
				id: "msg_4",
				created: 4_000,
				files: [{ file: "Notes/plan.md", status: "modified", additions: 0, deletions: 0, patch: "" }],
			}),
			// No-op write (identical content text) -> excluded
			makeEditMessage({
				id: "msg_3b",
				created: 3_500,
				toolName: "write",
				input: { path: "Notes/plan.md", content: "same" },
				content: [{ type: "text", text: "No changes made: identical content" }],
				metadata: { truncated: false },
			}),
			// Read-only tool & filename mention -> excluded
			{
				id: "msg_3",
				type: "assistant",
				time: { created: 3_000 },
				content: [
					{ type: "text", text: "I read Notes/plan.md and checked its contents." },
					{
						type: "tool",
						id: "call_read",
						name: "read",
						state: {
							status: "completed",
							input: { path: "Notes/plan.md" },
							metadata: { files: [{ file: "Notes/plan.md", status: "modified", additions: 1 }] },
						},
					},
					{
						type: "tool",
						id: "call_bash",
						name: "bash",
						state: {
							status: "completed",
							input: { command: "cat Notes/plan.md" },
							output: "Notes/plan.md",
						},
					},
				],
			},
			// Real v2.7 write tool without metadata.files -> included
			makeEditMessage({
				id: "msg_2",
				created: 2_000,
				toolName: "write",
				input: { path: "/vault/Notes/plan.md", content: "# Plan\nInitial draft" },
				content: [{ type: "text", text: "Created file successfully: /vault/Notes/plan.md" }],
				metadata: { truncated: false },
			}),
			// Real edit with metadata.files -> included
			makeEditMessage({
				id: "msg_1",
				created: 1_500,
				toolName: "edit",
				files: [{
					file: "Notes/plan.md",
					status: "modified",
					additions: 2,
					deletions: 1,
					patch: "@@ -1,2 +1,3 @@\n # Plan\n-Old\n+New\n+Extra",
				}],
			}),
		];

		const byFile = extractEditsFromSessionMessages(session, messagesDesc, {
			platform: "linux",
			realpath: (p) => p,
		});
		const edits = byFile.get("/vault/Notes/plan.md") ?? [];
		expect(edits).toHaveLength(2);
		expect(edits[0]).toMatchObject({
			messageId: "msg_2",
			toolName: "write",
			changeKind: "added",
			summary: "Created (+2)",
			diffPreview: "+ # Plan\n+ Initial draft",
			reverted: false,
		});
		expect(edits[1]).toMatchObject({
			messageId: "msg_1",
			toolName: "edit",
			changeKind: "modified",
			additions: 2,
			deletions: 1,
			summary: "Edited (+2 / -1)",
			diffPreview: "@@ -1,2 +1,3 @@\n # Plan\n-Old\n+New\n+Extra",
			reverted: false,
		});
	});

	it("marks edits at or after session.revert.messageID as reverted while keeping earlier edits active", () => {
		const session = makeSession({
			id: "ses_rev",
			directory: "/vault",
			revert: { messageID: "msg_user_2" },
		});
		const messagesDesc: OpencodeV2Message[] = [
			makeEditMessage({
				id: "msg_asst_2",
				created: 4_000,
				files: [{ file: "Notes/plan.md", status: "modified", additions: 3, deletions: 0, patch: "+reverted" }],
			}),
			{ id: "msg_user_2", type: "user", time: { created: 3_000 }, text: "Try something else" },
			makeEditMessage({
				id: "msg_asst_1",
				created: 2_000,
				files: [{ file: "Notes/plan.md", status: "modified", additions: 1, deletions: 0, patch: "+kept" }],
			}),
			{ id: "msg_user_1", type: "user", time: { created: 1_000 }, text: "First edit" },
		];

		const byFile = extractEditsFromSessionMessages(session, messagesDesc, {
			platform: "linux",
			realpath: (p) => p,
		});
		const edits = byFile.get("/vault/Notes/plan.md") ?? [];
		expect(edits).toHaveLength(2);
		expect(edits[0]).toMatchObject({ messageId: "msg_asst_2", reverted: true });
		expect(edits[1]).toMatchObject({ messageId: "msg_asst_1", reverted: false });
	});

	it("handles revert.partID within the reverted message", () => {
		const session = makeSession({
			id: "ses_part_rev",
			directory: "/vault",
			revert: { messageID: "msg_asst_1", partID: "call_2" },
		});
		const messagesDesc: OpencodeV2Message[] = [{
			id: "msg_asst_1",
			type: "assistant",
			time: { created: 2_000 },
			content: [
				{
					type: "tool",
					id: "call_1",
					name: "edit",
					state: {
						status: "completed",
						time: { completed: 2_100 },
						metadata: { files: [{ file: "Notes/plan.md", status: "modified", additions: 1, deletions: 0, patch: "+first" }] },
					},
				},
				{
					type: "tool",
					id: "call_2",
					name: "edit",
					state: {
						status: "completed",
						time: { completed: 2_200 },
						metadata: { files: [{ file: "Notes/plan.md", status: "modified", additions: 1, deletions: 0, patch: "+second" }] },
					},
				},
			],
		}];

		const edits = extractEditsFromSessionMessages(session, messagesDesc, {
			platform: "linux",
			realpath: (p) => p,
		}).get("/vault/Notes/plan.md") ?? [];
		expect(edits).toHaveLength(2);
		expect(edits[0]).toMatchObject({ toolCallId: "call_2", reverted: true });
		expect(edits[1]).toMatchObject({ toolCallId: "call_1", reverted: false });
	});

	it("excludes unchanged edit where oldString equals newString and excludes error metadata", () => {
		const session = makeSession({ id: "ses_noop", directory: "/vault" });
		const messagesDesc: OpencodeV2Message[] = [
			makeEditMessage({
				id: "msg_same",
				created: 2_000,
				input: { path: "Notes/plan.md", oldString: "abc", newString: "abc" },
				files: [{ file: "Notes/plan.md", status: "modified", additions: 0, deletions: 0 }],
			}),
			makeEditMessage({
				id: "msg_before_after",
				created: 2_100,
				files: [{ file: "Notes/plan.md", status: "modified", before: "same", after: "same", additions: 1 }],
			}),
			makeEditMessage({
				id: "msg_err_flag",
				created: 2_200,
				isError: true,
				files: [{ file: "Notes/plan.md", status: "modified", additions: 5, deletions: 0, patch: "+err" }],
			}),
		];

		const byFile = extractEditsFromSessionMessages(session, messagesDesc, {
			platform: "linux",
			realpath: (p) => p,
		});
		expect(byFile.size).toBe(0);
	});
});

describe("canonicalizeFilePath", () => {
	it("normalizes Windows paths case-insensitively and separates matching basenames in different folders", () => {
		const first = canonicalizeFilePath("Notes\\Plan.md", "C:\\Users\\Alice\\Vault", {
			platform: "win32",
			realpath: (p) => p,
		});
		const second = canonicalizeFilePath("c:/users/alice/vault/notes/plan.md", "C:\\Users\\Alice\\Vault", {
			platform: "win32",
			realpath: (p) => p,
		});
		const other = canonicalizeFilePath("Archive\\Plan.md", "C:\\Users\\Alice\\Vault", {
			platform: "win32",
			realpath: (p) => p,
		});
		expect(first).toBe(second);
		expect(first).not.toBe(other);
	});

	it("matches notes across symlinked vault directories including deleted or moved files", () => {
		const root = mkdtempSync(path.join(tmpdir(), "opencode-note-attr-"));
		try {
			const vault = path.join(root, "vault");
			const alias = path.join(root, "alias");
			mkdirSync(path.join(vault, "Notes"), { recursive: true });
			writeFileSync(path.join(vault, "Notes", "Live.md"), "# Live");
			symlinkSync(vault, alias, process.platform === "win32" ? "junction" : "dir");

			const realVault = realpathSync(vault);
			expect(canonicalizeFilePath("Notes/Live.md", alias)).toBe(
				canonicalizeFilePath(path.join(realVault, "Notes", "Live.md"), realVault)
			);
			// Even when the leaf file does not exist on disk yet, parent symlink resolves identically.
			expect(canonicalizeFilePath("Notes/Deleted.md", alias)).toBe(
				canonicalizeFilePath("Notes/Deleted.md", realVault)
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("NoteSessionAttributionIndex", () => {
	function createFakeSource(config: {
		generation?: "stable" | "v2" | "v2-preview";
		compatibilityError?: Error;
		sessionPages?: Array<{ sessions: OpencodeSession[]; nextCursor?: string }>;
		sessionListError?: Error;
		messagesBySession?: Record<string, Array<{ messages: OpencodeV2Message[]; nextCursor?: string }> | Error>;
	}): NoteAttributionSource & {
		listV2SessionsPage: ReturnType<typeof vi.fn>;
		listV2SessionMessagesPage: ReturnType<typeof vi.fn>;
	} {
		const sessionPages = config.sessionPages ?? [{ sessions: [] }];
		const listV2SessionsPage = vi.fn(async (options?: { cursor?: string }) => {
			if (config.sessionListError) throw config.sessionListError;
			const pageIndex = options?.cursor ? Number(options.cursor) : 0;
			return sessionPages[pageIndex] ?? { sessions: [] };
		});
		const listV2SessionMessagesPage = vi.fn(async (sessionId: string, options?: { cursor?: string }) => {
			const entry = config.messagesBySession?.[sessionId];
			if (entry instanceof Error) throw entry;
			const pages = entry ?? [{ messages: [] }];
			const pageIndex = options?.cursor ? Number(options.cursor) : 0;
			return pages[pageIndex] ?? { messages: [] };
		});
		return {
			checkCompatibility: async () => {
				if (config.compatibilityError) throw config.compatibilityError;
				return { generation: config.generation ?? "v2" };
			},
			listV2SessionsPage,
			listV2SessionMessagesPage,
		};
	}

	it("returns no-active-note when no note path is active", async () => {
		const source = createFakeSource({});
		const index = new NoteSessionAttributionIndex({ source, vaultRoot: "/vault", platform: "linux", realpath: (p) => p });
		await expect(index.getSessionsForNote(null)).resolves.toEqual({ status: "no-active-note" });
		await expect(index.getSessionsForNote("   ")).resolves.toEqual({ status: "no-active-note" });
	});

	it("reports unavailable history for OpenCode v1 instead of falsely claiming no edits", async () => {
		const source = createFakeSource({ generation: "stable" });
		const index = new NoteSessionAttributionIndex({ source, vaultRoot: "/vault", platform: "linux", realpath: (p) => p });
		const result = await index.getSessionsForNote("Notes/plan.md");
		expect(result.status).toBe("unavailable");
		if (result.status === "unavailable") {
			expect(result.reason).toContain("OpenCode v2");
		}
	});

	it("reports unavailable history when the CLI fails to run", async () => {
		const source = createFakeSource({ compatibilityError: new CliNotFoundError("opencode") });
		const index = new NoteSessionAttributionIndex({ source, vaultRoot: "/vault", platform: "linux", realpath: (p) => p });
		const result = await index.getSessionsForNote("Notes/plan.md");
		expect(result.status).toBe("unavailable");
		if (result.status === "unavailable") {
			expect(result.reason).toContain("could not be found");
		}
	});

	it("orders multiple editing sessions newest-activity-first, excludes read-only sessions, and caches scans across note switches", async () => {
		const sesOlder = makeSession({ id: "ses_older", title: "Early outline", updated: 5_000 });
		const sesNewer = makeSession({ id: "ses_newer", title: "Polish conclusions", updated: 4_000 });
		const sesReadOnly = makeSession({ id: "ses_readonly", title: "Review only", updated: 9_000 });
		const sesReverted = makeSession({
			id: "ses_reverted",
			title: "Rolled back rewrite",
			updated: 7_000,
			revert: { messageID: "msg_rev_1" },
		});

		const source = createFakeSource({
			sessionPages: [{ sessions: [sesReadOnly, sesReverted, sesOlder, sesNewer] }],
			messagesBySession: {
				ses_older: [{
					messages: [
						makeEditMessage({
							id: "msg_old_2",
							created: 3_000,
							files: [{ file: "Notes/plan.md", status: "modified", additions: 4, deletions: 1, patch: "+line" }],
						}),
						makeEditMessage({
							id: "msg_old_1",
							created: 1_500,
							files: [{ file: "Notes/plan.md", status: "added", additions: 10, deletions: 0, patch: "+init" }],
						}),
					],
				}],
				ses_newer: [{
					messages: [
						makeEditMessage({
							id: "msg_new_1",
							created: 8_000,
							files: [{ file: "./Notes/plan.md", status: "modified", additions: 2, deletions: 2, patch: "-a\n+b" }],
						}),
						makeEditMessage({
							id: "msg_other_note",
							created: 8_500,
							files: [{ file: "Notes/other.md", status: "modified", additions: 1, deletions: 0, patch: "+x" }],
						}),
					],
				}],
				ses_readonly: [{
					messages: [{
						id: "msg_ro_1",
						type: "assistant",
						time: { created: 9_000 },
						content: [
							{ type: "text", text: "Notes/plan.md looks great" },
							{ type: "tool", id: "call_ro", name: "read", state: { status: "completed", input: { path: "Notes/plan.md" } } },
						],
					}],
				}],
				ses_reverted: [{
					messages: [
						makeEditMessage({
							id: "msg_rev_1",
							created: 6_000,
							files: [{ file: "/vault/Notes/plan.md", status: "modified", additions: 5, deletions: 3, patch: "-old\n+reverted" }],
						}),
					],
				}],
			},
		});

		const index = new NoteSessionAttributionIndex({
			source,
			vaultRoot: "/vault",
			platform: "linux",
			realpath: (p) => p,
		});

		const planResult = await index.getSessionsForNote("Notes/plan.md");
		expect(planResult.status).toBe("ready");
		if (planResult.status !== "ready") return;

		expect(planResult.completeness).toBe("complete");
		expect(planResult.entries.map((e) => e.session.id)).toEqual(["ses_newer", "ses_reverted", "ses_older"]);
		expect(planResult.entries[0]).toMatchObject({
			latestEditAt: 8_000,
			summary: "Edited (+2 / -2)",
			revertState: "none",
			latestMessageId: "msg_new_1",
		});
		expect(planResult.entries[1]).toMatchObject({
			latestEditAt: 6_000,
			revertState: "all",
		});
		expect(planResult.entries[2]).toMatchObject({
			latestEditAt: 3_000,
			earliestEditAt: 1_500,
			summary: "2 edits (+14 / -1)",
			revertState: "none",
		});

		// Switching to another note reuses cached session message scans without re-querying messages.
		expect(source.listV2SessionMessagesPage).toHaveBeenCalledTimes(4);
		const otherResult = await index.getSessionsForNote("Notes/other.md");
		expect(source.listV2SessionMessagesPage).toHaveBeenCalledTimes(4);
		expect(otherResult.status).toBe("ready");
		if (otherResult.status === "ready") {
			expect(otherResult.entries.map((e) => e.session.id)).toEqual(["ses_newer"]);
		}
	});

	it("marks history as partial when session scan or message pages are truncated or a session fails", async () => {
		const ses1 = makeSession({ id: "ses_1", updated: 3_000 });
		const ses2 = makeSession({ id: "ses_2", updated: 2_000 });
		const source = createFakeSource({
			sessionPages: [
				{ sessions: [ses1, ses2], nextCursor: "1" },
				{ sessions: [makeSession({ id: "ses_3", updated: 1_000 })] },
			],
			messagesBySession: {
				ses_1: [{ messages: [], nextCursor: "1" }, { messages: [] }],
				ses_2: new Error("corrupt session"),
			},
		});

		const index = new NoteSessionAttributionIndex({
			source,
			vaultRoot: "/vault",
			maxSessions: 2,
			maxMessagePagesPerSession: 1,
			platform: "linux",
			realpath: (p) => p,
		});

		const result = await index.getSessionsForNote("Notes/plan.md");
		expect(result.status).toBe("ready");
		if (result.status !== "ready") return;
		expect(result.entries).toEqual([]);
		expect(result.completeness).toBe("partial");
		expect(result.incompleteReasons).toEqual([
			"Scanned the 2 most recent sessions; older sessions were not checked.",
			"1 session exceeded the message history scan limit.",
			"Could not read message history for 1 session.",
		]);
	});

	it("returns unavailable if every scanned session fails to read message history", async () => {
		const source = createFakeSource({
			sessionPages: [{ sessions: [makeSession({ id: "ses_broken" })] }],
			messagesBySession: { ses_broken: new Error("server refused") },
		});
		const index = new NoteSessionAttributionIndex({
			source,
			vaultRoot: "/vault",
			platform: "linux",
			realpath: (p) => p,
		});

		const result = await index.getSessionsForNote("Notes/plan.md");
		expect(result.status).toBe("unavailable");
	});
});
