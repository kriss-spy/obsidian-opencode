import { describe, expect, it, vi } from "vitest";
import type { TFile, WorkspaceLeaf } from "obsidian";
import { NoteAttributionResult, NoteSessionAttributionIndex, NoteSessionEntry } from "../modules/noteSessionAttribution";
import { NoteSessionsPluginHost, OpencodeNoteSessionsView, SessionEditNavigationContext } from "./noteSessionsView";

class FakeElement {
	readonly tagName: string;
	readonly children: FakeElement[] = [];
	readonly classes = new Set<string>();
	readonly attributes = new Map<string, string>();
	readonly listeners = new Map<string, Array<(event: Event) => void>>();
	textContent = "";

	constructor(tagName: string) {
		this.tagName = tagName.toLowerCase();
	}

	empty(): void {
		this.children.length = 0;
		this.textContent = "";
	}

	addClass(...cls: string[]): void {
		for (const item of cls) {
			for (const token of item.split(/\s+/).filter(Boolean)) {
				this.classes.add(token);
			}
		}
	}

	removeClass(...cls: string[]): void {
		for (const item of cls) {
			for (const token of item.split(/\s+/).filter(Boolean)) {
				this.classes.delete(token);
			}
		}
	}

	toggleClass(cls: string, force: boolean): void {
		if (force) this.addClass(cls);
		else this.removeClass(cls);
	}

	hasClass(cls: string): boolean {
		return this.classes.has(cls);
	}

	setText(text: string): void {
		this.textContent = text;
	}

	setAttribute(name: string, value: string): void {
		this.attributes.set(name, value);
	}

	getAttribute(name: string): string | null {
		return this.attributes.get(name) ?? null;
	}

	removeAttribute(name: string): void {
		this.attributes.delete(name);
	}

	addEventListener(type: string, handler: (event: Event) => void): void {
		const list = this.listeners.get(type) ?? [];
		list.push(handler);
		this.listeners.set(type, list);
	}

	removeEventListener(type: string, handler: (event: Event) => void): void {
		const list = this.listeners.get(type);
		if (!list) return;
		const index = list.indexOf(handler);
		if (index >= 0) list.splice(index, 1);
	}

	click(): void {
		for (const handler of [...(this.listeners.get("click") ?? [])]) {
			handler({} as Event);
		}
	}

	private appendElement(tag: string, options?: { cls?: string | string[]; text?: string; attr?: Record<string, string> }): FakeElement {
		const child = new FakeElement(tag);
		if (options?.cls) {
			const list = Array.isArray(options.cls) ? options.cls : [options.cls];
			child.addClass(...list);
		}
		if (options?.text !== undefined) {
			child.setText(options.text);
		}
		if (options?.attr) {
			for (const [key, value] of Object.entries(options.attr)) {
				child.setAttribute(key, value);
			}
		}
		this.children.push(child);
		return child;
	}

	createEl(tag: string, options?: { cls?: string | string[]; text?: string; attr?: Record<string, string> }): FakeElement {
		return this.appendElement(tag, options);
	}

	createDiv(options?: { cls?: string | string[]; text?: string; attr?: Record<string, string> }): FakeElement {
		return this.appendElement("div", options);
	}

	createSpan(options?: { cls?: string | string[]; text?: string; attr?: Record<string, string> }): FakeElement {
		return this.appendElement("span", options);
	}

	findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
		const matches: FakeElement[] = [];
		const visit = (node: FakeElement) => {
			if (predicate(node)) matches.push(node);
			for (const child of node.children) visit(child);
		};
		visit(this);
		return matches;
	}

	findByClass(cls: string): FakeElement[] {
		return this.findAll((el) => el.hasClass(cls));
	}

	allText(): string {
		const parts: string[] = [];
		const visit = (node: FakeElement) => {
			if (node.textContent) parts.push(node.textContent);
			for (const child of node.children) visit(child);
		};
		visit(this);
		return parts.join("\n");
	}
}

vi.mock("obsidian", () => {
	class MockComponent {
		private cleanups: Array<() => void> = [];
		private children: MockComponent[] = [];

		register(fn: () => void): void {
			this.cleanups.push(fn);
		}

		registerEvent(ref: { off?: () => void }): void {
			this.register(() => ref?.off?.());
		}

		registerDomEvent(el: FakeElement, type: string, handler: (event: Event) => void): void {
			el.addEventListener(type, handler);
			this.register(() => el.removeEventListener(type, handler));
		}

		addChild<T extends MockComponent>(child: T): T {
			this.children.push(child);
			return child;
		}

		removeChild<T extends MockComponent>(child: T): T {
			const idx = this.children.indexOf(child);
			if (idx >= 0) this.children.splice(idx, 1);
			child.unload();
			return child;
		}

		unload(): void {
			for (const child of [...this.children]) child.unload();
			this.children.length = 0;
			for (const cleanup of [...this.cleanups]) cleanup();
			this.cleanups.length = 0;
		}
	}

	class MockItemView extends MockComponent {
		app: unknown;
		leaf: unknown;
		containerEl: FakeElement;

		constructor(leaf: { app?: unknown }) {
			super();
			this.leaf = leaf;
			this.app = leaf.app;
			this.containerEl = new FakeElement("div");
			this.containerEl.createDiv({ cls: "view-header" });
			this.containerEl.createDiv({ cls: "view-content" });
		}
	}

	class MockTFile {
		path: string;
		constructor(filePath: string) {
			this.path = filePath;
		}
	}

	return {
		Component: MockComponent,
		ItemView: MockItemView,
		TFile: MockTFile,
		setIcon: vi.fn(),
		moment: (ts: number) => ({
			format: () => new Date(ts).toISOString().slice(0, 16).replace("T", " "),
		}),
	};
});

async function createTestHarness(initialFilePath: string | null, handler: (notePath: string | null, options?: { forceRefresh?: boolean }) => Promise<NoteAttributionResult>) {
	const { TFile: MockTFile } = await import("obsidian");
	let activeFile: TFile | null = initialFilePath ? new (MockTFile as unknown as new (p: string) => TFile)(initialFilePath) : null;
	const workspaceListeners = new Map<string, Array<(...args: unknown[]) => void>>();
	const vaultListeners = new Map<string, Array<(...args: unknown[]) => void>>();

	const app = {
		workspace: {
			getActiveFile: () => activeFile,
			on: (event: string, cb: (...args: unknown[]) => void) => {
				const list = workspaceListeners.get(event) ?? [];
				list.push(cb);
				workspaceListeners.set(event, list);
				return {
					off: () => {
						const idx = list.indexOf(cb);
						if (idx >= 0) list.splice(idx, 1);
					},
				};
			},
		},
		vault: {
			on: (event: string, cb: (...args: unknown[]) => void) => {
				const list = vaultListeners.get(event) ?? [];
				list.push(cb);
				vaultListeners.set(event, list);
				return {
					off: () => {
						const idx = list.indexOf(cb);
						if (idx >= 0) list.splice(idx, 1);
					},
				};
			},
		},
	};

	const openedContexts: SessionEditNavigationContext[] = [];
	const openSettings = vi.fn();
	const getSessionsForNote = vi.fn(handler);

	const plugin: NoteSessionsPluginHost = {
		vaultRoot: "/vault",
		settings: {
			opencodePath: "opencode",
			defaultWorkingDirectory: "",
			environmentVariables: {},
		},
		openSettings,
		openSessionFromNoteHistory: async (context) => {
			openedContexts.push(context);
		},
		createNoteAttributionIndex: () => ({
			getSessionsForNote,
			clearCache: vi.fn(),
		}) as unknown as NoteSessionAttributionIndex,
	};

	const leaf = { app } as unknown as WorkspaceLeaf;
	const view = new OpencodeNoteSessionsView(leaf, plugin);
	const root = (view.containerEl as unknown as FakeElement).children[1];

	return {
		view,
		root,
		openedContexts,
		openSettings,
		getSessionsForNote,
		setActiveFile: (nextPath: string | null) => {
			activeFile = nextPath ? new (MockTFile as unknown as new (p: string) => TFile)(nextPath) : null;
			for (const cb of [...(workspaceListeners.get("file-open") ?? [])]) {
				cb(activeFile);
			}
		},
		emitRename: (oldPath: string, nextPath: string) => {
			const renamed = new (MockTFile as unknown as new (p: string) => TFile)(nextPath);
			activeFile = renamed;
			for (const cb of [...(vaultListeners.get("rename") ?? [])]) {
				cb(renamed, oldPath);
			}
		},
	};
}

function makeEntry(overrides: Partial<NoteSessionEntry> = {}): NoteSessionEntry {
	return {
		session: {
			id: "ses_1",
			title: "Refine architecture notes",
			created: 1_700_000_000_000,
			updated: 1_700_000_120_000,
			projectId: "proj_1",
			directory: "/vault",
		},
		edits: [{
			sessionId: "ses_1",
			messageId: "msg_latest",
			toolCallId: "call_latest",
			toolName: "edit",
			changeKind: "modified",
			timestamp: 1_700_000_120_000,
			additions: 3,
			deletions: 1,
			summary: "Edited (+3 / -1)",
			diffPreview: "@@ -1,2 +1,4 @@\n-Old\n+New",
			diffTruncated: false,
			reverted: false,
		}],
		latestEditAt: 1_700_000_120_000,
		earliestEditAt: 1_700_000_120_000,
		totalAdditions: 3,
		totalDeletions: 1,
		summary: "Edited (+3 / -1)",
		diffPreview: "@@ -1,2 +1,4 @@\n-Old\n+New",
		diffTruncated: false,
		revertState: "none",
		latestMessageId: "msg_latest",
		latestToolCallId: "call_latest",
		...overrides,
	};
}

describe("OpencodeNoteSessionsView", () => {
	it("shows a helpful empty state when no note is active", async () => {
		const harness = await createTestHarness(null, async () => ({ status: "no-active-note" }));
		await harness.view.onOpen();

		expect(harness.root.allText()).toContain("No active note");
		expect(harness.root.allText()).toContain("Open a note to see which sessions changed it.");
		expect(harness.getSessionsForNote).not.toHaveBeenCalled();
	});

	it("distinguishes complete empty history from partial history and unavailable history", async () => {
		let nextResult: NoteAttributionResult = {
			status: "ready",
			notePath: "Notes/clean.md",
			entries: [],
			completeness: "complete",
			incompleteReasons: [],
			scannedSessions: 5,
		};
		const harness = await createTestHarness("Notes/clean.md", async () => nextResult);
		await harness.view.onOpen();
		expect(harness.root.allText()).toContain("No recorded session edits");
		expect(harness.root.findByClass("opencode-note-sessions-notice")).toHaveLength(0);

		nextResult = {
			status: "ready",
			notePath: "Notes/clean.md",
			entries: [],
			completeness: "partial",
			incompleteReasons: ["Scanned the 50 most recent sessions; older sessions were not checked."],
			scannedSessions: 50,
		};
		await harness.view.refresh(true);
		expect(harness.root.allText()).toContain("Partial history");
		expect(harness.root.allText()).toContain("No recorded edits found in scanned history");
		expect(harness.root.allText()).toContain("older sessions were not checked");

		nextResult = {
			status: "unavailable",
			reason: "Per-note edit attribution requires OpenCode v2.",
			detail: "OpenCode v1 does not provide structured tool edit history.",
		};
		await harness.view.refresh(true);
		expect(harness.root.allText()).toContain("Session history unavailable");
		expect(harness.root.allText()).toContain("Per-note edit attribution requires OpenCode v2.");

		const settingsBtn = harness.root.findAll((el) => el.tagName === "button" && el.textContent === "Open settings")[0];
		settingsBtn.click();
		expect(harness.openSettings).toHaveBeenCalledOnce();
	});

	it("renders session entries with diff preview, reverted badges, expandable edits, and opens with message context", async () => {
		const multiEditEntry = makeEntry({
			edits: [
				{
					sessionId: "ses_1",
					messageId: "msg_2",
					toolCallId: "call_2",
					toolName: "edit",
					changeKind: "modified",
					timestamp: 1_700_000_200_000,
					additions: 2,
					deletions: 0,
					summary: "Edited (+2)",
					diffPreview: "+Second change",
					diffTruncated: false,
					reverted: true,
				},
				{
					sessionId: "ses_1",
					messageId: "msg_1",
					toolCallId: "call_1",
					toolName: "write",
					changeKind: "added",
					timestamp: 1_700_000_100_000,
					additions: 5,
					deletions: 0,
					summary: "Created (+5)",
					diffPreview: "+Initial note",
					diffTruncated: false,
					reverted: false,
				},
			],
			latestEditAt: 1_700_000_200_000,
			earliestEditAt: 1_700_000_100_000,
			summary: "2 edits (+7)",
			diffPreview: "+Second change",
			revertState: "partial",
			latestMessageId: "msg_2",
			latestToolCallId: "call_2",
		});

		const harness = await createTestHarness("Notes/arch.md", async () => ({
			status: "ready",
			notePath: "Notes/arch.md",
			entries: [multiEditEntry],
			completeness: "complete",
			incompleteReasons: [],
			scannedSessions: 1,
		}));

		await harness.view.onOpen();
		expect(harness.root.allText()).toContain("Refine architecture notes");
		expect(harness.root.allText()).toContain("Partially reverted");
		expect(harness.root.allText()).toContain("2 edits (+7)");
		expect(harness.root.findByClass("is-added").map((el) => el.textContent)).toContain("+Second change");

		// Clicking top session trigger opens latest edit context.
		harness.root.findByClass("opencode-note-session-trigger")[0].click();
		expect(harness.openedContexts[0]).toMatchObject({
			sessionId: "ses_1",
			directory: "/vault",
			filePath: "Notes/arch.md",
			messageId: "msg_2",
			toolCallId: "call_2",
		});

		// Expanding individual edits lets user target an earlier edit's message/tool context.
		const toggleBtn = harness.root.findByClass("opencode-note-session-edits-toggle")[0];
		const editsList = harness.root.findByClass("opencode-note-session-edits-list")[0];
		expect(editsList.hasClass("is-collapsed")).toBe(true);
		toggleBtn.click();
		expect(editsList.hasClass("is-collapsed")).toBe(false);

		const editButtons = harness.root.findByClass("opencode-note-session-edit-trigger");
		expect(editButtons).toHaveLength(2);
		editButtons[1].click();
		expect(harness.openedContexts[1]).toMatchObject({
			sessionId: "ses_1",
			messageId: "msg_1",
			toolCallId: "call_1",
			toolName: "write",
		});
	});

	it("follows active note switches, handles renames, and ignores stale async results", async () => {
		let resolveFirst!: (result: NoteAttributionResult) => void;
		const firstPromise = new Promise<NoteAttributionResult>((resolve) => {
			resolveFirst = resolve;
		});
		const harness = await createTestHarness("Notes/first.md", async (notePath) => {
			if (notePath === "Notes/first.md") return firstPromise;
			return {
				status: "ready",
				notePath: notePath ?? "",
				entries: [makeEntry({
					session: {
						id: "ses_second",
						title: "Second note session",
						created: 1,
						updated: 2,
						projectId: "proj_1",
						directory: "/vault",
					},
				})],
				completeness: "complete",
				incompleteReasons: [],
				scannedSessions: 1,
			};
		});

		const opening = harness.view.onOpen();
		// Switch to second note before the first note's scan completes.
		harness.setActiveFile("Notes/second.md");
		await vi.waitFor(() => {
			expect(harness.root.allText()).toContain("Second note session");
		});

		// Now resolve the stale first request; it must NOT overwrite the active second note view.
		resolveFirst({
			status: "ready",
			notePath: "Notes/first.md",
			entries: [makeEntry({
				session: {
					id: "ses_stale",
					title: "Stale first note session",
					created: 1,
					updated: 2,
					projectId: "proj_1",
					directory: "/vault",
				},
			})],
			completeness: "complete",
			incompleteReasons: [],
			scannedSessions: 1,
		});
		await opening;
		expect(harness.root.allText()).toContain("Second note session");
		expect(harness.root.allText()).not.toContain("Stale first note session");

		// Renaming the active note updates the tracked path and refreshes.
		harness.emitRename("Notes/second.md", "Notes/renamed.md");
		await vi.waitFor(() => {
			expect(harness.view.getActiveNotePath()).toBe("Notes/renamed.md");
		});
	});
});
