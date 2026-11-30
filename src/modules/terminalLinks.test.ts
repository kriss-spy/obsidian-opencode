import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { ILink, Terminal } from "@xterm/xterm";
import multicolumnTableNotes from "../../test/fixtures/multicolumn-table-notes";
import sidebarTableHttp from "../../test/fixtures/sidebar-table-http";
import sidebarOutputNotes from "../../test/fixtures/sidebar-output-notes";
import tableHttpLinks from "../../test/fixtures/table-http-links";
import userInputHttp, { resizedUserInputHttp, wrappedBlockUserInputHttp, sidebarUserInputHttp } from "../../test/fixtures/user-input-http";
import * as terminalBufferExample from "../../test/fixtures/terminal-buffer-example.json";
import * as fishSlopBuffer from "../../test/fixtures/issue-81-fishslop-wrapped-urls.json";
import * as minimaxBuffer from "../../test/fixtures/issue-81-minimax-hardwrap.json";
import * as fishSlopNoteBuffer from "../../test/fixtures/issue-81-fishslop-note.json";
import { currentOsc8Link } from "./xtermOsc8";
import { findTerminalLinks, resolveExternalNoteTarget, resolveNoteTarget, safeWebUrl, TerminalLinks, TerminalLinkOptions } from "./terminalLinks";

const event = (properties: Partial<MouseEvent> = {}): MouseEvent => ({ button: 0, ctrlKey: false, metaKey: false, ...properties } as MouseEvent);
function options(properties: Partial<TerminalLinkOptions> = {}) {
	return {
		vaultRoot: "/vault", hasNote: (value: string) => ["Notes/Project.md", "Notes/My note.md", "中文/😀 é.md", "Other.md"].includes(value),
		openNote: vi.fn(async () => {}), openExternal: vi.fn(async () => {}), onError: vi.fn(),
		isModEvent: (event: MouseEvent) => event.ctrlKey || event.metaKey,
		realpath: async (value: string) => value,
		...properties,
	};
}
const bufferEvents = new WeakMap<Terminal, Map<string, () => void>>();
function bufferEvent(term: Terminal, name = "write"): void {
	bufferEvents.get(term)?.get(name)?.();
}
// Real cell widths are separately covered by the app spec. This fake exercises the public provider contract.
function terminal(lines: Array<{ chars: string[]; widths?: number[]; wrapped?: boolean }>): Terminal {
	const events = new Map<string, () => void>();
	const subscribe = (name: string) => (fn: () => void) => {
		events.set(name, fn);
		return { dispose: () => events.delete(name) };
	};
	const term = {
		onWriteParsed: subscribe("write"), onResize: subscribe("resize"), onScroll: subscribe("scroll"),
		buffer: { onBufferChange: subscribe("buffer"), active: { length: lines.length, viewportY: 0, getLine: (row: number) => {
			const data = lines[row];
			return data && { length: data.chars.length, isWrapped: data.wrapped ?? false, getCell: (col: number) => ({
				getChars: () => data.chars[col], getWidth: () => data.widths?.[col] ?? 1,
			}) };
		} } },
		cols: Math.max(24, ...lines.map(line => line.chars.length)), rows: lines.length, hasSelection: () => false,
		modes: { mouseTrackingMode: "none" }, options: {},
	} as unknown as Terminal;
	bufferEvents.set(term, events);
	return term;
}
function links(provider: TerminalLinks, y = 1): ILink[] {
	let result: ILink[] = [];
	provider.provideLinks(y, value => { result = value ?? []; });
	return result;
}

describe("terminal link parsing and containment", () => {
	it("resolves a percent-encoded Markdown destination to its indexed vault note", async () => {
		const target = "study/AI/DL/LLM/model comparison/benchmarks/misce/FishSlop.md";
		const encoded = target.replace(" ", "%20");
		const config = options({ hasNote: value => value === target });
		expect(findTerminalLinks(`[FishSlop.md](${encoded})`, config).map(link => link.note?.path)).toEqual([target]);
		const provider = new TerminalLinks(terminal([{ chars: Array.from(encoded) }]), config);
		await provider.activate(encoded, event({ ctrlKey: true }));
		expect(config.openNote).toHaveBeenCalledWith(expect.objectContaining({ path: target }), expect.anything());
		provider.dispose();
	});
	it("prefers literal percent filenames and rejects decoded traversal, schemes and malformed escapes", async () => {
		const config = options({ hasNote: value => ["Notes/a%20b.md", "Notes/a b.md", "Other.md"].includes(value) });
		expect(findTerminalLinks("[note](Notes/a%20b.md)", config).map(link => link.note?.path)).toEqual(["Notes/a%20b.md"]);
		const invalid = ["%2e%2e/Other.md", "%2foutside/Other.md", "file%3a%2f%2f%2fvault/Other.md", "Notes/%ZZ.md", "Notes/%00.md"];
		const provider = new TerminalLinks(terminal([{ chars: [" "] }]), config);
		for (const value of invalid) {
			expect(findTerminalLinks(`[note](${value})`, config)).toEqual([]);
			await provider.activate(value, event({ ctrlKey: true }));
		}
		expect(config.openNote).not.toHaveBeenCalled();
		expect(config.openExternal).not.toHaveBeenCalled();
		provider.dispose();
	});
	it("rejects every C0 control and DEL in URLs and note paths", () => {
		for (const code of [...Array.from({ length: 32 }, (_, index) => index), 127]) {
			const control = String.fromCharCode(code);
			expect(safeWebUrl(`https://example.com/a${control}b`)).toBeNull();
			expect(resolveNoteTarget(`Notes/a${control}b.md`, "/vault")).toBeNull();
		}
	});
	it.each(["https://github.com", "HTTP://example.com:80/a?q=1#part", "https://例子.测试/笔记"])("accepts explicit HTTP(S): %s", value => {
		expect(safeWebUrl(value)).not.toBeNull();
	});
	it.each(["javascript:alert(1)", "file:///vault/Notes/Project.md", "obsidian://open", "mailto:x@y", "obsidian:Other.md", "https://", "https://good.example/\nfile", "https://a.example/\u0000"])("rejects unsafe URL %s", value => {
		expect(safeWebUrl(value)).toBeNull();
	});
	it("parses one-based locations and normalizes relative separators", () => {
		expect(resolveNoteTarget("Notes\\Project.md:42:8", "/vault")).toEqual({ path: "Notes/Project.md", line: 42, column: 8 });
		expect(resolveNoteTarget("/vault/Notes/Project.md:42", "/vault")?.line).toBe(42);
		expect(resolveNoteTarget("Notes/../Other.md", "/vault")?.path).toBe("Other.md");
	});
	it.each(["/vault-other/Note.md", "/outside/Note.md", "../../outside.md", "Notes/../../../outside.md", "C:\\outside\\Note.md", "file:///vault/Note.md", "Note.md:0", "Note.md:2:0", "Note.md:99999999999999999999", "Note.md:2:3:4"])("rejects %s", value => {
		expect(resolveNoteTarget(value, "/vault")).toBeNull();
	});
	it("supports Windows drives, UNC roots and WSL automount paths without accepting other roots", () => {
		expect(resolveNoteTarget("c:\\VAULT\\Notes\\Project.md:7", "C:\\Vault")?.path).toBe("Notes/Project.md");
		expect(resolveNoteTarget("/mnt/c/Vault/Notes/Project.md", "C:\\Vault")?.path).toBe("Notes/Project.md");
		expect(resolveNoteTarget("C:\\Vault\\Notes\\Project.md", "/mnt/c/Vault")?.path).toBe("Notes/Project.md");
		expect(resolveNoteTarget("\\\\wsl.localhost\\Ubuntu\\home\\me\\vault\\Note.md", "/home/me/vault", "Ubuntu")?.path).toBe("Note.md");
		expect(resolveNoteTarget("\\\\wsl.localhost\\Other\\home\\me\\vault\\Note.md", "/home/me/vault", "Ubuntu")).toBeNull();
		expect(resolveNoteTarget("\\\\server\\share\\vault\\Note.md", "\\\\server\\share\\vault")?.path).toBe("Note.md");
		expect(resolveNoteTarget("\\\\other\\share\\vault\\Note.md", "\\\\server\\share\\vault")).toBeNull();
		expect(resolveNoteTarget("C:Note.md", "C:\\Vault")).toBeNull();
	});
	it("matches existing space/Unicode paths in prose and preserves locations", () => {
		const result = findTerminalLinks('Changed `Notes/My note.md:42:8`, and 中文/😀 é.md. Missing note.md.', options());
		expect(result.map(value => value.text)).toEqual(["Notes/My note.md:42:8", "中文/😀 é.md"]);
	});
	it.each(["Hello, world", "Hello; world", "Hello [draft] world", "Hello {draft} world"])("prefers the complete punctuation path over an existing basename: %s", name => {
		const full = `Notes/${name}.md`;
		const config = options({ hasNote: (value: string) => [full, "world.md"].includes(value) });
		for (const text of [`Created ${full}`, `Created \`${full}:3:5\``]) {
			expect(findTerminalLinks(text, config).map(link => ({ text: link.text, path: link.note?.path })))
				.toEqual([{ text: text.endsWith("`") ? `${full}:3:5` : full, path: full }]);
		}
		expect(findTerminalLinks(`\`/outside/${full}\``, config)).toEqual([]);
		expect(findTerminalLinks(`\`../../${full}\``, config)).toEqual([]);
	});
	it.each([",", ";"])("keeps an independent note after an unrelated explicit item (%s)", delimiter => {
		expect(findTerminalLinks(`Updated /tmp/cache${delimiter} Notes/Project.md`, options()).map(link => link.text))
			.toEqual(["Notes/Project.md"]);
		expect(findTerminalLinks(`Updated /tmp/cache${delimiter} Other.md`, options()).map(link => link.text))
			.toEqual(["Other.md"]);
		const full = "Notes/Hello, world.md";
		const config = options({ hasNote: (value: string) => [full, "world.md"].includes(value) });
		expect(findTerminalLinks(`Updated /tmp/cache${delimiter} ${full}`, config).map(link => link.text)).toEqual([full]);
	});
	it("avoids prose false positives and never falls back from an absolute/traversal URL path", () => {
		expect(findTerminalLinks("This is ordinary prose.md", options())).toEqual([]);
		expect(findTerminalLinks("/outside/Notes/My note.md ../../Notes/My note.md file:///vault/Notes/Project.md", options())).toEqual([]);
	});
	it("recognizes paths surrounded by parentheses and Markdown link syntax", () => {
		expect(findTerminalLinks("(Notes/Project.md:42) [read note](Notes/My note.md:3:5)", options()).map(link => link.text))
			.toEqual(["Notes/Project.md:42", "Notes/My note.md:3:5"]);
	});
	it("keeps interior parentheses in quoted and Markdown note destinations", () => {
		const config = options({ hasNote: (value: string) => value === "Notes/My (draft).md" });
		expect(findTerminalLinks("`Notes/My (draft).md:3` [note](Notes/My (draft).md:3)", config).map(link => link.text))
			.toEqual(["Notes/My (draft).md:3", "Notes/My (draft).md:3"]);
		expect(findTerminalLinks("/outside/Notes/My (draft).md", config)).toEqual([]);
	});
	it("finds multiple absolute links and notes after URL paths", () => {
		expect(findTerminalLinks("/vault/Other.md /vault/Notes/My note.md https://example.com/a.md Other.md", options()).map(link => link.text))
			.toEqual(["/vault/Other.md", "/vault/Notes/My note.md", "https://example.com/a.md", "Other.md"]);
	});
	it("keeps balanced URL punctuation, trims sentence punctuation and excludes URL note fragments", () => {
		expect(findTerminalLinks("(https://example.com/a_(b)). https://example.com/Notes/Project.md", options()).map(link => link.text))
			.toEqual(["https://example.com/a_(b)", "https://example.com/Notes/Project.md"]);
	});
});

describe("public xterm provider and activation", () => {
	it("keeps wrapped source URLs complete before Chinese prose", () => {
		// Transcribed from the source-links screenshot, not a live cell capture.
		const term = terminal([
			"    来源：毕导原视频 (https://www.youtube.com/",
			"    watch?v=wS54Gsq_4sE). 哥伦比亚大学更新理论",
			"    讲义 (https://columbia.edu/~ks20/",
			"    stochastic-I/stochastic-I-RRT.pdf). 检索日期：",
		].map(text => ({ chars: Array.from(text) })));
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const provider = new TerminalLinks(term, options());
		for (const y of [1, 2]) expect(links(provider, y).map(link => link.text)).toEqual(["https://www.youtube.com/watch?v=wS54Gsq_4sE"]);
		for (const y of [3, 4]) expect(links(provider, y).map(link => link.text)).toEqual(["https://columbia.edu/~ks20/stochastic-I/stochastic-I-RRT.pdf"]);
		provider.dispose();
	});
	it("replays the percent-encoded note destination from the live FishSlop buffer", () => {
		const note = "study/AI/DL/LLM/model comparison/benchmarks/misce/FishSlop.md";
		const term = terminal(fishSlopNoteBuffer.lines.map(line => ({
			chars: line.cells.map(cell => cell[0] as string),
			widths: line.cells.map(cell => cell[1] as number), wrapped: line.isWrapped,
		})));
		Object.assign(term, { cols: fishSlopNoteBuffer.cols, rows: fishSlopNoteBuffer.rows });
		Object.assign(term.modes, { mouseTrackingMode: fishSlopNoteBuffer.mouseTrackingMode });
		const provider = new TerminalLinks(term, options({ hasNote: value => value === note }));
		const fragments: string[] = [];
		for (const y of [24, 25, 26]) {
			const found = links(provider, y);
			expect(found.map(link => link.text)).toEqual([note.replace(" ", "%20")]);
			expect(found[0].range.start.y).toBe(y);
			expect(found[0].range.end.y).toBe(y);
			fragments.push(fishSlopNoteBuffer.lines[y - 1].cells.slice(found[0].range.start.x - 1, found[0].range.end.x).map(cell => cell[0]).join(""));
		}
		expect(fragments.join("")).toBe(note.replace(" ", "%20"));
		provider.dispose();
	});
	it("opens the captured FishSlop vault destination with an ordinary TUI click", async () => {
		const note = "study/AI/DL/LLM/model comparison/benchmarks/misce/FishSlop.md";
		const term = terminal(fishSlopNoteBuffer.lines.map(line => ({
			chars: line.cells.map(cell => cell[0] as string),
			widths: line.cells.map(cell => cell[1] as number), wrapped: line.isWrapped,
		})));
		Object.assign(term, { cols: fishSlopNoteBuffer.cols, rows: fishSlopNoteBuffer.rows });
		Object.assign(term.modes, { mouseTrackingMode: fishSlopNoteBuffer.mouseTrackingMode });
		const config = options({ hasNote: value => value === note });
		const provider = new TerminalLinks(term, config);
		const click = event();
		await provider.activate(links(provider, 24)[0].text, click);
		expect(config.openNote).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: note }), click);
		expect(config.openExternal).not.toHaveBeenCalled();
		provider.dispose();
	});

	it("recognizes the live MiniMax result across a split extension beside the TUI scrollbar", () => {
		const note = "study/AI/explore AI/AIGC/platforms/minimax design.md";
		const term = terminal(minimaxBuffer.lines.map(line => ({
			chars: line.cells.map(cell => cell[0] as string),
			widths: line.cells.map(cell => cell[1] as number), wrapped: line.isWrapped,
		})));
		Object.assign(term, { cols: minimaxBuffer.cols, rows: minimaxBuffer.rows });
		Object.assign(term.modes, { mouseTrackingMode: minimaxBuffer.mouseTrackingMode });
		const provider = new TerminalLinks(term, options({ hasNote: value => value === note }));
		for (const y of [20, 21]) {
			const found = links(provider, y);
			expect(found.map(link => link.text)).toEqual([note]);
			expect(found[0].range.start.y).toBe(y);
			expect(found[0].range.end.x).toBeLessThan(68);
		}
		provider.dispose();
	});

	it("replays complete URL targets from the live FishSlop buffer including IDs before prose", () => {
		const term = terminal(fishSlopBuffer.lines.map(line => ({
			chars: line.cells.map(cell => cell[0] as string),
			widths: line.cells.map(cell => cell[1] as number), wrapped: line.isWrapped,
		})));
		Object.assign(term, { cols: fishSlopBuffer.cols, rows: fishSlopBuffer.rows });
		Object.assign(term.modes, { mouseTrackingMode: fishSlopBuffer.mouseTrackingMode });
		const provider = new TerminalLinks(term, options());
		for (const [rows, url] of [
			[[13, 14], "https://x.com/theo/status/2095599934766764338"],
			[[15, 16], "https://x.com/theo/status/2095751225283350624"],
			[[24, 25], "https://x.com/theo/status/2119926277801144695"],
			[[26, 27], "https://x.com/theo/status/2119948914023653845"],
		] as const) {
			const fragments: string[] = [];
			for (const y of rows) {
				const found = links(provider, y);
				expect(found.map(link => link.text)).toEqual([url]);
				expect(found[0].range.start.y).toBe(y);
				expect(found[0].range.end.y).toBe(y);
				fragments.push(fishSlopBuffer.lines[y - 1].cells.slice(found[0].range.start.x - 1, found[0].range.end.x).map(cell => cell[0]).join(""));
			}
			expect(fragments.join("")).toBe(url);
		}
		provider.dispose();
	});
	it("replays saved buffer cells and dimensions through the link provider", () => {
		const fixture = terminalBufferExample;
		const term = terminal(fixture.lines.map(line => ({
			chars: line.cells.map(cell => cell[0] as string),
			widths: line.cells.map(cell => cell[1] as number), wrapped: line.isWrapped,
		})));
		Object.assign(term, { cols: fixture.cols, rows: fixture.rows });
		Object.assign(term.buffer.active, { viewportY: fixture.viewportY });
		Object.assign(term.modes, { mouseTrackingMode: fixture.mouseTrackingMode });
		const provider = new TerminalLinks(term, options());
		expect(links(provider, 2).map(link => link.text)).toEqual(userInputHttp.urls.slice(0, 2));
		expect(links(provider, 5).map(link => link.text)).toEqual([userInputHttp.urls[2]]);
		provider.dispose();
	});
	it.each([false, true])("highlights complete output note paths beside the sidebar (wrapped=%s)", wrapped => {
		const rows = sidebarOutputNotes.lines.map(text => ({ chars: Array.from(text.padEnd(96)), wrapped }));
		if (wrapped) rows.push(...Array.from({ length: 8 }, () => ({ chars: Array.from(" ".repeat(96)), wrapped })));
		const term = terminal(rows);
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const provider = new TerminalLinks(term, options({ hasNote: value => sidebarOutputNotes.notes.includes(value) }));
		for (let i = 0; i < 6; i++) {
			const y = i + 4, found = links(provider, y);
			expect(found.map(link => link.text)).toEqual([sidebarOutputNotes.notes[Math.floor(i / 2)]]);
			expect(found[0].range.start).toEqual({ x: 37, y });
			const fragment = sidebarOutputNotes.lines[y - 1].slice(36).replace(/ +█ *$/, "").trimEnd();
			expect(found[0].range.end).toEqual({ x: 36 + fragment.length, y });
		}
	});
	it.each([
		{ ...userInputHttp, wrapped: false, expected: [[0], [0, 1], [1], [2], [2]] },
		{ ...resizedUserInputHttp, wrapped: false, expected: [[0], [0, 1], [1, 2], [2]] },
		{ ...wrappedBlockUserInputHttp, wrapped: true, expected: [[0, 1], [1, 2], [2]] },
		{ ...sidebarUserInputHttp, wrapped: false, expected: [[0], [0, 1], [1, 2], [2]] },
		{ ...sidebarUserInputHttp, wrapped: true, expected: [[0], [0, 1], [1, 2], [2]] },
	])("reconstructs all three user-input URLs at $cols columns (#68)", userInputHttp => {
		const rows = userInputHttp.lines.map(text => ({ chars: Array.from(text.padEnd(userInputHttp.cols)), wrapped: userInputHttp.wrapped }));
		if (userInputHttp.wrapped) rows.push(...Array.from({ length: 12 }, () => ({ chars: Array.from("  ┃  ".padEnd(userInputHttp.cols)), wrapped: true })));
		const term = terminal(rows);
		Object.assign(term, { cols: userInputHttp.cols });
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const config = options(), provider = new TerminalLinks(term, config);
		const expected = userInputHttp.expected;
		for (let row = 0; row < expected.length; row++) {
			const found = links(provider, row + 1);
			expect(found.map(link => link.text).sort()).toEqual(expected[row].map(index => userInputHttp.urls[index]).sort());
			for (const link of found) {
				const fragment = userInputHttp.lines[row].slice(link.range.start.x - 1, link.range.end.x);
				expect(link.text).toContain(fragment);
				expect(fragment).not.toMatch(/[, ]/);
				link.activate(event({ ctrlKey: true }), link.text);
			}
		}
		expect(vi.mocked(config.openExternal).mock.calls.map(call => call[0]).sort()).toEqual(expected.flatMap(indices => indices.map(index => userInputHttp.urls[index])).sort());
	});
	it.each([false, true])("aligns input borders by cells with changing Unicode sidebar text (shifted=%s)", shifted => {
		const rows = sidebarUserInputHttp.lines.map((text, row) => {
			const label = row % 2 ? "    中文 sidebar" : "    title";
			const chars: string[] = [], widths: number[] = [];
			for (const char of label) {
				const width = /[\u2e80-\u9fff]/.test(char) ? 2 : 1;
				chars.push(char); widths.push(width);
				if (width === 2) { chars.push(""); widths.push(0); }
			}
			while (chars.length < 31 + (shifted && row === 1 ? 1 : 0)) { chars.push(" "); widths.push(1); }
			for (const char of text.slice(31)) { chars.push(char); widths.push(1); }
			return { chars, widths };
		});
		const term = terminal(rows);
		Object.assign(term, { cols: sidebarUserInputHttp.cols });
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const provider = new TerminalLinks(term, options());
		expect(links(provider, 1).some(link => link.text === sidebarUserInputHttp.urls[0])).toBe(!shifted);
		if (!shifted) expect(links(provider, 2).find(link => link.text === sidebarUserInputHttp.urls[0])?.range).toEqual({ start: { x: 35, y: 2 }, end: { x: 57, y: 2 } });
	});
	it.each(["tail, following prose", "tail; following prose", "tail https://other.example"])("ends a wrapped URL before same-row text: %s (#68)", ending => {
		const rows = ["    https://example.com/long/", `    ${ending}`, "    next/"].map(text => ({ chars: Array.from(text.padEnd(32)) }));
		const term = terminal(rows);
		Object.assign(term, { cols: 32 });
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const config = options(), provider = new TerminalLinks(term, config);
		for (const y of [1, 2]) {
			const link = links(provider, y).find(link => link.text === "https://example.com/long/tail");
			expect(link).toBeDefined();
			if (y === 2) expect(link!.range).toEqual({ start: { x: 5, y }, end: { x: 8, y } });
		}
		expect(links(provider, 3).some(link => link.text.startsWith("https://example.com/long/"))).toBe(false);
		const stale = links(provider, 1)[0];
		rows[1].chars = Array.from("    changed, following prose");
		stale.activate(event({ ctrlKey: true }), stale.text);
		expect(config.openExternal).not.toHaveBeenCalled();
	});
	it("bounds cell reads after ConPTY marks the entire 109 by 81 screen wrapped (#70)", () => {
		const rows = Array.from({ length: 81 }, (_, row) => ({
			chars: Array.from((row === 42 ? "    https://example.com/issue70 " : "    home screen ").padEnd(109)),
			wrapped: row > 0,
		}));
		const term = terminal(rows);
		Object.assign(term, { cols: 109 });
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const getLine = term.buffer.active.getLine.bind(term.buffer.active);
		let cellReads = 0;
		Object.assign(term.buffer.active, { getLine: (row: number) => {
			const line = getLine(row);
			if (!line) return undefined;
			return { ...line, getCell: (col: number) => { cellReads++; return line.getCell(col); } };
		} });
		const provider = new TerminalLinks(term, options());
		expect(links(provider, 43).map(link => link.text)).toEqual(["https://example.com/issue70"]);
		// One cell-map build for the block, shared by every scanner and row.
		expect(cellReads).toBeLessThan(2 * 109 * 81);
		cellReads = 0;
		for (const row of [36, 43, 60, 81]) links(provider, row);
		expect(cellReads).toBe(0);
		provider.dispose();
	});
	it.each(["write", "resize", "scroll", "buffer"])("invalidates logical cell maps after %s", cause => {
		const rows = [{ chars: Array.from("https://example.com/old") }];
		const term = terminal(rows), provider = new TerminalLinks(term, options());
		expect(links(provider)[0].text).toBe("https://example.com/old");
		rows[0].chars = Array.from("https://example.com/new");
		bufferEvent(term, cause);
		expect(links(provider)[0].text).toBe("https://example.com/new");
		provider.dispose();
	});
	it("rebuilds cell maps when the active buffer changes before its event", () => {
		const normal = terminal([{ chars: Array.from("https://normal.example") }]);
		const alternate = terminal([{ chars: Array.from("https://alternate.example") }]);
		Object.assign(normal, { cols: alternate.cols });
		const provider = new TerminalLinks(normal, options());
		const original = normal.buffer.active;
		const stale = links(provider)[0];
		Object.assign(normal.buffer, { active: alternate.buffer.active });
		expect(links(provider)[0].text).toBe("https://alternate.example");
		stale.activate(event(), stale.text);
		Object.assign(normal.buffer, { active: original });
		expect(links(provider)[0].text).toBe("https://normal.example");
		provider.dispose();
	});
	it("preserves long native URLs but excludes oversized blocks from TUI reconstruction", () => {
		const fragments = ["    https://example.com/" + "a".repeat(8), ...Array.from({ length: 7 }, () => "a".repeat(32)), "a".repeat(31) + "/"];
		const url = fragments.join("").trimStart();
		const rows = [...fragments.map((fragment, row) => ({ chars: Array.from(fragment), wrapped: row > 0 })),
			{ chars: Array.from("    continuation"), wrapped: false }];
		const term = terminal(rows);
		Object.assign(term, { cols: 32 });
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const provider = new TerminalLinks(term, options());
		expect(links(provider, 9).map(link => link.text)).toEqual([url]);
		expect(links(provider, 10)).toEqual([]);
		provider.dispose();
	});
	it.each(tableHttpLinks)("opens the complete table HTTP URL $label from every row and confines the click cells", async ({ url }) => {
		const fragments = url.match(/.{1,29}/g)!;
		const rows = fragments.map((fragment, row) => ({ chars: Array.from(`     │ ${row === 0 ? "1" : " "} │ ${fragment.padEnd(29)} │ ${row === 0 ? "272" : "   "} │`) }));
		const term = terminal(rows);
		Object.assign(term, { cols: 52 });
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const config = options();
		const provider = new TerminalLinks(term, config);
		for (let y = 1; y <= rows.length; y++) {
			const found = links(provider, y);
			expect(found.map(link => link.text)).toEqual([url]);
			expect(found[0].range).toEqual({ start: { x: 12, y }, end: { x: 11 + fragments[y - 1].length, y } });
			found[0].activate(event({ ctrlKey: true }), url);
			await vi.waitFor(() => expect(config.openExternal).toHaveBeenCalledTimes(y));
		}
		expect(config.openExternal).toHaveBeenLastCalledWith(url);
		const stale = links(provider, 2)[0];
		rows[rows.length - 1].chars = Array.from("     └───┴───────────────────────────────┴─────┘");
		stale.activate(event({ ctrlKey: true }), url);
		expect(config.openExternal).toHaveBeenCalledTimes(rows.length);
	});
	it.each(multicolumnTableNotes)("opens $note within a separated record while neighboring cells wrap", async ({ note, fragments, lines }) => {
		const rows = lines.map(text => {
			const chars: string[] = [], widths: number[] = [];
			for (const char of text) {
				const width = /[\u2e80-\u9fff]/.test(char) ? 2 : 1;
				chars.push(char); widths.push(width);
				if (width === 2) { chars.push(""); widths.push(0); }
			}
			return { chars, widths };
		});
		const term = terminal(rows);
		Object.assign(term, { cols: 101 });
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const config = options({ hasNote: path => path === note });
		const provider = new TerminalLinks(term, config);
		for (let index = 0; index < fragments.length; index++) {
			const y = index + 2, found = links(provider, y);
			expect(found.map(link => link.text)).toEqual([note]);
			expect(found[0].range).toEqual({ start: { x: 40, y }, end: { x: 39 + fragments[index].length, y } });
			found[0].activate(event({ ctrlKey: true }), note);
			await vi.waitFor(() => expect(config.openNote).toHaveBeenCalledTimes(index + 1));
		}
		for (let y = fragments.length + 2; y <= lines.length; y++) expect(links(provider, y)).toEqual([]);
	});
	it("requires aligned record separators and rechecks them before activating joined notes", () => {
		const fixture = multicolumnTableNotes[0];
		const rows = fixture.lines.map(text => ({ chars: Array.from(text.replace("Pr剪辑基本流", "Section     ").replace("程", "  ")) }));
		const term = terminal(rows);
		Object.assign(term, { cols: 101 });
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const config = options({ hasNote: (value: string) => value === fixture.note });
		const provider = new TerminalLinks(term, config), stale = links(provider, 2)[0];
		expect(stale.text).toBe(fixture.note);
		rows[0].chars.unshift(" ");
		bufferEvent(term);
		expect(links(provider, 2)).toEqual([]);
		stale.activate(event({ ctrlKey: true }), fixture.note);
		expect(config.openNote).not.toHaveBeenCalled();
	});
	it("rejects cached notes if their separator is replaced by data above an older separator", () => {
		const fixture = multicolumnTableNotes[1];
		const blank = " ".repeat(21) + "│" + " ".repeat(15) + "│" + " ".repeat(24) + "│" + " ".repeat(33) + "│    ";
		const rows = [fixture.lines[0], blank, ...fixture.lines].map(text => ({ chars: Array.from(text.replace("预览", "    ")) }));
		const term = terminal(rows);
		Object.assign(term, { cols: 101 });
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const config = options({ hasNote: (value: string) => value === fixture.note }), provider = new TerminalLinks(term, config);
		const stale = links(provider, 4)[0];
		expect(stale.text).toBe(fixture.note);
		rows[2].chars = Array.from(blank);
		stale.activate(event({ ctrlKey: true }), fixture.note);
		expect(config.openNote).not.toHaveBeenCalled();
	});
	it("opens a table URL while neighboring descriptions wrap within a separated record", () => {
		const term = terminal([
			{ chars: Array.from("  ├───────┼────────────────────────┼─────────────┤") },
			{ chars: Array.from("  │ Label │ https://example.com/a  │ First words │") },
			{ chars: Array.from("  │ more  │ .test?q=1              │ more words  │") },
			{ chars: Array.from("  ├───────┼────────────────────────┼─────────────┤") },
		]);
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		for (const y of [2, 3]) expect(links(new TerminalLinks(term, options()), y).map(link => link.text)).toEqual(["https://example.com/a.test?q=1"]);
	});
	it.each([false, true])("opens every captured table URL row with sidebar text and divider=%s", divider => {
		const term = terminal(sidebarTableHttp.lines.map(text => ({ chars: Array.from(divider ? text.slice(0, 18) + "┃" + text.slice(19) : text) })));
		Object.assign(term, { cols: sidebarTableHttp.cols });
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const provider = new TerminalLinks(term, options());
		let fixture = -1;
		for (let index = 0; index < sidebarTableHttp.lines.length; index++) {
			const row = sidebarTableHttp.lines[index];
			if (!row.includes("│")) continue;
			const cells = row.split("│");
			if (cells[1].trim() === "#") continue;
			if (cells[1].trim()) fixture++;
			const found = links(provider, index + 1);
			expect(found.map(link => link.text), `row ${index + 1}: ${row}`).toEqual([tableHttpLinks[fixture].url]);
			expect(found[0].range).toEqual({ start: { x: 28, y: index + 1 }, end: { x: 27 + cells[2].trim().length, y: index + 1 } });
		}
	});
	it("reconstructs a table note while sidebar labels change outside the columns", () => {
		const term = terminal([
			{ chars: Array.from("  Recent session".padEnd(21) + "│ 1 │ Notes/My │") },
			{ chars: Array.from("  Another title".padEnd(21) + "│   │ note.md  │") },
		]);
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const provider = new TerminalLinks(term, options());
		for (const y of [1, 2]) expect(links(provider, y).map(link => link.text)).toEqual(["Notes/My note.md"]);
	});
	it("stops table URLs at new records, column changes, separators and prose", () => {
		const url = "https://example.com/abcdefghij";
		const cell = (text: string, label = " ") => `  │ ${label} │ ${text.padEnd(29)} │`;
		for (const boundary of [cell("suffix", "2"), " " + cell("suffix"), "  ├───┼───────────────────────────────┤",
			cell("following prose"), cell("https://other.example/"), cell("file://outside"), cell("")]) {
			const term = terminal([{ chars: Array.from(cell(url, "1")) }, { chars: Array.from(boundary) }]);
			Object.assign(term, { cols: 44 });
			Object.assign(term.modes, { mouseTrackingMode: "any" });
			expect(links(new TerminalLinks(term, options()))[0].text).toBe(url);
		}
	});
	it("suppresses partial table URLs when a continuation exceeds row or length limits", () => {
		for (const fragments of [["https://example.com/", ...Array.from({ length: 32 }, () => "a".repeat(29))], ["https://example.com/" + "a".repeat(2080), "b".repeat(2080)]]) {
			const width = Math.max(...fragments.map(fragment => fragment.length));
			const term = terminal(fragments.map(fragment => ({ chars: Array.from(`  │ ${fragment.padEnd(width)} │`) })));
			Object.assign(term, { cols: width + 6 });
			Object.assign(term.modes, { mouseTrackingMode: "any" });
			const provider = new TerminalLinks(term, options());
			expect(links(provider)).toEqual([]);
			expect(links(provider, 2)).toEqual([]);
		}
	});
	it("invalidates a table URL when its following boundary changes", () => {
		const url = "https://example.com/abcdefghij";
		const rows = [{ chars: Array.from(`  │ ${url} │`) }, { chars: Array.from("  └───────────────────────────────┘") }];
		const term = terminal(rows);
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const config = options(), link = links(new TerminalLinks(term, config))[0];
		rows[1].chars = Array.from(`  │ ${"suffix".padEnd(url.length)} │`);
		link.activate(event({ ctrlKey: true }), url);
		expect(config.openExternal).not.toHaveBeenCalled();
	});
	it("detects single-row notes beside table borders and preserves table web links", () => {
		expect(findTerminalLinks("  │ Notes/My note.md│ https://example.com │", options()).map(link => link.text))
			.toEqual(["Notes/My note.md", "https://example.com"]);
		const term = terminal([{ chars: Array.from("  │ https://example.com │") }, { chars: Array.from("  │ continuation       │") }]);
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		expect(links(new TerminalLinks(term, options()))[0].text).toBe("https://example.com");
		const noteTerm = terminal([{ chars: Array.from("  │ Notes/Project.md │") }, { chars: Array.from("  │ explanation      │") }]);
		Object.assign(noteTerm.modes, { mouseTrackingMode: "any" });
		expect(links(new TerminalLinks(noteTerm, options()))[0].text).toBe("Notes/Project.md");
	});
	it("retains line and column references continued in the same table cell", () => {
		const term = terminal([{ chars: Array.from("  │ Notes/Project.md │") }, { chars: Array.from("  │ :3:5             │") }]);
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const provider = new TerminalLinks(term, options());
		for (const y of [1, 2]) expect(links(provider, y).map(link => link.text)).toEqual(["Notes/Project.md:3:5"]);
	});
	it("resolves the entire table cell for punctuation and repeated .md filenames", () => {
		const note = "Notes/Project (one), and AGENTS.md.md";
		const config = options({ hasNote: (value: string) => [note, "AGENTS.md.md"].includes(value) });
		for (const fragments of [[note], ["Notes/Project (one),", "and AGENTS.md.md"]]) {
			const term = terminal(fragments.map(fragment => ({ chars: Array.from(`  │ ${fragment.padEnd(40)} │`) })));
			Object.assign(term.modes, { mouseTrackingMode: "any" });
			const provider = new TerminalLinks(term, config);
			for (let y = 1; y <= fragments.length; y++) expect(links(provider, y).map(link => link.text)).toEqual([note]);
		}
	});
	it("reconnects a repeated extension split between table rows instead of opening the shorter note", () => {
		const term = terminal([
			{ chars: Array.from("  │ Notes/AGENTS.md │") },
			{ chars: Array.from("  │ .md             │") },
		]);
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const provider = new TerminalLinks(term, options({ hasNote: (value: string) => ["Notes/AGENTS.md", "Notes/AGENTS.md.md"].includes(value) }));
		for (const y of [1, 2]) expect(links(provider, y).map(link => link.text)).toEqual(["Notes/AGENTS.md.md"]);
	});
	it.each(["`Notes/Project.md`", "See Notes/Project.md", '"Notes/Project.md"'])("preserves ordinary references in a table cell: %s", text => {
		const term = terminal([{ chars: Array.from(`  │ ${text} │`) }]);
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		expect(links(new TerminalLinks(term, options())).map(link => link.text)).toEqual(["Notes/Project.md"]);
	});
	it.each(["`Notes/Project.md`", '"Notes/Project.md"', "(Notes/Project.md)"])("keeps a completed quoted table reference active beside following prose: %s", text => {
		const term = terminal([
			{ chars: Array.from(`  │ ${text.padEnd(24)} │`) },
			{ chars: Array.from(`  │ ${"explanation".padEnd(24)} │`) },
		]);
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const provider = new TerminalLinks(term, options());
		expect(links(provider, 1).map(link => link.text)).toEqual(["Notes/Project.md"]);
		expect(links(provider, 2)).toEqual([]);
	});
	it("keeps an adjacent complete note active when another column wraps", () => {
		const row = (cells: string[]) => `  │ ${cells.map(cell => cell.padEnd(12)).join(" │ ")} │`;
		const term = terminal([
			{ chars: Array.from(row(["Notes/My", "Other.md"])) },
			{ chars: Array.from(row(["note.md", ""])) },
		]);
		Object.assign(term, { cols: 35 });
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const provider = new TerminalLinks(term, options());
		expect(links(provider, 1).map(link => link.text)).toEqual(["Notes/My note.md", "Other.md"]);
		expect(links(provider, 2).map(link => link.text)).toEqual(["Notes/My note.md"]);
	});
	it("rejects missing and outside table paths without salvaging a root basename", () => {
		for (const prefix of ["/outside/Notes/", "../../Notes/", "file:///vault/Notes/", "Missing/"]) {
			const term = terminal([
				{ chars: Array.from(`  │ 1 │ ${prefix.padEnd(24)} │`) },
				{ chars: Array.from(`  │   │ ${"My note.md".padEnd(24)} │`) },
			]);
			Object.assign(term.modes, { mouseTrackingMode: "any" });
			const provider = new TerminalLinks(term, options({ hasNote: (value: string) => value === "My note.md" }));
			expect(links(provider, 1)).toEqual([]);
			expect(links(provider, 2)).toEqual([]);
		}
	});
	it("does not join table cells across separators, changed columns or a new numbered record", () => {
		for (const boundary of ["  ├───┼───────────────────┤", "  │ 2 │ My note.md        │", "   │   │ My note.md        │"]) {
			const term = terminal([
				{ chars: Array.from("  │ 1 │ Notes/            │") },
				{ chars: Array.from(boundary) },
				{ chars: Array.from("  │   │ My note.md        │") },
			]);
			Object.assign(term.modes, { mouseTrackingMode: "any" });
			const provider = new TerminalLinks(term, options());
			for (let y = 1; y <= 3; y++) expect(links(provider, y).map(link => link.text)).not.toContain("Notes/My note.md");
		}
	});
	it("compares table columns by physical cells when another column contains Unicode", () => {
		const strings = ["  │ 中  │ Notes/My │", "  │     │ note.md  │"];
		const rows = strings.map(text => {
			const chars: string[] = [], widths: number[] = [];
			for (const char of text) {
				chars.push(char); widths.push(char === "中" ? 2 : 1);
				if (char === "中") { chars.push(""); widths.push(0); }
			}
			return { chars, widths };
		});
		const term = terminal(rows);
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const provider = new TerminalLinks(term, options());
		for (const y of [1, 2]) expect(links(provider, y).map(link => link.text)).toEqual(["Notes/My note.md"]);
	});
	it("opens the full path from every wrapped table cell row without including borders", async () => {
		const fragments = [
			"study/Science/formal sciences/mathematics/pure",
			"mathematics/analysis/calculus/Single-variable",
			"integral calculus/definite integral/mean value",
			"theorems of definite integrals/mean value",
			"theorems of definite integrals.md",
		];
		const note = fragments.join(" ");
		const rows = fragments.map((fragment, row) => ({ chars: Array.from(`     │ ${row === 0 ? "215" : "   "}   │ ${fragment.padEnd(47)} │    `) }));
		const term = terminal(rows);
		Object.assign(term, { cols: 68 });
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const config = options({ hasNote: (value: string) => value === note });
		const provider = new TerminalLinks(term, config);
		for (let y = 1; y <= rows.length; y++) {
			const found = links(provider, y);
			expect(found.map(link => link.text)).toEqual([note]);
			expect(found[0].range).toEqual({ start: { x: 16, y }, end: { x: 15 + fragments[y - 1].length, y } });
			found[0].activate(event({ ctrlKey: true }), note);
			await vi.waitFor(() => expect(config.openNote).toHaveBeenCalledTimes(y));
		}
		const stale = links(provider, 2)[0];
		rows[0].chars = Array.from("     ├───────┼─────────────────────────────────────────────────┤");
		stale.activate(event({ ctrlKey: true }), note);
		await Promise.resolve();
		expect(config.openNote).toHaveBeenCalledTimes(5);
	});
	it("underlines all wrapped fragments together and removes them on leave/dispose", () => {
		const created: Array<{ style: Record<string, string>; remove: ReturnType<typeof vi.fn> }> = [];
		const screen = { createSpan: () => {
			const element = { style: {}, remove: vi.fn() };
			created.push(element);
			return element;
		} };
		const term = terminal([{ chars: Array.from("    https://resources.anthropic.") }, { chars: Array.from("    com/hubfs/") }]);
		Object.assign(term, { cols: 35, element: { querySelector: () => screen } });
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const provider = new TerminalLinks(term, options());
		const first = links(provider, 1)[0], second = links(provider, 2)[0];
		expect(first.decorations).toEqual({ pointerCursor: true, underline: false });
		first.hover!(event(), first.text);
		expect(created).toHaveLength(2);
		expect(created.map(element => element.style.width)).toEqual([`${28 / 35 * 100}%`, `${10 / 35 * 100}%`]);
		second.hover!(event(), second.text);
		expect(created).toHaveLength(4);
		expect(created[0].remove).toHaveBeenCalledOnce();
		first.leave!(event(), first.text);
		expect(created[2].remove).not.toHaveBeenCalled();
		second.leave!(event(), second.text);
		expect(created[2].remove).toHaveBeenCalledOnce();
		first.hover!(event(), first.text);
		provider.dispose();
		expect(created[4].remove).toHaveBeenCalledOnce();
	});
	it.each(["    ", " ┃  ", "  - "])("reconstructs a TUI-wrapped HTTP URL with prefix %s from every row without partial targets", async (prefix) => {
		const fragments = ["https://resources.anthropic.", "com/hubfs/", "Claude%20Code%20Advanced%20P", "atterns_%20Subagents%2C%20MC", "P%2C%20and%20Scaling%20to%20", "Real%20Codebases.pdf"];
		const rows = fragments.map((fragment, row) => ({ chars: Array.from(`${row === 0 || prefix.includes("┃") ? prefix : "    "}${fragment}`.padEnd(35)) }));
		const term = terminal(rows);
		Object.assign(term, { cols: 35 });
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const config = options();
		const provider = new TerminalLinks(term, config);
		for (let y = 1; y <= rows.length; y++) {
			expect(links(provider, y).map(link => link.text)).toEqual([fragments.join("")]);
			const link = links(provider, y)[0];
			expect(link.range).toEqual({ start: { x: 5, y }, end: { x: 4 + fragments[y - 1].length, y } });
			link.activate(event({ ctrlKey: true }), link.text);
		}
		expect(config.openExternal).toHaveBeenCalledTimes(rows.length);
		expect(config.openExternal).toHaveBeenLastCalledWith(fragments.join(""));
		const stale = links(provider, 3)[0];
		rows[3].chars = Array.from("    changed output");
		stale.activate(event({ ctrlKey: true }), stale.text);
		expect(config.openExternal).toHaveBeenCalledTimes(rows.length);
	});
	it("does not join a short complete URL to prose or another URL", () => {
		for (const url of ["https://example.com", "https://example.com/", "https://example.com/posts/", "https://example.com/?path=/posts/", "https://example.com/#/posts/"]) for (const second of ["    following prose", "    anotherword", "    https://other.example", "  - Other.md", "     extraindent"]) {
			const term = terminal([{ chars: Array.from(`    ${url}`.padEnd(68)) }, { chars: Array.from(second.padEnd(68)) }]);
			Object.assign(term, { cols: 68 });
			Object.assign(term.modes, { mouseTrackingMode: "any" });
			expect(links(new TerminalLinks(term, options()))[0].text).toBe(url);
		}
	});
	it.each(["    ", "  - ", "  ┃    "])("opens a short status ID continuation after a slash break (%s)", async prefix => {
		const url = "https://x.com/taninon/status/2108092225381077459";
		const fragments = ["https://x.com/taninon/status/", "2108092225381077459"];
		const rows = fragments.map((fragment, row) => ({ chars: Array.from(`${row === 0 || prefix.includes("┃") ? prefix : " ".repeat(prefix.length)}${fragment}`.padEnd(80)) }));
		const term = terminal(rows);
		Object.assign(term, { cols: 80 });
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const config = options(), provider = new TerminalLinks(term, config);
		for (const y of [1, 2]) {
			const found = links(provider, y);
			expect(found.map(link => link.text)).toEqual([url]);
			expect(found[0].range).toEqual({ start: { x: prefix.length + 1, y }, end: { x: prefix.length + fragments[y - 1].length, y } });
			found[0].activate(event({ ctrlKey: true }), url);
			await vi.waitFor(() => expect(config.openExternal).toHaveBeenCalledTimes(y));
		}
		expect(config.openExternal).toHaveBeenLastCalledWith(url);
		const stale = links(provider, 1)[0];
		rows[1].chars = Array.from("    changed");
		stale.activate(event({ ctrlKey: true }), url);
		expect(config.openExternal).toHaveBeenCalledTimes(2);
	});
	it("keeps numeric paragraphs separate from root URLs and query/fragment slashes", () => {
		for (const url of ["https://example.com/", "https://example.com/?path=/posts/", "https://example.com/#/posts/"]) {
			const term = terminal([url, "2108092225381077459"].map(text => ({ chars: Array.from(`    ${text}`.padEnd(80)) })));
			Object.assign(term, { cols: 80 });
			Object.assign(term.modes, { mouseTrackingMode: "any" });
			const provider = new TerminalLinks(term, options());
			expect(links(provider, 1).map(link => link.text)).toEqual([url]);
			expect(links(provider, 2)).toEqual([]);
		}
	});
	it("keeps query strings, percent escapes and fragments across bullet/native wraps", () => {
		const rows = [{ chars: Array.from("  - https://example.com/a%") }, { chars: Array.from("    20b?query=long-") }, { chars: Array.from("value&x=1#part."), wrapped: true }];
		const term = terminal(rows);
		Object.assign(term, { cols: 28 });
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const provider = new TerminalLinks(term, options());
		for (const row of [1, 2, 3]) expect(links(provider, row).map(link => link.text)).toEqual(["https://example.com/a%20b?query=long-value&x=1#part"]);
		Object.assign(term.modes, { mouseTrackingMode: "none" });
		expect(links(provider, 1).map(link => link.text)).toEqual(["https://example.com/a%"]);
		expect(links(provider, 2)).toEqual([]);
	});
	it("blocks partial first-row URLs when a recognized continuation exceeds either bound", () => {
		for (const fragments of [
			["https://example.com/", ...Array.from({ length: 32 }, () => "continued/")],
			["https://example.com/", ...Array.from({ length: 21 }, () => "x".repeat(200))],
		]) {
			const cols = Math.max(25, ...fragments.map(fragment => fragment.length + 4));
			const term = terminal(fragments.map(fragment => ({ chars: Array.from(`    ${fragment}`.padEnd(cols)) })));
			Object.assign(term, { cols });
			Object.assign(term.modes, { mouseTrackingMode: "any" });
			expect(links(new TerminalLinks(term, options()), 1)).toEqual([]);
		}
	});
	it("reconnects OpenCode's indented hard-row path layout using exact indexed notes", () => {
		const note = "study/AI/explore AI/agent/subjects/harness engineering/harness engineering.md";
		const rows = [
			{ chars: Array.from("     - study/AI/explore AI/agent/subjects/harness engineering/      ") },
			{ chars: Array.from("       harness engineering.md — added the case study") },
		];
		const term = terminal(rows);
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const config = options({ hasNote: (value: string) => value === note });
		const provider = new TerminalLinks(term, config);
		const first = links(provider, 1)[0];
		expect(first.text).toBe(note);
		expect(first.range.start).toEqual({ x: 8, y: 1 });
		expect(first.range.end).toEqual({ x: rows[0].chars.join("").trimEnd().length, y: 1 });
		expect(links(provider, 2)[0].range).toEqual({ start: { x: 8, y: 2 }, end: { x: 29, y: 2 } });
		rows[1].chars = Array.from("       other engineering.md — replaced output");
		first.activate(event(), first.text);
		expect(config.openNote).not.toHaveBeenCalled();
	});

	it("supports indented word and mid-word breaks while keeping ordinary output separate", () => {
		for (const [first, second] of [["  - Notes/My", "    note.md:3"], ["  - Notes/My no", "    te.md:3"]]) {
			const term = terminal([{ chars: Array.from(first) }, { chars: Array.from(second) }]);
			const provider = new TerminalLinks(term, options());
			expect(links(provider)).toEqual([]);
			Object.assign(term.modes, { mouseTrackingMode: "any" });
			expect(links(provider)[0].text).toBe("Notes/My note.md:3");
		}
	});

	it("opens every row of a note with mixed word, slash and extension breaks", async () => {
		const fragments = [
			"study/Science/formal sciences/mathematics/pure mathematics/",
			"analysis/calculus/Single-variable integral calculus/",
			"definite integral/mean value theorems of definite",
			"integrals/second mean value theorem for definite integrals.",
			"md",
		];
		const note = fragments.slice(0, 3).join("") + " " + fragments.slice(3).join("");
		const rows = fragments.map(fragment => ({ chars: Array.from(`     ${fragment}`.padEnd(68)) }));
		const term = terminal(rows);
		Object.assign(term, { cols: 68 });
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const config = options({ hasNote: (value: string) => value === note });
		const provider = new TerminalLinks(term, config);
		for (let y = 1; y <= rows.length; y++) {
			const found = links(provider, y);
			expect(found.map(link => link.text)).toEqual([note]);
			expect(found[0].range).toEqual({ start: { x: 6, y }, end: { x: 5 + fragments[y - 1].length, y } });
			found[0].activate(event({ ctrlKey: true }), note);
			await vi.waitFor(() => expect(config.openNote).toHaveBeenCalledTimes(y));
		}
		expect(config.openNote).toHaveBeenCalledTimes(5);
		rows[4].chars = Array.from("     txt");
		expect(links(provider, 1)).toEqual([]);
	});

	it("combines TUI indentation with native xterm wraps in a continuation", () => {
		const term = terminal([
			{ chars: Array.from("  - Notes/") },
			{ chars: Array.from("    My ") },
			{ chars: Array.from("note.md:3:2"), wrapped: true },
		]);
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const provider = new TerminalLinks(term, options());
		for (const row of [1, 2, 3]) expect(links(provider, row)[0].text).toBe("Notes/My note.md:3:2");
	});

	it("bounds indexed lookups across mixed-boundary candidates and refreshes them on the next call", () => {
		const rows = Array.from({ length: 8 }, (_, row) => ({
			chars: Array.from("    " + "segment ".repeat(7) + (row === 7 ? "note.md" : "tail")),
		}));
		const term = terminal(rows);
		Object.assign(term, { cols: 68 });
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const hasNote = vi.fn(() => false);
		const provider = new TerminalLinks(term, options({ hasNote }));
		expect(links(provider, 8)).toEqual([]);
		expect(hasNote.mock.calls.length).toBeLessThanOrEqual(2500);
		hasNote.mockImplementation(() => true);
		expect(links(provider, 8).length).toBeGreaterThan(0);
	});

	it("prefers the whole wrapped path over a root basename and preserves following references", () => {
		const term = terminal([
			{ chars: Array.from("  - Notes/") },
			{ chars: Array.from("    My note.md:3, then Other.md") },
		]);
		Object.assign(term.modes, { mouseTrackingMode: "any" });
		const provider = new TerminalLinks(term, options({ hasNote: (value: string) => ["Notes/My note.md", "My note.md", "Other.md"].includes(value) }));
		expect(links(provider, 2).map(link => link.text)).toEqual(["Notes/My note.md:3", "Other.md"]);
	});

	it("does not reconnect missing, outside, differently indented or separate bullet paths", () => {
		for (const [first, second] of [
			["  - /outside/Notes/", "    My note.md"],
			["  - ../../Notes/", "    My note.md"],
			["  - file:///vault/Notes/", "    My note.md"],
			["  - Notes/", "     My note.md"],
			["  - Notes/", "  - My note.md"],
			["  - Notes/", "    Missing.md"],
		]) {
			const term = terminal([{ chars: Array.from(first) }, { chars: Array.from(second) }]);
			Object.assign(term.modes, { mouseTrackingMode: "any" });
			const provider = new TerminalLinks(term, options({ hasNote: (value: string) => ["Notes/My note.md", "My note.md"].includes(value) }));
			expect(links(provider, 1)).toEqual([]);
			const separate = second.startsWith("     ") || second.startsWith("  - ");
			expect(links(provider, 2).map(link => link.text)).toEqual(separate ? ["My note.md"] : []);
		}
	});

	it("returns links for each wrapped row using inclusive cell ranges", () => {
		const term = terminal([{ chars: Array.from("See Notes/My ") }, { chars: Array.from("note.md:42:8"), wrapped: true }]);
		const provider = new TerminalLinks(term, options());
		const first = links(provider), second = links(provider, 2);
		expect(first[0].text).toBe("Notes/My note.md:42:8");
		expect(first[0].range).toEqual({ start: { x: 5, y: 1 }, end: { x: 12, y: 2 } });
		expect(second[0].range).toEqual(first[0].range);
	});
	it("ignores null padding from an alternate-buffer viewport growth while retaining printed wrap spaces", () => {
		const term = terminal([
			{ chars: [...Array.from("See Notes/My "), ...Array.from({ length: 11 }, () => "")] },
			{ chars: [...Array.from("note.md:42:8"), ...Array.from({ length: 12 }, () => "")], wrapped: true },
		]);
		const provider = new TerminalLinks(term, options());
		expect(links(provider, 2)[0]).toMatchObject({ text: "Notes/My note.md:42:8", range: { start: { x: 5, y: 1 }, end: { x: 12, y: 2 } } });
	});
	it("maps CJK, surrogate pairs, combining chars and early wide wraps to cells", () => {
		const term = terminal([
			{ chars: ["中", "", "文", "", "/", ""] , widths: [2, 0, 2, 0, 1, 1] },
			{ chars: ["😀", "", " ", "é", ".", "m", "d"], widths: [2, 0, 1, 1, 1, 1, 1], wrapped: true },
		]);
		const provider = new TerminalLinks(term, options());
		expect(links(provider, 2)[0]).toMatchObject({ text: "中文/😀 é.md", range: { start: { x: 1, y: 1 }, end: { x: 7, y: 2 } } });
	});
	it("never joins hard line breaks and resolves fresh contents after reset", () => {
		const rows = [{ chars: Array.from("Notes/My ") }, { chars: Array.from("note.md") }];
		const term = terminal(rows), provider = new TerminalLinks(term, options());
		expect(links(provider)).toEqual([]);
		rows[0].chars = Array.from("Other.md");
		bufferEvent(term);
		expect(links(provider)[0].text).toBe("Other.md");
		provider.dispose();
		expect(links(provider)).toEqual([]);
	});
	it("only opens HTTP(S) and never opens an absent/outside note", async () => {
		const config = options();
		const provider = new TerminalLinks(terminal([]), config);
		await provider.activate("https://github.com", event());
		await provider.activate("javascript:alert(1)", event());
		await provider.activate("file:///vault/Other.md", event());
		await provider.activate("/outside/Other.md", event());
		await provider.activate("Absent.md", event());
		expect(config.openExternal).toHaveBeenCalledExactlyOnceWith("https://github.com/");
		expect(config.openNote).not.toHaveBeenCalled();
	});
	it("opens notes with preserved location/modifier and rejects TUI owned clicks, selections and nonprimary buttons", async () => {
		const config = options();
		const term = terminal([]);
		const provider = new TerminalLinks(term, config);
		Object.defineProperty(term, "modes", { value: { mouseTrackingMode: "any" } });
		await provider.activate("https://github.com", event());
		expect(config.openExternal).not.toHaveBeenCalled();
		await provider.activate("Other.md:4:2", event({ button: 2, ctrlKey: true }));
		expect(config.openNote).not.toHaveBeenCalled();
		const click = event({ ctrlKey: true });
		await provider.activate("Other.md:4:2", click);
		expect(config.openNote).toHaveBeenCalledExactlyOnceWith({ path: "Other.md", line: 4, column: 2 }, click);
		vi.mocked(config.openNote).mockClear();
		term.hasSelection = () => true;
		await provider.activate("Other.md", click);
		expect(config.openNote).not.toHaveBeenCalled();
	});
	it("reports missing files without opening", async () => {
		const failing = options({ realpath: async () => { throw new Error("ENOENT"); } });
		await new TerminalLinks(terminal([]), failing).activate("Other.md", event());
		expect(failing.onError).toHaveBeenCalledOnce();
		expect(failing.openNote).not.toHaveBeenCalled();
	});
	it("ignores a completed asynchronous lookup after close", async () => {
		const resolves: Array<(value: string) => void> = [];
		const config = options({ realpath: () => new Promise(resolve => resolves.push(resolve)) });
		const provider = new TerminalLinks(terminal([]), config);
		const pending = provider.activate("Other.md", event());
		provider.dispose();
		resolves[0]("/vault"); resolves[1]("/vault/Other.md");
		await pending;
		expect(config.openNote).not.toHaveBeenCalled();
	});
});

const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true })));
describe("actual filesystem boundary checks", () => {
	it("recognizes explicit external paths only when enabled, preserving native paths and locations", () => {
		for (const [text, root, expected, distro] of [
			["/outside/中文 My #note.md:3:5", "/vault", "/outside/中文 My #note.md"],
			["D:\\Other\\My note.md:3:5", "C:\\Vault", "D:\\Other\\My note.md"],
			["\\\\server\\share\\My note.md:3:5", "C:\\Vault", "\\\\server\\share\\My note.md"],
			["/mnt/d/Other/My note.md:3:5", "C:\\Vault", "d:\\Other\\My note.md"],
			["C:\\Other\\My note.md:3:5", "/mnt/c/Vault", "/mnt/c/Other/My note.md"],
			["\\\\wsl.localhost\\Ubuntu\\tmp\\My note.md:3:5", "/home/me/vault", "/tmp/My note.md", "Ubuntu"],
		]) {
			expect(resolveExternalNoteTarget(text, root, distro)).toEqual({ path: expected, line: 3, column: 5, external: true });
			const config = options({ vaultRoot: root, wslDistro: distro, allowExternalNotes: true });
			expect(findTerminalLinks(`Read \`${text}\``, config).map(link => link.text)).toEqual([text]);
			expect(findTerminalLinks(`Read \`${text}\``, { ...config, allowExternalNotes: false })).toEqual([]);
		}
	});
	it.each(["../../Other.md", "Other.md", "/vault/Other.md", "file:///outside/Other.md", "javascript:Other.md", "C:Other.md", "/outside/Other.txt", "/outside/Other.md:0", "/outside/Other.md:99999999999999999999", "/outside/a\nb.md", "\\\\wsl.localhost\\Other\\tmp\\Note.md"])("does not treat %s as an external Markdown path", text => {
		expect(resolveExternalNoteTarget(text, "/vault", "Ubuntu")).toBeNull();
	});
	it("uses the final Markdown extension in external filenames", () => {
		const config = options({ allowExternalNotes: true });
		expect(findTerminalLinks("Read `/outside/AGENTS.md.md:3`.", config).map(link => link.text)).toEqual(["/outside/AGENTS.md.md:3"]);
		expect(findTerminalLinks("/outside/AGENTS.md.backup", config)).toEqual([]);
	});
	it("opens a real external Markdown file with its location and rejects missing files and directories", async () => {
		const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "external-terminal-links-"))); temporary.push(directory);
		const file = path.join(directory, "中文 My #note.md"); writeFileSync(file, "first\nsecond\nthird");
		const folder = path.join(directory, "folder.md"); mkdirSync(folder);
		const config = options({ vaultRoot: path.join(directory, "vault"), allowExternalNotes: true, realpath: undefined });
		const provider = new TerminalLinks(terminal([]), config);
		const click = event({ ctrlKey: true });
		await provider.activate(`${file}:3:5`, click);
		await provider.activate(folder, click);
		await provider.activate(path.join(directory, "Missing.md"), click);
		// Windows async realpath expands 8.3 aliases that realpathSync can retain.
		expect(config.openNote).toHaveBeenCalledExactlyOnceWith({ path: await realpath(file), external: true, line: 3, column: 5 }, click);
		expect(config.openExternal).not.toHaveBeenCalled();
		expect(config.onError).toHaveBeenCalledOnce();
	});
	it("keeps external hover free of filesystem lookups and ignores a lookup completed after close", async () => {
		let finish!: (value: string) => void;
		const config = options({ allowExternalNotes: true, realpath: vi.fn(() => new Promise<string>(resolve => { finish = resolve; })) });
		const provider = new TerminalLinks(terminal([{ chars: Array.from("/outside/My note.md:3") }]), config);
		expect(links(provider)[0].text).toBe("/outside/My note.md:3");
		expect(config.realpath).not.toHaveBeenCalled();
		const directory = mkdtempSync(path.join(tmpdir(), "external-terminal-links-")); temporary.push(directory);
		const file = path.join(directory, "Note.md"); writeFileSync(file, "test");
		const pending = provider.activate("/outside/My note.md:3", event());
		provider.dispose(); finish(file); await pending;
		expect(config.openNote).not.toHaveBeenCalled();
	});
	it("allows an inside note and rejects a symlink escaping the vault", async () => {
		const directory = mkdtempSync(path.join(tmpdir(), "terminal-links-")); temporary.push(directory);
		const root = path.join(directory, "vault"); mkdirSync(root);
		writeFileSync(path.join(root, "Inside.md"), "inside");
		writeFileSync(path.join(directory, "Outside.md"), "outside");
		try { symlinkSync(path.join(directory, "Outside.md"), path.join(root, "Escape.md")); }
		catch (error) { if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return; throw error; }
		const config = options({ vaultRoot: root, hasNote: () => true, realpath: undefined });
		const provider = new TerminalLinks(terminal([]), config);
		await provider.activate("Inside.md", event());
		await provider.activate("Escape.md", event());
		expect(config.openNote).toHaveBeenCalledExactlyOnceWith({ path: "Inside.md", line: undefined, column: undefined }, expect.anything());
	});
});

function interactionFixture(config = options(), term = terminal([{ chars: Array.from("https://github.com") }])) {
	const listeners = new Map<string, (event: MouseEvent) => void>();
	const modes = { mouseTrackingMode: "none" };
	const subscriptions = new Map<string, () => void>();
	const disposers: Array<ReturnType<typeof vi.fn>> = [];
	const screen = { contains: () => true, getBoundingClientRect: () => ({ left: 0, top: 0, width: 240, height: 10 }) };
	Object.assign(term, {
		element: { querySelector: () => screen }, modes,
		registerLinkProvider: vi.fn(() => { const dispose = vi.fn(); disposers.push(dispose); return { dispose }; }),
		onResize: (fn: () => void) => { subscriptions.set("resize", fn); return { dispose: vi.fn() }; },
		onScroll: (fn: () => void) => { subscriptions.set("scroll", fn); return { dispose: vi.fn() }; },
		onWriteParsed: (fn: () => void) => { subscriptions.set("write", fn); return { dispose: vi.fn() }; },
	});
	const container = {
		ownerDocument: {
			addEventListener: (name: string, callback: (event: MouseEvent) => void) => listeners.set(name, callback),
			removeEventListener: (name: string) => listeners.delete(name),
		},
		addEventListener: (name: string, callback: (event: MouseEvent) => void) => listeners.set(name, callback),
		removeEventListener: (name: string) => listeners.delete(name),
	} as unknown as HTMLElement;
	const provider = new TerminalLinks(term, config);
	provider.attach(container);
	const link = links(provider)[0];
	const mouse = (name: string, properties: Partial<MouseEvent> = {}) => {
		const preventDefault = vi.fn(), stopImmediatePropagation = vi.fn();
		const value = event({ clientX: 5, clientY: 5, target: {} as Node, preventDefault, stopImmediatePropagation, ...properties });
		listeners.get(name)?.(value);
		return { ...value, preventDefault, stopImmediatePropagation };
	};
	return { term, provider, link, config, listeners, subscriptions, disposers, mouse, modes };
}

describe("mouse capture ownership and link lifecycle", () => {
	it.each([false, true])("does not open a link when the click clears a prior selection (modified=%s)", modified => {
		const context = interactionFixture();
		let selected = true;
		Object.assign(context.term, { hasSelection: () => selected });
		const down = context.mouse("mousedown", { ctrlKey: modified });
		selected = false; // xterm clears the selection during its mousedown handler.
		const up = context.mouse("mouseup", { ctrlKey: modified });
		context.link.activate(event({ ctrlKey: modified }), context.link.text);
		expect(context.config.openExternal).not.toHaveBeenCalled();
		expect(down.stopImmediatePropagation).not.toHaveBeenCalled();
		expect(up.stopImmediatePropagation).not.toHaveBeenCalled();
		context.mouse("mousedown", { ctrlKey: modified });
		context.mouse("mouseup", { ctrlKey: modified });
		expect(context.config.openExternal).toHaveBeenCalledExactlyOnceWith("https://github.com/");
	});
	it("suppresses OSC 8 activation after xterm clears a selection, including a mouseleave", () => {
		const context = interactionFixture();
		let selected = true;
		const original = context.term.buffer.active.getLine.bind(context.term.buffer.active);
		Object.assign(context.term, { hasSelection: () => selected,
			_core: { _oscLinkService: { getLinkData: () => ({ uri: "https://github.com" }) } } });
		Object.assign(context.term.buffer.active, { getLine: (row: number) => {
			const line = original(row);
			if (!line) return undefined;
			const getCell = line.getCell.bind(line);
			return { ...line, getCell: (col: number) => Object.assign(getCell(col)!, { extended: { urlId: 1 } }) };
		} });
		context.mouse("mousedown");
		selected = false;
		context.mouse("mouseleave");
		context.mouse("mouseup");
		const activate = () => context.term.options.linkHandler!.activate(event({ clientX: 5, clientY: 5, target: {} as Node }), "https://github.com", context.link.range);
		activate();
		expect(context.config.openExternal).not.toHaveBeenCalled();
		context.mouse("mousedown");
		context.mouse("mouseup");
		activate();
		expect(context.config.openExternal).toHaveBeenCalledExactlyOnceWith("https://github.com/");
	});
	it("captures ordinary clicks on the live FishSlop vault path before TUI mouse reporting", async () => {
		const note = "study/AI/DL/LLM/model comparison/benchmarks/misce/FishSlop.md";
		const term = terminal(fishSlopNoteBuffer.lines.map(line => ({
			chars: line.cells.map(cell => cell[0] as string),
			widths: line.cells.map(cell => cell[1] as number), wrapped: line.isWrapped,
		})));
		Object.assign(term, { cols: fishSlopNoteBuffer.cols, rows: fishSlopNoteBuffer.rows });
		const context = interactionFixture(options({ hasNote: value => value === note }), term);
		context.modes.mouseTrackingMode = "any";
		const link = links(context.provider, 24)[0];
		const point = { clientX: (link.range.start.x - 0.5) * 240 / term.cols,
			clientY: (link.range.start.y - 0.5) * 10 / term.rows };
		const down = context.mouse("mousedown", point);
		const up = context.mouse("mouseup", point);
		expect(down.stopImmediatePropagation).toHaveBeenCalledOnce();
		expect(up.stopImmediatePropagation).toHaveBeenCalledOnce();
		await vi.waitFor(() => expect(context.config.openNote).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: note }), expect.anything()));
		expect(context.config.openExternal).not.toHaveBeenCalled();
		vi.mocked(context.config.openNote).mockClear();
		context.mouse("mousedown", point);
		context.mouse("mousemove", { ...point, clientX: point.clientX + 4 });
		context.mouse("mouseup", { ...point, clientX: point.clientX + 4 });
		expect(context.config.openNote).not.toHaveBeenCalled();
		context.provider.dispose();
	});

	it("claims modifier link clicks before the TUI and leaves plain/non-link input alone", async () => {
		const context = interactionFixture();
		context.modes.mouseTrackingMode = "any";
		context.link.hover!(event(), context.link.text);
		const plain = context.mouse("mousedown");
		expect(plain.stopImmediatePropagation).not.toHaveBeenCalled();
		const down = context.mouse("mousedown", { ctrlKey: true });
		const up = context.mouse("mouseup", { ctrlKey: true });
		expect(down.stopImmediatePropagation).toHaveBeenCalledOnce();
		expect(up.stopImmediatePropagation).toHaveBeenCalledOnce();
		expect(context.config.openExternal).toHaveBeenCalledExactlyOnceWith("https://github.com/");
		const outside = context.mouse("mousedown", { ctrlKey: true, clientX: 235 });
		expect(outside.stopImmediatePropagation).not.toHaveBeenCalled();
	});
	it("rejects movement within the same link with and without modifiers", () => {
		for (const modified of [false, true]) {
			const context = interactionFixture();
			context.link.hover!(event(), context.link.text);
			context.mouse("mousedown", { ctrlKey: modified });
			context.mouse("mousemove", { clientX: 65, ctrlKey: modified });
			if (modified) context.mouse("mouseup", { clientX: 65, ctrlKey: true });
			else context.link.activate(event(), context.link.text); // xterm's own same-link drag behavior
			expect(context.config.openExternal).not.toHaveBeenCalled();
		}
	});
	it("refuses disposed links and stale links after writes/resize/scroll", () => {
		for (const cause of ["resize", "scroll", "write", "dispose"]) {
			const context = interactionFixture();
			if (cause === "dispose") context.link.dispose!();
			else {
				if (cause === "resize") Object.assign(context.term, { cols: 25 });
				if (cause === "scroll") Object.assign(context.term.buffer.active, { viewportY: 1 });
				if (cause === "write") Object.assign(context.term.buffer.active, { getLine: () => undefined });
				context.subscriptions.get(cause)!();
			}
			context.link.activate(event(), context.link.text);
			expect(context.config.openExternal).not.toHaveBeenCalled();
		}
	});
	it("keeps a freshly cached link usable when onWriteParsed follows the write callback", () => {
		const context = interactionFixture();
		context.link.hover!(event(), context.link.text);
		context.subscriptions.get("write")!();
		context.mouse("mousedown", { ctrlKey: true });
		context.mouse("mouseup", { ctrlKey: true });
		expect(context.config.openExternal).toHaveBeenCalledExactlyOnceWith("https://github.com/");
	});
	it("hit-tests fresh terminal content without requiring a cached hover and activates once", () => {
		const context = interactionFixture();
		const down = context.mouse("mousedown");
		const up = context.mouse("mouseup");
		context.link.activate(event(), context.link.text); // xterm's later callback
		expect(down.stopImmediatePropagation).not.toHaveBeenCalled();
		expect(up.stopImmediatePropagation).not.toHaveBeenCalled();
		expect(context.config.openExternal).toHaveBeenCalledExactlyOnceWith("https://github.com/");
	});
	it("consumes a captured modifier release after write/resize/scroll/mouseleave cancellation", () => {
		for (const cause of ["write", "resize", "scroll", "mouseleave"]) {
			const context = interactionFixture();
			context.modes.mouseTrackingMode = "any";
			context.mouse("mousedown", { ctrlKey: true });
			if (cause === "write") Object.assign(context.term.buffer.active, { getLine: () => undefined });
			if (cause === "mouseleave") context.mouse("mouseleave");
			else context.subscriptions.get(cause)!();
			const up = context.mouse("mouseup", { ctrlKey: true });
			expect(up.stopImmediatePropagation).toHaveBeenCalledOnce();
			expect(context.config.openExternal).not.toHaveBeenCalled();
			// A subsequent unmatched release is not swallowed.
			expect(context.mouse("mouseup").stopImmediatePropagation).not.toHaveBeenCalled();
		}
	});
	it("cancels async note validation after resize/write/scroll and removes every handler on close", async () => {
		for (const cause of ["resize", "write", "scroll"]) {
			const resolve: Array<(value: string) => void> = [];
			const context = interactionFixture(options({ realpath: () => new Promise(done => resolve.push(done)) }));
			const pending = context.provider.activate("Other.md", event());
			context.subscriptions.get(cause)!();
			resolve[0]("/vault"); resolve[1]("/vault/Other.md");
			await pending;
			expect(context.config.openNote).not.toHaveBeenCalled();
			context.provider.dispose(); context.provider.dispose();
			expect(context.listeners.size).toBe(0);
			expect(context.disposers[0]).toHaveBeenCalledOnce();
			expect(context.term.options.linkHandler).toBeUndefined();
		}
	});
	it("validates OSC 8 activation against the current cell URI instead of a stale hover", () => {
		const context = interactionFixture();
		let id = 1;
		const original = context.term.buffer.active.getLine.bind(context.term.buffer.active);
		Object.assign(context.term.buffer.active, { getLine: (row: number) => {
			const line = original(row);
			if (!line) return undefined;
			const getCell = line.getCell.bind(line);
			return { ...line, getCell: (col: number) => Object.assign(getCell(col)!, { extended: { urlId: id } }) };
		} });
		Object.assign(context.term, { _core: { _oscLinkService: { getLinkData: (id: number) => ({ uri: id === 1 ? "https://old.example" : id === 2 ? "https://new.example" : "javascript:alert(1)" }) } } });
		const range = { start: { x: 1, y: 1 }, end: { x: 17, y: 1 } };
		context.term.options.linkHandler!.hover!(event({ clientX: 5, clientY: 5, target: {} as Node }), "https://old.example", range);
		id = 2;
		context.term.options.linkHandler!.activate(event({ clientX: 5, clientY: 5, target: {} as Node }), "https://old.example", range);
		expect(context.config.openExternal).not.toHaveBeenCalled();
		context.mouse("mousedown", { ctrlKey: true }); context.mouse("mouseup", { ctrlKey: true });
		expect(context.config.openExternal).toHaveBeenCalledExactlyOnceWith("https://new.example/");
		vi.mocked(context.config.openExternal).mockClear();
		id = 3; // A safe-looking visible URL must not override an unsafe OSC 8 URI.
		context.mouse("mousedown", { ctrlKey: true }); context.mouse("mouseup", { ctrlKey: true });
		context.link.activate(event({ clientX: 5, clientY: 5, target: {} as Node }), context.link.text); // xterm's lower-priority textual fallback
		expect(context.config.openExternal).not.toHaveBeenCalled();
		id = 0; // Plain text replaces OSC 8: the stale URI must not remain active.
		context.term.options.linkHandler!.activate(event({ clientX: 5, clientY: 5, target: {} as Node }), "https://old.example", range);
		expect(context.config.openExternal).not.toHaveBeenCalled();
		expect(currentOsc8Link(context.term, { x: 1, y: 1 })).toEqual({ present: false });
	});
	it("fails closed when OSC 8 URL metadata exists but the registry is unavailable", () => {
		const term = terminal([{ chars: ["x"] }]);
		Object.assign(term.buffer.active, { getLine: () => ({ getCell: () => ({ extended: { urlId: 1 } }) }) });
		expect(currentOsc8Link(term, { x: 1, y: 1 })).toEqual({ present: true, uri: undefined });
	});
	it("retains a captured primary release when another mouse button is pressed", () => {
		const context = interactionFixture();
		context.modes.mouseTrackingMode = "any";
		context.mouse("mousedown", { ctrlKey: true });
		context.mouse("mousedown", { button: 2 });
		context.subscriptions.get("resize")!();
		expect(context.mouse("mouseup", { ctrlKey: true }).stopImmediatePropagation).toHaveBeenCalledOnce();
		expect(context.config.openExternal).not.toHaveBeenCalled();
	});
});
