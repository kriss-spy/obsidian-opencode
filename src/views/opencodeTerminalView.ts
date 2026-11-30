import { createRequire } from "node:module";
import { ItemView, Keymap, MarkdownView, Notice, requireApiVersion, WorkspaceLeaf } from "obsidian";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { TerminalLinks } from "../modules/terminalLinks";
import { TerminalStartupInput } from "../modules/terminalStartupInput";
import { CanvasAddon } from "@xterm/addon-canvas";
import { WebglAddon } from "@xterm/addon-webgl";
import { ImageAddon } from "@xterm/addon-image";
import { release, tmpdir } from "node:os";
import { existsSync, mkdtempSync, readdirSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { absoluteLineReference, deliverLineReference, FileLineReference, ReferenceDelivery } from "../modules/activeLineReference";
import type OpencodePlugin from "../main";
import { handleTerminalDrop } from "../terminalDrop";
import { EditorServer } from "../editorServer";
import { normalizeVaultPath } from "../utils/path";
import { PtySession } from "../modules/ptySession";
import { TerminalKeyRouter } from "../modules/terminalKeyRouter";
import {
	CLEAR_PICKER_QUERY,
	findOpenCodeScrollRegionRows,
	findOpenCodeScrollbarThumb,
	isOpenCodePicker,
	pickerTargetAtRow,
	SCROLL_PAGE_DOWN,
	SCROLL_PAGE_UP,
	scrollbarDragInput,
	scrollbarPageInput,
} from "../modules/windowsTerminalMouse";
import { LifecycleQueue } from "../modules/lifecycleQueue";
import { loadOpenCodeHotkeys, loadOpenCodeManualCopy, loadOpenCodeSuspendHotkeys } from "../modules/openCodeKeymap";
import { mergeEnvironmentVariables } from "../utils/environment";
import { OpencodeClient, OpencodeError } from "../utils/opencode";
import { createWslWindowsClipboard } from "../modules/wslWindowsClipboard";
import { CurrentSessionBridge } from "../modules/currentSessionBridge";
import type { SessionLink } from "../modules/sessionLinks";
import {
	isOpenCodeThemePicker,
	terminalColorQueryResponse,
	ThemePreviewInputBatcher,
} from "../modules/themePreview";

interface VaultWithConfig {
	getConfig?(key: string): string;
}

export const OPENCODE_TERMINAL_VIEW_TYPE = "opencode-terminal";
const SHIFT_ENTER_NEWLINE_SEQUENCE = "\x1b[13;2u";

export class OpencodeTerminalView extends ItemView {
	terminal: Terminal | null = null;
	fitAddon: FitAddon | null = null;
	imageAddon: ImageAddon | null = null;
	container: HTMLElement | null = null;
	editorServer: EditorServer | null = null;
	private editorPort: number | undefined;
	private ptySession: PtySession;
	private keyRouter: TerminalKeyRouter;
	private terminalLinks: TerminalLinks | null = null;
	private startupInput: TerminalStartupInput | null = null;
	private themePreviewInput: ThemePreviewInputBatcher | null = null;
	private readonly lifecycle = new LifecycleQueue();
	private closing = false;
	private clipboardTempDirectory: string | null = null;
	private clipboardImageCounter = 0;
	private clipboardImageCleanupTimers: number[] = [];
	private copySelectionOnCtrlC = false;
	private maximizeOverlay: HTMLElement | null = null;
	private maximizePlaceholder: Comment | null = null;
	private currentSessionBridge: CurrentSessionBridge | null = null;
	private sessionTrackingStopped = false;

	async stopSessionTracking(): Promise<void> {
		this.sessionTrackingStopped = true;
		await this.currentSessionBridge?.stop();
		this.currentSessionBridge = null;
	}

	async getCurrentSession(): Promise<SessionLink | null> {
		const stdin = this.ptySession.getStdin();
		if (this.closing || !stdin?.writable || stdin.destroyed) return null;
		return this.currentSessionBridge?.read() ?? null;
	}

	constructor(leaf: WorkspaceLeaf, private plugin: OpencodePlugin) {
		super(leaf);
		this.ptySession = this.plugin.createPtySession();
		this.keyRouter = new TerminalKeyRouter();
	}

	getViewType() {
		return OPENCODE_TERMINAL_VIEW_TYPE;
	}

	getDisplayText() {
		return "Opencode";
	}

	getIcon(): string {
		return "terminal";
	}

	setShiftEnterNewline(enabled: boolean): void {
		const terminal = this.terminal;
		if (!terminal) return;
		this.keyRouter.setShiftEnterNewline(
			terminal,
			enabled,
			() => this.sendShiftEnterNewline(terminal),
		);
	}

	private sendShiftEnterNewline(terminal: Terminal): void {
		terminal.input(SHIFT_ENTER_NEWLINE_SEQUENCE, true);
	}

	addFileReference(reference: FileLineReference): ReferenceDelivery {
		const terminal = this.terminal;
		const stdin = this.ptySession.getStdin();
		// Use an absolute path: the terminal can run outside the vault or resume a
		// session with a different working directory.
		const absolute = absoluteLineReference(reference, this.plugin.vaultRoot);
		return deliverLineReference(absolute, {
			ready: !this.closing && !!terminal && !!stdin && stdin.writable && !stdin.destroyed,
			notify: (ref) => this.editorServer?.notifyAtMentioned(ref.filePath, ref.lineStart, ref.lineEnd) ?? false,
			// xterm remains the sole ordered input producer; never write to the PTY.
			paste: (text) => terminal!.paste(text),
		});
	}

	focusTerminal(): void {
		// revealLeaf has finished loading the view. Focus immediately so later
		// note navigation, sidebar collapse, and PTY startup cannot steal focus.
		if (this.closing || this.app.workspace.getActiveViewOfType(OpencodeTerminalView) !== this) return;
		const container = this.container;
		if (!container?.isConnected || container.clientWidth === 0 || container.clientHeight === 0) return;
		this.terminal?.focus();
	}

	get isMaximized(): boolean {
		return this.maximizeOverlay !== null;
	}

	toggleMaximize(): void {
		if (this.closing || !this.containerEl.isConnected) return;
		if (this.isMaximized) {
			this.restoreMaximize();
		} else {
			const document = this.containerEl.ownerDocument;
			const placeholder = document.createComment("opencode-terminal-position");
			this.containerEl.before(placeholder);
			this.maximizePlaceholder = placeholder;
			const overlay = document.body.createDiv({ cls: "opencode-terminal-maximized workspace-leaf" });
			this.maximizeOverlay = overlay;
			const restoreButton = overlay.createEl("button", {
				cls: "opencode-terminal-restore",
				text: "Restore terminal",
			});
			restoreButton.addEventListener("click", () => this.toggleMaximize());
			// Move the existing view so the terminal and PTY keep their session.
			overlay.appendChild(this.containerEl);
		}
		this.app.workspace.setActiveLeaf(this.leaf, { focus: true });
		this.focusTerminal();
	}

	private restoreMaximize(): void {
		const placeholder = this.maximizePlaceholder;
		if (placeholder?.parentNode) placeholder.replaceWith(this.containerEl);
		this.maximizePlaceholder = null;
		this.maximizeOverlay?.remove();
		this.maximizeOverlay = null;
	}

	async onOpen() {
		this.register(() => this.restoreMaximize());
		this.register(() => { void this.currentSessionBridge?.stop(); });
		const terminalCwd = this.plugin.sessionCwd
			|| this.plugin.settings.defaultWorkingDirectory
			|| this.plugin.vaultRoot;
		const terminalEnvironment = mergeEnvironmentVariables(
			process.env,
			this.plugin.settings.environmentVariables,
		);
		this.copySelectionOnCtrlC = loadOpenCodeManualCopy(terminalCwd, terminalEnvironment, "stable");
		const windowsClipboard = createWslWindowsClipboard({ environment: terminalEnvironment });
		const container = this.containerEl.children[1] as HTMLElement;
		container.empty();
		container.addClass("opencode-terminal-container");
		this.container = container;

		const termContainer = container.createDiv({
			cls: "opencode-terminal",
		});

		// Get computed styles from Obsidian for theme integration
		const isDark = activeDocument.body.classList.contains("theme-dark") ||
		               ((this.app.vault as unknown as VaultWithConfig).getConfig?.("theme") === "obsidian");
		const fallbackBg = isDark ? "#1e1e1e" : "#ffffff";
		const fallbackFg = isDark ? "#d4d4d4" : "#333333";

		const computedStyle = getComputedStyle(activeDocument.body);
		const initialBg = computedStyle.getPropertyValue("--background-primary").trim();
		const initialFg = computedStyle.getPropertyValue("--text-normal").trim();
		const terminalBg = initialBg && initialBg !== "transparent" && initialBg !== "rgba(0, 0, 0, 0)"
			? initialBg
			: fallbackBg;
		const terminalFg = initialFg || fallbackFg;

		termContainer.style.backgroundColor = terminalBg;

		const terminal = new Terminal({
			fontSize: this.plugin.settings.terminalFontSize,
			fontFamily: this.plugin.settings.terminalFontFamily,
			lineHeight: 1.0,
			theme: {
				background: terminalBg,
				foreground: terminalFg,
				cursor: terminalFg,
				cursorAccent: terminalBg,
				selectionBackground: isDark ? "#264f78" : "#add6ff",
				black: "#666666",
				red: isDark ? "#f44747" : "#cd3131",
				green: isDark ? "#6a9955" : "#0bc765",
				yellow: isDark ? "#dcdcaa" : "#e5e510",
				blue: isDark ? "#569cd6" : "#2470fe",
				magenta: isDark ? "#c586c0" : "#bc3fbc",
				cyan: "#4ec9b0",
				white: terminalFg,
			},
			cursorBlink: true,
			scrollback: 10000,
			convertEol: false,
			windowOptions: {
				getWinSizePixels: true,
				getCellSizePixels: true,
			},
			windowsPty: process.platform === "win32"
				? { backend: "conpty", buildNumber: Number.parseInt(release().split(".")[2], 10) }
				: undefined,
			allowProposedApi: true,
		});

		const fitAddon = new FitAddon();
		terminal.loadAddon(fitAddon);

		const imageAddon = new ImageAddon({
			enableSizeReports: false,
			iipSupport: false,
		});
		terminal.loadAddon(imageAddon);
		this.imageAddon = imageAddon;

		terminal.open(termContainer);
		const terminalLinks = new TerminalLinks(terminal, {
			vaultRoot: this.plugin.vaultRoot,
			wslDistro: terminalEnvironment.WSL_DISTRO_NAME,
			allowExternalNotes: requireApiVersion("1.14.2"),
			hasNote: path => Boolean(this.app.vault.getFileByPath(path)?.extension.toLowerCase() === "md"),
			isModEvent: event => Boolean(Keymap.isModEvent(event)),
			openExternal: url => {
				const electron = createRequire(__filename)("electron") as { shell: { openExternal(url: string): Promise<void> } };
				return electron.shell.openExternal(url);
			},
			openNote: async (target, event) => {
				// Obsidian 1.14.2's native external-file lookup uses a literal file:
				// prefix, not a URL (spaces and # must remain unescaped).
				const file = this.app.vault.getFileByPath(target.external ? `file:${target.path}` : target.path);
				if (!file) {
					if (target.external) throw new Error("External Markdown file is unavailable");
					return;
				}
				const leaf = this.app.workspace.getLeaf(Keymap.isModEvent(event));
				await leaf.openFile(file, { active: true, state: target.line ? { mode: "source" } : undefined });
				if (target.line && leaf.view instanceof MarkdownView) {
					const editor = leaf.view.editor;
					const line = Math.min(target.line - 1, editor.lineCount() - 1);
					const ch = Math.min((target.column ?? 1) - 1, editor.getLine(line).length);
					editor.setCursor({ line, ch });
					editor.scrollIntoView({ from: { line, ch }, to: { line, ch } }, true);
				}
			},
			onError: error => {
				console.warn("Could not open terminal link", error);
				new Notice("Could not open terminal link");
			},
		});
		terminalLinks.attach(termContainer);
		this.terminalLinks = terminalLinks;
		this.register(() => terminalLinks.dispose());
		// OpenCode changes xterm's OSC colors while previewing. Its `system` theme
		// must still query Obsidian's host palette, not the preceding preview.
		for (const [osc, property] of [[10, "--text-normal"], [11, "--background-primary"]] as const) {
			const handler = terminal.parser.registerOscHandler(osc, (data) => {
				if (data !== "?") return false;
				const body = this.containerEl.ownerDocument.body;
				const dark = body.classList.contains("theme-dark") ||
					((this.app.vault as unknown as VaultWithConfig).getConfig?.("theme") === "obsidian");
				const value = getComputedStyle(body).getPropertyValue(property).trim();
				const fallback = osc === 10
					? (dark ? "#d4d4d4" : "#333333")
					: (dark ? "#1e1e1e" : "#ffffff");
				const response = terminalColorQueryResponse(osc, value) ?? terminalColorQueryResponse(osc, fallback);
				if (response) terminal.input(response, false);
				return true;
			});
			this.register(() => handler.dispose());
		}
		let scrollbarRail: HTMLElement | null = null;
		let scrollbarThumb: HTMLElement | null = null;
		if (process.platform === "win32") {
			termContainer.addClass("is-windows");
			scrollbarRail = termContainer.createDiv({ cls: "opencode-terminal-scrollbar" });
			scrollbarThumb = scrollbarRail.createDiv({ cls: "opencode-terminal-scrollbar-thumb" });
		}
		if (process.platform === "win32") {
			try {
				const webglAddon = new WebglAddon();
				webglAddon.onContextLoss(() => {
					webglAddon.dispose();
					terminal.refresh(0, terminal.rows - 1);
				});
				terminal.loadAddon(webglAddon);
			} catch (e) {
				console.warn("WebGL renderer failed to load, falling back to DOM renderer", e);
			}
		} else {
			try {
				terminal.loadAddon(new CanvasAddon());
			} catch (e) {
				console.warn("Canvas renderer failed to load, falling back to DOM renderer", e);
			}
		}
		this.terminal = terminal;
		this.fitAddon = fitAddon;

		let themeInitialized = false;
		// Dynamic theme update to match Obsidian colors precisely once DOM is mounted
		const updateTheme = () => {
			if (!terminal || themeInitialized) return;
			const docBody = this.containerEl.ownerDocument.body;
			const computedStyle = getComputedStyle(docBody);
			const currentIsDark = docBody.classList.contains("theme-dark") ||
			                     ((this.app.vault as unknown as VaultWithConfig).getConfig?.("theme") === "obsidian");

			const bg = computedStyle.getPropertyValue("--background-primary").trim();
			const fg = computedStyle.getPropertyValue("--text-normal").trim();

			// Only update if we get valid computed values
			if (bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)") {
				termContainer.style.backgroundColor = bg;

				terminal.options.theme = {
					background: bg,
					foreground: fg || (currentIsDark ? "#d4d4d4" : "#333333"),
					cursor: fg || (currentIsDark ? "#d4d4d4" : "#333333"),
					cursorAccent: bg,
					selectionBackground: computedStyle.getPropertyValue("--text-selection").trim() || (currentIsDark ? "#264f78" : "#add6ff"),
					black: computedStyle.getPropertyValue("--text-faint").trim() || "#666666",
					red: computedStyle.getPropertyValue("--text-error").trim() || (currentIsDark ? "#f44747" : "#cd3131"),
					green: computedStyle.getPropertyValue("--text-success").trim() || (currentIsDark ? "#6a9955" : "#0bc765"),
					yellow: computedStyle.getPropertyValue("--text-warning").trim() || (currentIsDark ? "#dcdcaa" : "#e5e510"),
					blue: computedStyle.getPropertyValue("--text-accent").trim() || (currentIsDark ? "#569cd6" : "#2470fe"),
					magenta: computedStyle.getPropertyValue("--text-accent-hover").trim() || (currentIsDark ? "#c586c0" : "#bc3fbc"),
					cyan: "#4ec9b0",
					white: fg || (currentIsDark ? "#d4d4d4" : "#333333"),
				};
				themeInitialized = true;
			}
		};

		// Debounced fit function to avoid excessive calls
		let fitTimeout: number | null = null;
		const fitDelay = process.platform === "win32" ? 150 : 50;
		const doFit = () => {
			if (fitTimeout) window.clearTimeout(fitTimeout);
			fitTimeout = window.setTimeout(() => {
				if (termContainer.clientWidth > 0 && termContainer.clientHeight > 0) {
					try {
						updateTheme();
						fitAddon.fit();
						this.ptySession.sendResize(terminal);
					} catch (err) {
						console.warn("Fit failed:", err);
					}
				}
			}, fitDelay);
		};

		// Initial fit with multiple attempts to ensure proper sizing
		window.setTimeout(doFit, 0);
		window.setTimeout(doFit, 100);
		window.setTimeout(doFit, 300);
		window.setTimeout(doFit, 500);

		// Observe container resize
		const resizeObserver = new ResizeObserver(() => {
			doFit();
		});
		resizeObserver.observe(termContainer);
		resizeObserver.observe(container);
		this.register(() => resizeObserver.disconnect());

		// Listen to workspace events
		this.registerEvent(
			this.app.workspace.on("resize", () => {
				doFit();
			})
		);

		this.registerEvent(
			this.app.workspace.on("layout-change", () => {
				doFit();
			})
		);

		// Handle window resize
		window.addEventListener("resize", doFit);
		this.register(() => window.removeEventListener("resize", doFit));

		const startupInput = new TerminalStartupInput((data) => this.ptySession.writeStdin(data));
		const themePreviewInput = new ThemePreviewInputBatcher((data) => startupInput.send(data), termContainer.win);
		this.startupInput = startupInput;
		this.themePreviewInput = themePreviewInput;
		// OpenTUI marks completed UI frames with synchronized rendering controls.
		// Capability replies still pass through while early user input waits.
		const startupHandlers = [
			terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, params => {
				if (params.includes(2026)) startupInput.frameStarted();
				return false;
			}),
			terminal.parser.registerCsiHandler({ prefix: "?", final: "l" }, params => {
				if (params.includes(2026)) startupInput.frameCompleted();
				return false;
			}),
			terminal.onWriteParsed(() => {
				if (!startupInput.waitingForVisibleOutput) return;
				const buffer = terminal.buffer.active;
				for (let row = buffer.viewportY; row < Math.min(buffer.length, buffer.viewportY + terminal.rows); row++) {
					if (buffer.getLine(row)?.translateToString(true).trim()) {
						startupInput.visibleOutput();
						break;
					}
				}
			}),
		];
		const inputDisposable = terminal.onData((data: string) => {
			themePreviewInput.send(data, isOpenCodeThemePicker(terminal.buffer.active, terminal.rows));
		});
		this.register(() => {
			inputDisposable.dispose();
			startupHandlers.forEach(handler => handler.dispose());
			startupInput.dispose();
			themePreviewInput.dispose();
		});

		const terminalCellAt = (event: MouseEvent | WheelEvent) => {
			const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
			if (!screen) return null;
			const rect = screen.getBoundingClientRect();
			return {
				column: Math.floor((event.clientX - rect.left) / (rect.width / terminal.cols)),
				row: Math.max(0, Math.min(terminal.rows - 1,
					Math.floor((event.clientY - rect.top) / (rect.height / terminal.rows)))),
			};
		};

		let scrollbarDragRow: number | null = null;
		let scrollbarDragOffset = 0;
		let scrollbarDragTrackRows = terminal.rows;
		let scrollbarDragThumbRows = terminal.rows;
		const updateScrollbar = () => {
			if (!scrollbarRail || !scrollbarThumb) return;
			const thumb = findOpenCodeScrollbarThumb(terminal.buffer.active, terminal.rows);
			scrollbarRail.toggleClass("is-active", Boolean(thumb));
			if (!thumb || scrollbarRail.hasClass("is-dragging")) return;
			const trackRows = findOpenCodeScrollRegionRows(terminal.buffer.active, terminal.rows);
			scrollbarRail.style.height = `${trackRows / terminal.rows * 100}%`;
			scrollbarThumb.style.top = `${thumb.startRow / trackRows * 100}%`;
			scrollbarThumb.style.height = `${(thumb.endRow - thumb.startRow + 1) / trackRows * 100}%`;
		};
		const renderDisposable = terminal.onRender(updateScrollbar);
		this.register(() => renderDisposable.dispose());

		const handleMessageWheel = (event: WheelEvent) => {
			if (process.platform !== "win32" || event.ctrlKey || terminal.modes.mouseTrackingMode !== "none" || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			terminal.input(event.deltaY < 0 ? SCROLL_PAGE_UP : SCROLL_PAGE_DOWN, true);
		};
		termContainer.addEventListener("wheel", handleMessageWheel, { capture: true, passive: false });
		this.register(() => termContainer.removeEventListener("wheel", handleMessageWheel, true));

		const handleScrollbarMouse = (event: MouseEvent) => {
			if (process.platform !== "win32" || event.button !== 0 || terminal.modes.mouseTrackingMode !== "none") return;
			if ((event.target as Element).closest(".opencode-terminal-scrollbar")) return;
			const cell = terminalCellAt(event);
			const thumb = findOpenCodeScrollbarThumb(terminal.buffer.active, terminal.rows);
			if (!cell || !thumb) return;
			if (Math.abs(cell.column - thumb.column) <= 3 && cell.row >= thumb.startRow && cell.row <= thumb.endRow) {
				scrollbarDragRow = cell.row;
				scrollbarDragTrackRows = findOpenCodeScrollRegionRows(terminal.buffer.active, terminal.rows);
				scrollbarDragThumbRows = thumb.endRow - thumb.startRow + 1;
				event.preventDefault();
				event.stopImmediatePropagation();
				return;
			}
			const input = scrollbarPageInput(thumb, cell.column, cell.row);
			if (!input) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			terminal.input(input, true);
		};
		termContainer.addEventListener("mousedown", handleScrollbarMouse, true);
		const handleScrollbarRailMouse = (event: MouseEvent) => {
			if (event.button !== 0) return;
			const cell = terminalCellAt(event);
			const thumb = findOpenCodeScrollbarThumb(terminal.buffer.active, terminal.rows);
			if (!cell || !thumb) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			if ((event.target as Element).closest(".opencode-terminal-scrollbar-thumb")) {
				scrollbarDragRow = cell.row;
				scrollbarDragTrackRows = findOpenCodeScrollRegionRows(terminal.buffer.active, terminal.rows);
				scrollbarDragThumbRows = thumb.endRow - thumb.startRow + 1;
				const thumbRect = scrollbarThumb?.getBoundingClientRect();
				scrollbarDragOffset = thumbRect ? event.clientY - thumbRect.top : 0;
				scrollbarRail?.addClass("is-dragging");
				return;
			}
			terminal.input(cell.row < thumb.startRow ? SCROLL_PAGE_UP : SCROLL_PAGE_DOWN, true);
		};
		scrollbarRail?.addEventListener("mousedown", handleScrollbarRailMouse);
		const handleScrollbarDrag = (event: MouseEvent) => {
			if (scrollbarDragRow === null) return;
			const cell = terminalCellAt(event);
			if (!cell) return;
			if (scrollbarRail?.hasClass("is-dragging") && scrollbarThumb) {
				const railRect = scrollbarRail.getBoundingClientRect();
				const maximumTop = Math.max(0, railRect.height - scrollbarThumb.offsetHeight);
				const top = Math.max(0, Math.min(maximumTop,
					event.clientY - railRect.top - scrollbarDragOffset));
				scrollbarThumb.style.top = `${top}px`;
			}
			const input = scrollbarDragInput(
				scrollbarDragRow,
				cell.row,
				scrollbarDragTrackRows,
				scrollbarDragThumbRows,
			);
			event.preventDefault();
			event.stopImmediatePropagation();
			if (!input) return;
			scrollbarDragRow = cell.row;
			terminal.input(input, true);
		};
		const stopScrollbarDrag = (event: MouseEvent) => {
			if (scrollbarDragRow === null) return;
			scrollbarDragRow = null;
			scrollbarRail?.removeClass("is-dragging");
			window.setTimeout(updateScrollbar, 50);
			event.preventDefault();
			event.stopImmediatePropagation();
		};
		const ownerDocument = termContainer.ownerDocument;
		ownerDocument.addEventListener("mousemove", handleScrollbarDrag, true);
		ownerDocument.addEventListener("mouseup", stopScrollbarDrag, true);
		this.register(() => {
			termContainer.removeEventListener("mousedown", handleScrollbarMouse, true);
			scrollbarRail?.removeEventListener("mousedown", handleScrollbarRailMouse);
			ownerDocument.removeEventListener("mousemove", handleScrollbarDrag, true);
			ownerDocument.removeEventListener("mouseup", stopScrollbarDrag, true);
		});

		const isMouseClickableTui = (): boolean => {
			return process.platform === "win32" && isOpenCodePicker(terminal.buffer.active);
		};
		const moveCursorOnMouseDown = (event: MouseEvent) => {
			if (process.platform !== "win32" || event.button !== 0 || terminal.modes.mouseTrackingMode !== "none" || isMouseClickableTui()) return;
			const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
			if (!screen) return;
			const rect = screen.getBoundingClientRect();
			const row = Math.floor((event.clientY - rect.top) / (rect.height / terminal.rows));
			const buffer = terminal.buffer.active;
			if (row !== buffer.cursorY) return;
			const column = Math.max(0, Math.min(terminal.cols - 1,
				Math.floor((event.clientX - rect.left) / (rect.width / terminal.cols))));
			const delta = column - buffer.cursorX;
			if (delta === 0) return;
			window.setTimeout(() => {
				terminal.input((delta < 0 ? "\x1b[D" : "\x1b[C").repeat(Math.abs(delta)), true);
			}, 0);
		};
		termContainer.addEventListener("mousedown", moveCursorOnMouseDown);
		this.register(() => termContainer.removeEventListener("mousedown", moveCursorOnMouseDown));

		const handlePickerMouse = (event: MouseEvent) => {
			if (process.platform !== "win32" || event.button !== 0 || terminal.modes.mouseTrackingMode !== "none" || !isMouseClickableTui()) return;
			const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
			if (!screen) return;
			const rect = screen.getBoundingClientRect();
			const clickedRow = Math.floor((event.clientY - rect.top) / (rect.height / terminal.rows));
			event.preventDefault();
			event.stopImmediatePropagation();
			if (event.type === "mouseup") {
				const targetText = pickerTargetAtRow(terminal.buffer.active, clickedRow);
				if (!targetText) return;
				terminal.input(CLEAR_PICKER_QUERY + targetText, true);
				window.setTimeout(() => terminal.input("\r", true), 300);
			}
		};
		termContainer.addEventListener("mousedown", handlePickerMouse, true);
		termContainer.addEventListener("mouseup", handlePickerMouse, true);
		this.register(() => {
			termContainer.removeEventListener("mousedown", handlePickerMouse, true);
			termContainer.removeEventListener("mouseup", handlePickerMouse, true);
		});

		if (windowsClipboard?.writeImagePng) {
			const copyRenderedImage = (event: MouseEvent) => {
				const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
				if (!screen) return;
				const rect = screen.getBoundingClientRect();
				const column = Math.floor((event.clientX - rect.left) / (rect.width / terminal.cols));
				const viewportRow = Math.floor((event.clientY - rect.top) / (rect.height / terminal.rows));
				if (column < 0 || column >= terminal.cols || viewportRow < 0 || viewportRow >= terminal.rows) return;
				const canvas = imageAddon.getImageAtBufferCell(column, terminal.buffer.active.viewportY + viewportRow);
				if (!canvas) return;
				event.preventDefault();
				event.stopImmediatePropagation();
				const encoded = canvas.toDataURL("image/png").split(",", 2)[1];
				void windowsClipboard.writeImagePng!(Buffer.from(encoded, "base64")).then(() => {
					new Notice("Copied terminal image to the Windows clipboard.");
				}, (error) => {
					const detail = error instanceof Error ? error.message : String(error);
					new Notice(`Windows clipboard: ${detail}`);
				});
			};
			termContainer.addEventListener("contextmenu", copyRenderedImage, true);
			this.register(() => termContainer.removeEventListener("contextmenu", copyRenderedImage, true));
		}

		// Keep this server private to the embedded OpenCode process. Publishing a
		// lock file would also connect unrelated OpenCode processes in this vault.
		this.editorServer = new EditorServer({ publishLock: false });
		try {
			this.editorPort = await this.editorServer.start(this.plugin.vaultRoot);
		} catch (err) {
			console.warn("OpenCode editor server failed to start:", err);
			this.editorServer = null;
			this.editorPort = undefined;
		}

		// Wait until the container has been fully mounted and has a non-zero size,
		// then fit the terminal and spawn the PTY with the exact correct initial size.
		// This is extremely important for Flatpak/sandboxed PTY compatibility!
		const spawnWithCorrectSize = () => {
			if (termContainer.clientWidth > 0 && termContainer.clientHeight > 0) {
				try {
					fitAddon.fit();
				} catch (e) {
					console.warn("Initial fit failed:", e);
				}
				void this.lifecycle.enqueue(() => this.spawnPty(terminal));
			} else {
				window.setTimeout(spawnWithCorrectSize, 50);
			}
		};
		spawnWithCorrectSize();

		// Register key interception and drag/drop
		this.keyRouter.register({
			app: this.app,
			terminal,
			container,
			shiftEnterNewline: this.plugin.settings.shiftEnterNewline,
			onShiftEnterNewline: () => this.sendShiftEnterNewline(terminal),
			reservedTerminalHotkeys: loadOpenCodeHotkeys(terminalCwd, terminalEnvironment),
			suspendTerminalHotkeys: loadOpenCodeSuspendHotkeys(terminalCwd, terminalEnvironment),
			onSuspendBlocked: () => new Notice("Cannot suspend the terminal inside Obsidian. Close or restart it instead."),
			clipboard: windowsClipboard ?? undefined,
			copySelectionOnCtrlC: () => this.copySelectionOnCtrlC,
			onClipboardError: (message) => new Notice(message),
			onClipboardImagePaste: (png) => {
				if (!this.clipboardTempDirectory) {
					this.clipboardTempDirectory = mkdtempSync(join(tmpdir(), "obsidian-opencode-clipboard-"));
				}
				const imagePath = join(this.clipboardTempDirectory, `clipboard-${++this.clipboardImageCounter}.png`);
				writeFileSync(imagePath, png, { mode: 0o600 });
				terminal.paste(imagePath);
				const cleanupTimer = window.setTimeout(() => {
					this.clipboardImageCleanupTimers = this.clipboardImageCleanupTimers.filter((timer) => timer !== cleanupTimer);
					try { unlinkSync(imagePath); } catch { /* already removed during terminal close */ }
					if (this.clipboardTempDirectory) {
						try {
							if (readdirSync(this.clipboardTempDirectory).length === 0) {
								rmdirSync(this.clipboardTempDirectory);
								this.clipboardTempDirectory = null;
							}
						} catch { /* directory was already removed */ }
					}
				}, 60_000);
				this.clipboardImageCleanupTimers.push(cleanupTimer);
			},
		});
		this.register(() => this.keyRouter.dispose());

		// Handle drag and drop for files and folders
		const dragOverHandler = (e: DragEvent) => {
			const target = e.target as Node;
			if (!container.contains(target)) return;
			e.preventDefault();
		};

		const dropHandler = (e: DragEvent) => {
			const target = e.target as Node;
			if (!container.contains(target)) return;

			e.preventDefault();
			e.stopImmediatePropagation();

			const dragMgr = (this.app as unknown as Record<string, unknown>).dragManager as { draggable?: unknown } | undefined;
			handleTerminalDrop({
				dragManager: dragMgr,
				dataTransfer: e.dataTransfer,
				terminalInput: this.ptySession.getStdin() ? (data: string) => terminal.input(data, true) : undefined,
				terminalPaste: this.ptySession.getStdin() ? (text: string) => terminal.paste(text) : undefined,
				onFileDrop: this.editorServer ? (filePath: string) => {
					const normalized = normalizeVaultPath(filePath, this.plugin.vaultRoot);
					return this.editorServer!.notifyAtMentioned(normalized);
				} : undefined
			});
		};

		container.addEventListener('dragover', dragOverHandler, true);
		container.addEventListener('drop', dropHandler, true);
		this.register(() => {
			container.removeEventListener('dragover', dragOverHandler, true);
			container.removeEventListener('drop', dropHandler, true);
		});

	}

	async restartPty(): Promise<void> {
		await this.lifecycle.enqueue(async () => {
			if (this.closing) return;
			await this.currentSessionBridge?.stop();
			this.currentSessionBridge = null;
			await this.ptySession.kill();
			if (this.terminal && !this.closing) {
				this.terminal.reset();
				try {
					this.fitAddon?.fit();
				} catch (error) {
					console.warn("Restart fit failed:", error);
				}
				await this.spawnPty(this.terminal);
				this.ptySession.sendResize(this.terminal);
			}
		});
	}

	private async spawnPty(terminal: Terminal): Promise<void> {
		this.themePreviewInput?.reset();
		this.startupInput?.beginSession();
		const defaultCwd = this.plugin.settings.defaultWorkingDirectory || this.plugin.vaultRoot;
		const cwd = this.plugin.sessionCwd || defaultCwd;
		const configuredPath = this.plugin.settings.opencodePath || "opencode";
		let opencodePath: string;
		const environmentVariables = { ...this.plugin.settings.environmentVariables };
		try {
			const compatibility = await new OpencodeClient(
				configuredPath,
				cwd,
				this.plugin.settings.environmentVariables
			).checkCompatibility();
			opencodePath = compatibility.executable;
			const terminalEnvironment = mergeEnvironmentVariables(
				process.env,
				this.plugin.settings.environmentVariables,
			);
			this.copySelectionOnCtrlC = loadOpenCodeManualCopy(cwd, terminalEnvironment, compatibility.generation);
			if (compatibility.generation === "v2" && !this.sessionTrackingStopped) {
				// Flatpak's /tmp is private; the installed plugin directory is visible
				// at the same path to both Obsidian and host-side OpenCode.
				const bridge = new CurrentSessionBridge(existsSync("/.flatpak-info") || process.env.FLATPAK_ID
					? join(this.plugin.vaultRoot, this.plugin.vaultConfigDir, "plugins", this.plugin.manifest.id) : undefined);
				this.currentSessionBridge = bridge;
				try {
					environmentVariables.OPENCODE_CLI_CONFIG_CONTENT = await bridge.start(terminalEnvironment);
					if (this.sessionTrackingStopped) await bridge.stop();
				} catch (error) {
					console.debug("Current OpenCode session bridge is unavailable", error);
					await bridge.stop();
					this.currentSessionBridge = null;
				}
			}
		} catch (error) {
			const message = error instanceof OpencodeError
				? error.message
				: "Unable to verify the configured OpenCode executable.";
			terminal.writeln(`\r\n${message}\r\n`);
			return;
		}
		if (this.closing) {
			await this.currentSessionBridge?.stop();
			this.currentSessionBridge = null;
			return;
		}

		let args: string[] = [];
		if (this.plugin.sessionArgs) {
			args = [...this.plugin.sessionArgs];
		} else {
			args = this.plugin.settings.newSessionArgs
				? this.plugin.settings.newSessionArgs.split(/\s+/).filter(Boolean)
				: [];
		}

		// Clear one-time session args after reading them
		this.plugin.sessionArgs = null;
		this.plugin.sessionCwd = null;

		// Handle pending prompt from @opencode editor suggest
		if (this.plugin.pendingPrompt) {
			args.push("--prompt", this.plugin.pendingPrompt);
			this.plugin.pendingPrompt = null;
		}

		this.ptySession.spawn(terminal, {
			opencodePath,
			cwd,
			args,
			environmentVariables,
			editorPort: this.editorPort,
		});
	}

	async onClose() {
		this.closing = true;
		this.restoreMaximize();
		this.terminalLinks?.dispose();
		this.terminalLinks = null;
		await this.lifecycle.enqueue(async () => {
			await this.currentSessionBridge?.stop();
			this.currentSessionBridge = null;
			if (this.editorServer) {
				await this.editorServer.stop();
				this.editorServer = null;
				this.editorPort = undefined;
			}
			await this.plugin.closePtySession(this.ptySession);
			if (this.terminal) {
				try {
					this.terminal.dispose();
				} catch {
					// xterm canvas addon may throw on dispose
				}
				this.terminal = null;
				this.imageAddon = null;
			}
			this.keyRouter.dispose();
			for (const timer of this.clipboardImageCleanupTimers) window.clearTimeout(timer);
			this.clipboardImageCleanupTimers = [];
			if (this.clipboardTempDirectory) {
				rmSync(this.clipboardTempDirectory, { recursive: true, force: true });
				this.clipboardTempDirectory = null;
				this.clipboardImageCounter = 0;
			}
		});
	}

}
