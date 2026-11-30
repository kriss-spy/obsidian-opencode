import { hasControlCharacter } from "./controlCharacters";
import type { IBufferCellPosition, ILink, ILinkProvider, Terminal } from "@xterm/xterm";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { currentOsc8Link } from "./xtermOsc8";

export interface NoteTarget {
	path: string;
	/** Absolute filesystem path outside the vault. */
	external?: boolean;
	line?: number;
	column?: number;
}

export interface TerminalLinkOptions {
	vaultRoot: string;
	hasNote(path: string): boolean;
	openNote(target: NoteTarget, event: MouseEvent): Promise<void>;
	openExternal(url: string): Promise<unknown>;
	isModEvent(event: MouseEvent): boolean;
	onError(error: unknown): void;
	wslDistro?: string;
	/** Obsidian 1.14.2+ can open individual Markdown files. */
	allowExternalNotes?: boolean;
	/** Override only for filesystem-independent tests. Production always uses realpath. */
	realpath?: (path: string) => Promise<string>;
}

export function safeWebUrl(text: string): string | null {
	if (!/^https?:\/\//i.test(text) || (text.includes(" ") || hasControlCharacter(text))) return null;
	try {
		const url = new URL(text);
		return url.hostname && (url.protocol === "http:" || url.protocol === "https:") ? url.href : null;
	} catch {
		return null;
	}
}

function pathApi(root: string): typeof path.posix {
	return /^[a-z]:[\\/]|^\\\\/i.test(root) ? path.win32 : path.posix;
}

function nativePath(text: string, root: string, distro?: string): string | null {
	if (pathApi(root) === path.win32) {
		const mounted = /^\/mnt\/([a-z])(?:\/(.*))?$/i.exec(text);
		if (mounted) return `${mounted[1]}:\\${mounted[2] ?? ""}`.replace(/\//g, "\\");
		return text.replace(/\//g, "\\");
	}
	const drive = /^([a-z]):[\\/](.*)$/i.exec(text);
	// WSL's automount aliases are useful only when the active vault uses that mount.
	if (drive) return /^\/mnt\/[a-z](?:\/|$)/i.test(root)
		? `/mnt/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, "/")}` : null;
	const unc = /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)\\(.*)$/i.exec(text);
	if (unc) return distro && unc[1].toLowerCase() === distro.toLowerCase()
		? `/${unc[2].replace(/\\/g, "/")}` : null;
	if (/^\\\\/.test(text)) return null;
	return text.replace(/\\/g, "/");
}

function containedRelative(root: string, target: string): string | null {
	const api = pathApi(root);
	const relative = api.relative(api.resolve(root), api.resolve(target));
	return relative && relative !== ".." && !relative.startsWith(`..${api.sep}`) && !api.isAbsolute(relative)
		? relative.split(api.sep).join("/") : null;
}

function parseNoteTarget(text: string, root: string, distro?: string): NoteTarget | null {
	if (hasControlCharacter(text) || /^[a-z][a-z\d+.-]*:\/\//i.test(text)) return null;
	const match = /^(.*\.md)(?::([1-9]\d*))?(?::([1-9]\d*))?$/i.exec(text);
	if (!match) return null;
	if (/^[a-z][a-z\d+.-]*:/i.test(match[1]) && !/^[a-z]:[\\/]/i.test(match[1])) return null;
	const native = nativePath(match[1], root, distro);
	if (!native) return null;
	const api = pathApi(root);
	// Drive-relative and Windows root-relative paths depend on process cwd/drive.
	if (api === path.win32 && (/^[a-z]:[^\\]/i.test(native) || /^\\(?!\\)/.test(native))) return null;
	const line = match[2] ? Number(match[2]) : undefined;
	const column = match[3] ? Number(match[3]) : undefined;
	if ((line !== undefined && !Number.isSafeInteger(line)) || (column !== undefined && !Number.isSafeInteger(column))) return null;
	return { path: native, line, column };
}

export function resolveNoteTarget(text: string, root: string, distro?: string): NoteTarget | null {
	const target = parseNoteTarget(text, root, distro);
	if (!target) return null;
	const api = pathApi(root);
	const relative = containedRelative(root, api.resolve(root, target.path));
	return relative ? { ...target, path: relative } : null;
}

export function resolveExternalNoteTarget(text: string, root: string, distro?: string): NoteTarget | null {
	// Only explicit full paths qualify; relative traversal must stay vault-bound.
	if (!/^(?:\/(?!\/)|[a-z]:[\\/]|\\\\)/i.test(text)) return null;
	const target = parseNoteTarget(text, root, distro);
	if (!target) return null;
	const api = pathApi(root);
	if (!api.isAbsolute(target.path) || containedRelative(root, target.path)) return null;
	return { ...target, path: api.normalize(target.path), external: true };
}

type NoteLinkOptions = Pick<TerminalLinkOptions, "vaultRoot" | "hasNote" | "wslDistro" | "allowExternalNotes">;

interface TextMatch { start: number; end: number; text: string; note?: NoteTarget }

function indexedNote(text: string, options: NoteLinkOptions): NoteTarget | null {
	const literal = resolveNoteTarget(text, options.vaultRoot, options.wslDistro);
	if (literal && options.hasNote(literal.path)) return literal;
	// Markdown destinations can encode spaces and Unicode. Preserve actual
	// percent-containing filenames first, decode once, and recheck containment.
	if (!text.includes("%")) return null;
	try {
		const decoded = resolveNoteTarget(decodeURIComponent(text), options.vaultRoot, options.wslDistro);
		return decoded && options.hasNote(decoded.path) ? decoded : null;
	} catch {
		return null;
	}
}

function matchingNote(text: string, options: NoteLinkOptions,
	cache?: Map<string, NoteTarget | null>): NoteTarget | null {
	const cached = cache?.get(text);
	if (cached !== undefined) return cached;
	const target = indexedNote(text, options);
	const note = target ? target
		: options.allowExternalNotes ? resolveExternalNoteTarget(text, options.vaultRoot, options.wslDistro) : null;
	cache?.set(text, note);
	return note;
}

/** Vault paths use the index; external candidates require an explicit root. */
export function findTerminalLinks(text: string, options: NoteLinkOptions, noteStartLimit = text.length,
	noteCache?: Map<string, NoteTarget | null>): TextMatch[] {
	const links: TextMatch[] = [];
	const urls = /https?:\/\/[^\s<>"'`]+/gi;
	let match: RegExpExecArray | null;
	while ((match = urls.exec(text))) {
		let value = match[0].replace(/[.,!?:;]+$/, "");
		// Retain balanced URL parentheses, trim surrounding prose punctuation.
		while (/[)\]}]$/.test(value)) {
			const close = value.slice(-1);
			const open = close === ")" ? "(" : close === "]" ? "[" : "{";
			if (value.split(close).length <= value.split(open).length) break;
			value = value.slice(0, -1);
		}
		if (safeWebUrl(value)) links.push({ start: match.index, end: match.index + value.length, text: value });
	}
	const ends = /\.md(?::[1-9]\d*(?::[1-9]\d*)?)?(?=$|[\s`"'<>\])},;.!?|│┃])/gi;
	let previousEnd = 0;
	while ((match = ends.exec(text))) {
		const end = match.index + match[0].length;
		// An external candidate has no index to disambiguate intermediate .md
		// suffixes (README.md.md) from the complete filename.
		if (options.allowExternalNotes && /^\.[^\s`"'<>()[\]{},;.!?|│┃]/.test(text.slice(end))) continue;
		// Try the complete phrase before its suffixes: commas, semicolons and
		// brackets can belong to an indexed note name, including quoted paths.
		let phraseStart = match.index;
		while (phraseStart > previousEnd && !/[\n\r\t`"'<>|│┃]/.test(text[phraseStart - 1])) phraseStart--;
		previousEnd = end;
		if (end - phraseStart > 4096) continue;
		for (let start = phraseStart; start <= Math.min(match.index, noteStartLimit); start++) {
			if (start > phraseStart && !/[\s(),;{}[\]]/.test(text[start - 1])) continue;
			if (/\s/.test(text[start])) continue;
			const value = text.slice(start, end);
			const explicit = /^(?:[a-z]:[\\/]|[\\/]|\.\.[\\/]|[a-z][a-z\d+.-]*:\/\/)/i.test(value);
			if (links.some(link => start < link.end && end > link.start)) break;
			const note = matchingNote(value, options, noteCache);
			if (note) {
				links.push({ start, end, text: value, note });
				break;
			}
			if (explicit) {
				// Never shed an explicit root within an item. Bare prose can have
				// independent punctuation-delimited items; quoted paths cannot.
				const delimiter = /[`"']/.test(text[phraseStart - 1] ?? "") ? -1 : value.search(/[,;{}[\]]/);
				if (delimiter < 0) break;
				start += delimiter; // The next iteration starts after the delimiter.
			}
		}
	}
	return links.sort((a, b) => a.start - b.start);
}

interface LogicalLine { text: string; starts: IBufferCellPosition[]; ends: IBufferCellPosition[] }

/** Sidebar text varies by row; input borders align by physical screen cells. */
function inputBorder(line: LogicalLine): { offset: number; column: number; contentColumn: number; marker: string } | null {
	const match = /(?:^ +| {2,})([┃│]) {2,}/.exec(line.text);
	if (!match) return null;
	const border = match.index + match[0].indexOf(match[1]);
	const offset = match.index + match[0].length;
	const column = line.starts[border].x;
	return { offset, column, contentColumn: column + offset - border, marker: match[1] };
}

/** Map UTF-16 string offsets to xterm's 1-based, inclusive cell coordinates. */
function logicalLine(terminal: Terminal, y: number): LogicalLine | null {
	const buffer = terminal.buffer.active;
	let first = y - 1;
	if (!buffer.getLine(first)) return null;
	// Bound work for malicious/very long unbroken output; do not detect truncated links.
	while (first > 0 && buffer.getLine(first)?.isWrapped) {
		if (y - 1 - first > 128) return null;
		first--;
	}
	const result: LogicalLine = { text: "", starts: [], ends: [] };
	for (let row = first; row < buffer.length; row++) {
		const line = buffer.getLine(row);
		if (!line || (row > first && !line.isWrapped)) break;
		if (row - first > 128) return null;
		const next = buffer.getLine(row + 1);
		// Shrinking the alternate buffer can retain cells beyond the viewport.
		// They are invisible stale output, not part of the displayed link.
		const visibleLength = Math.min(line.length, terminal.cols);
		let length = visibleLength;
		// In the alternate buffer xterm preserves old wraps when the viewport
		// grows, padding the formerly full row with empty cells. Printed spaces
		// have chars=" "; only null padding must be omitted from the logical text.
		while (length > 0 && !line.getCell(length - 1)?.getChars()) length--;
		for (let col = 0; col < length; col++) {
			const cell = line.getCell(col);
			if (!cell || cell.getWidth() === 0) continue;
			const chars = cell.getChars();
			// Wide characters wrap early, leaving an empty final cell as padding.
			if (!chars && col === visibleLength - 1 && next?.isWrapped && next.getCell(0)?.getWidth() === 2) continue;
			const value = chars || " ";
			result.text += value;
			if (result.text.length > 16384) return null;
			for (let i = 0; i < value.length; i++) {
				result.starts.push({ x: col + 1, y: row + 1 });
				result.ends.push({ x: col + Math.max(1, cell.getWidth()), y: row + 1 });
			}
		}
	}
	return result;
}

type LineReader = (y: number) => LogicalLine | null;

/** Cell maps belong to one buffer snapshot, shared by all hover scanners. */
class LogicalLineCache {
	private buffer: Terminal["buffer"]["active"] | undefined;
	private firstRows = new Map<number, number>();
	private lastRows = new Map<number, number>();
	private lines = new Map<number, LogicalLine | null>();
	private borderedRows = new Map<number, LogicalLine | null>();

	constructor(private terminal: Terminal) {}

	invalidate(): void {
		this.buffer = this.terminal.buffer.active;
		this.firstRows.clear();
		this.lastRows.clear();
		this.lines.clear();
		this.borderedRows.clear();
	}

	read(y: number, maxRows = 129): LogicalLine | null {
		if (this.buffer !== this.terminal.buffer.active) this.invalidate();
		const buffer = this.terminal.buffer.active, row = y - 1;
		if (!buffer.getLine(row)) return null;
		let first = this.firstRows.get(row);
		if (first === undefined) {
			first = row;
			while (first > 0 && buffer.getLine(first)?.isWrapped) {
				const known = this.firstRows.get(first);
				if (known !== undefined) { first = known; break; }
				first--;
			}
			let last = this.lastRows.get(first) ?? first;
			while (last + 1 < buffer.length && buffer.getLine(last + 1)?.isWrapped) last++;
			for (let index = first; index <= last; index++) this.firstRows.set(index, first);
			this.lastRows.set(first, last);
		}
		// Reject oversized TUI candidates before allocating per-character maps.
		// Ordinary native wraps retain the existing 129-row/16 KiB limits.
		if ((this.lastRows.get(first) ?? first) - first + 1 > maxRows) {
			if (maxRows !== 8 && maxRows !== 1) return null;
			// Resize can mark an entire TUI frame wrapped. Reuse the bounded
			// ordinary cell map, but honor explicit input-box borders as rows.
			// Unbordered native output keeps its normal wrap semantics.
			if (!this.borderedRows.has(row)) {
				const block = this.read(y);
				const start = block?.starts.findIndex(cell => cell.y === y) ?? -1;
				let end = start;
				while (block && end >= 0 && end < block.starts.length && block.starts[end].y === y) end++;
				const line = block && start >= 0 ? { text: block.text.slice(start, end), starts: block.starts.slice(start, end), ends: block.ends.slice(start, end) } : null;
				this.borderedRows.set(row, line);
			}
			const line = this.borderedRows.get(row) ?? null;
			return maxRows === 1 || (line && inputBorder(line)) ? line : null;
		}
		if (!this.lines.has(first)) this.lines.set(first, logicalLine(this.terminal, first + 1));
		return this.lines.get(first) ?? null;
	}
}

interface LinkLine {
	line: LogicalLine;
	current: () => boolean;
	continuation?: "note" | "web";
	suffix?: ILink["range"];
	suffixes?: ILink["range"][];
	blocked?: boolean;
	noteStartLimit?: number;
	exactNote?: boolean;
	exactWeb?: boolean;
}

/** Each TUI break may independently remove a word space or split a word. */
function appendNoteFragments(candidates: LogicalLine[], fragment: LogicalLine): LogicalLine[] {
	return candidates.flatMap(candidate => (/[\\/]$/.test(candidate.text) ? [""] : [" ", ""]).map(separator => ({
		text: candidate.text + separator + fragment.text,
		starts: [...candidate.starts, ...(separator ? [candidate.ends[candidate.ends.length - 1]] : []), ...fragment.starts],
		ends: [...candidate.ends, ...(separator ? [candidate.ends[candidate.ends.length - 1]] : []), ...fragment.ends],
	}))).filter(candidate => candidate.text.length <= 4096);
}

interface TableRow { cells: LogicalLine[]; borders: string; leftEdge: number; rightEdges: number[] }

function tableRow(line: LogicalLine): TableRow | null {
	const text = line.text.replace(/ +[█▄▀▐▌] *$/, "");
	// Session-sidebar text can precede the table. Its cells are not columns.
	// Prefer the thin table border over a thick sidebar divider.
	const opening = / {2,}│/.exec(text) ?? / {2,}┃/.exec(text);
	if (!opening || !/[│┃] *$/.test(text) || line.starts[0]?.y !== line.ends[line.ends.length - 1]?.y) return null;
	const first = opening.index + opening[0].length - 1;
	const borders = Array.from(text.matchAll(/[│┃]/g), match => match.index ?? 0).filter(index => index >= first);
	if (borders.length < 2 || borders.length > 17) return null;
	const cells = borders.slice(0, -1).map((border, index) => {
		let start = border + 1, end = borders[index + 1];
		while (start < end && text[start] === " ") start++;
		while (end > start && text[end - 1] === " ") end--;
		return { text: text.slice(start, end), starts: line.starts.slice(start, end), ends: line.ends.slice(start, end) };
	});
	// Compare physical columns, not UTF-16 offsets: Unicode cells are wider.
	return { cells, borders: borders.map(index => `${text[index]}:${line.starts[index].x}`).join(","),
		leftEdge: line.starts[borders[0]].x, rightEdges: borders.slice(1).map(index => line.starts[index].x) };
}

/** A physical separator defines a record even when all its columns wrap. */
function tableRecordEvidence(first: number, table: TableRow, limit: number, read: LineReader): Array<{ y: number; text: string }> | null {
	const evidence: Array<{ y: number; text: string }> = [];
	for (let row = first - 1; row >= Math.max(1, first - limit); row--) {
		const line = read(row);
		if (!line || line.starts[0]?.y !== row) return null;
		evidence.push({ y: row, text: line.text });
		const start = line.starts.findIndex(cell => cell.x === table.leftEdge);
		const end = line.ends.findIndex(cell => cell.x === table.rightEdges[table.rightEdges.length - 1]);
		if (start < 0 || end < start) return null;
		const text = line.text.slice(start, end + 1);
		if (/^[┌├][─━]+(?:[┬┼][─━]+)+[┐┤]$/.test(text)) {
			const edges = Array.from(text.matchAll(/[┌├┬┼┐┤]/g), match => line.starts[start + (match.index ?? 0)].x);
			return edges.join(",") === [table.leftEdge, ...table.rightEdges].join(",") ? evidence : null;
		}
		if (tableRow(line)?.borders !== table.borders) return null;
	}
	return null;
}

/** A new numbered row remains a boundary even without a drawn separator. */
function peerRecordBoundary(next: TableRow, column: number, separated: boolean): boolean {
	return next.cells.some((peer, index) => index !== column && Boolean(peer.text) &&
		(!separated || (index < column && /^\d+$/.test(peer.text))));
}

/** Join URL tokens within the same bordered cell, keeping every URL byte. */
function wrappedTableWebLinks(terminal: Terminal, y: number, read: LineReader): LinkLine[] {
	if (terminal.modes.mouseTrackingMode === "none") return [];
	const result: LinkLine[] = [];
	for (let first = Math.max(1, y - 31); first <= y; first++) {
		const initial = read(first);
		const table = initial && tableRow(initial);
		if (!initial || initial.starts[0]?.y !== first || !table) continue;
		for (let column = 0; column < table.cells.length; column++) {
			let line = table.cells[column];
			if (!/^https?:\/\/[^\s<>"'`]*$/i.test(line.text) || line.text.length > 4096) continue;
			const separated = tableRecordEvidence(first, table, 32, read);
			const sources = [{ y: first, text: initial.text }];
			const ranges = [{ start: line.starts[0], end: line.ends[line.ends.length - 1] }];
			let bounded = true, row = first + 1;
			for (; row <= terminal.buffer.active.length; row++) {
				const next = read(row);
				const nextTable = next && tableRow(next);
				if (!next || next.starts[0]?.y !== row || !nextTable || nextTable.borders !== table.borders ||
					peerRecordBoundary(nextTable, column, Boolean(separated))) break;
				const fragment = nextTable.cells[column];
				if (!/^[^\s<>"'`]+$/.test(fragment.text) || /^[a-z][a-z\d+.-]*:\/\//i.test(fragment.text)) break;
				const remaining = table.rightEdges[column] - line.ends[line.ends.length - 1].x - 2;
				// Short completed URLs must not swallow a following prose token.
				const width = fragment.ends[fragment.ends.length - 1].x - fragment.starts[0].x + 1;
				if (remaining > 6 && (!/[/.%?=&_,+-]$/.test(line.text) || width <= remaining)) break;
				if (row >= first + 32 || line.text.length + fragment.text.length > 4096) { bounded = false; break; }
				line = { text: line.text + fragment.text, starts: [...line.starts, ...fragment.starts], ends: [...line.ends, ...fragment.ends] };
				ranges.push({ start: fragment.starts[0], end: fragment.ends[fragment.ends.length - 1] });
				sources.push({ y: row, text: next.text });
			}
			if (line.ends[line.ends.length - 1].y < y || (bounded && !safeWebUrl(line.text))) continue;
			const following = read(row)?.text;
			result.push({ line, exactWeb: true, continuation: sources.length > 1 || !bounded ? "web" : undefined,
				blocked: !bounded, suffixes: ranges,
				current: () => (!separated || separated.every(source => read(source.y)?.text === source.text)) &&
					sources.every(source => read(source.y)?.text === source.text) && read(row)?.text === following });
		}
	}
	return result;
}

/** Reconnect one bordered cell, never across record or column boundaries. */
function wrappedTableNotes(terminal: Terminal, y: number, read: LineReader): LinkLine[] {
	if (terminal.modes.mouseTrackingMode === "none") return [];
	const result: LinkLine[] = [];
	for (let first = Math.max(1, y - 7); first <= y; first++) {
		const initial = read(first);
		const table = initial && tableRow(initial);
		if (!initial || initial.starts[0]?.y !== first || !table) continue;
		for (let column = 0; column < table.cells.length; column++) {
			const cell = table.cells[column];
			if (!cell.text || cell.text.length > 4096) continue;
			const separated = tableRecordEvidence(first, table, 8, read);
			const ranges = [{ start: cell.starts[0], end: cell.ends[cell.ends.length - 1] }];
			result.push({ line: cell, exactNote: true, suffixes: ranges.slice(),
				current: () => read(first)?.text === initial.text });
			let candidates = [cell];
			const sources = [{ y: first, text: initial.text }];
			for (let row = first + 1; row < first + 8; row++) {
				const next = read(row);
				const nextTable = next && tableRow(next);
				if (!next || next.starts[0]?.y !== row || !nextTable || nextTable.borders !== table.borders ||
					peerRecordBoundary(nextTable, column, Boolean(separated)) || !nextTable.cells[column].text) break;
				if (candidates.every(candidate => /\.md(?::[1-9]\d*(?::[1-9]\d*)?)?[`"')\]]+$/i.test(candidate.text))) break;
				if (candidates.every(candidate => /\.md(?::[1-9]\d*(?::[1-9]\d*)?)?$/i.test(candidate.text)) &&
					!/^\.|^:[1-9]\d*(?::[1-9]\d*)?$/.test(nextTable.cells[column].text)) break;
				candidates = appendNoteFragments(candidates, nextTable.cells[column]);
				if (!candidates.length) break;
				sources.push({ y: row, text: next.text });
				const fragment = nextTable.cells[column];
				ranges.push({ start: fragment.starts[0], end: fragment.ends[fragment.ends.length - 1] });
				if (row < y) continue;
				const snapshot = sources.slice();
				for (const candidate of candidates) result.push({ line: candidate, continuation: "note", exactNote: true,
					suffixes: ranges.slice(),
					current: () => (!separated || separated.every(source => read(source.y)?.text === source.text)) &&
						snapshot.every(source => read(source.y)?.text === source.text) });
			}
		}
	}
	return result;
}

/** Join URL tokens only within a bounded, consistently indented TUI wrap. */
function wrappedWebLines(terminal: Terminal, y: number, read: LineReader): LinkLine[] {
	if (terminal.modes.mouseTrackingMode === "none") return [];
	const result: LinkLine[] = [];
	const content = (text: string) => text.replace(/ +[█▄▀▐▌┃│] *$/, "").trimEnd();
	for (let first = Math.max(1, y - 31); first <= y; first++) {
		const initial = read(first);
		if (!initial || initial.starts[0]?.y !== first || tableRow(initial)) continue;
		const border = inputBorder(initial);
		const indent = border?.offset ?? /^ {2,}(?:[-*•] )?/.exec(initial.text)?.[0].length;
		if (!indent) continue;
		const start = /https?:\/\/[^\s<>"'`]*$/i.exec(content(initial.text));
		if (!start || start.index < indent) continue;
		const opening = initial.text[start.index - 1];
		let line: LogicalLine = { text: start[0], starts: initial.starts.slice(start.index, start.index + start[0].length), ends: initial.ends.slice(start.index, start.index + start[0].length) };
		const sources = [{ y: first, text: initial.text }];
		let row = initial.ends[initial.ends.length - 1].y + 1;
		let bounded = true;
		while (row <= terminal.buffer.active.length) {
			const end = line.ends[line.ends.length - 1];
			// OpenCode leaves a small right margin or wraps at URL separators.
			// A short completed URL must not consume a following paragraph.
			if (terminal.cols - end.x > 6 && !/[/.%?=&_-]$/.test(line.text)) break;
			const next = read(row);
			if (!next || next.starts[0]?.y !== row) break;
			const nextBorder = inputBorder(next);
			if (border && (!nextBorder || nextBorder.column !== border.column || nextBorder.contentColumn !== border.contentColumn || nextBorder.marker !== border.marker)) break;
			const offset = border ? nextBorder!.offset : indent;
			const text = content(next.text);
			if (!border && !text.startsWith(" ".repeat(indent))) break;
			const token = /^[^\s<>"'`]+/.exec(text.slice(offset))?.[0];
			if (!token || /^(?:[-*•]|[a-z][a-z\d+.-]*:\/\/)/i.test(token)) break;
			const remainder = text.slice(offset + token.length).replace(/^["'`\])},;.!?]+/, "").trim();
			const pathId = /^\d+[.,!?:;\])}]*$/.test(token) &&
				/^https?:\/\/[^/?#]+\/[^?#]+\/$/i.test(line.text);
			// A wrapped URL can finish before another URL or comma/semicolon-
			// separated prose on the same row (notably in the input box).
			// Keep rejecting ordinary multi-word prose as a continuation.
			const closesDestination = opening === "(" ? /\)[.,!?:;]*$/.test(token)
				: opening === "[" ? /\][.,!?:;]*$/.test(token) : pathId && /[\])}][.,!?:;]*$/.test(token);
			if (remainder && !closesDestination && !/[,;]$/.test(token) && !/^https?:\/\//i.test(remainder)) break;
			// TUI wrapping can break before a numeric resource ID even when it
			// would fit in the remaining cells. A non-root slash path plus an
			// all-digit continuation is stronger evidence than available width.
			if (terminal.cols - end.x > 6 && token.length <= terminal.cols - end.x - 4 && !pathId) break;
			if (row >= first + 32 || line.text.length + token.length > 4096) { bounded = false; break; }
			line = { text: line.text + token,
				starts: [...line.starts, ...next.starts.slice(offset, offset + token.length)],
				ends: [...line.ends, ...next.ends.slice(offset, offset + token.length)] };
			sources.push({ y: row, text: next.text });
			row = next.ends[next.ends.length - 1].y + 1;
			if (remainder) break;
		}
		if (bounded && (sources.length < 2 || line.ends[line.ends.length - 1].y < y || !safeWebUrl(line.text))) continue;
		const following = read(row)?.text;
		result.push({ line, continuation: "web", blocked: !bounded, suffix: { start: line.starts[0], end: line.ends[line.ends.length - 1] },
			current: () => sources.every(source => read(source.y)?.text === source.text) && read(row)?.text === following });
	}
	return result;
}

/** Isolate the output pane only when aligned border rows establish its gutter. */
function notePaneLine(y: number, read: LineReader, physicalRead: LineReader): LogicalLine | null {
	const physical = physicalRead(y);
	if (!physical || tableRow(physical)) return read(y);
	let column = inputBorder(physical)?.column;
	if (column === undefined) {
		const evidence = new Map<number, { count: number; sidebar: boolean }>();
		for (let row = y - 1; row >= Math.max(1, y - 32); row--) {
			const previous = physicalRead(row), border = previous && inputBorder(previous);
			if (!previous || !border || border.column < 20 || tableRow(previous)) continue;
			const item = evidence.get(border.column) ?? { count: 0, sidebar: false };
			item.count++;
			item.sidebar ||= /\S/.test(previous.text.slice(0, previous.starts.findIndex(cell => cell.x === border.column)));
			evidence.set(border.column, item);
			if (item.count >= 2 && item.sidebar) { column = border.column; break; }
		}
	}
	if (column === undefined) {
		const line = read(y);
		if (!line) return null;
		// OpenCode's right scrollbar also borders ordinary output paragraphs.
		// It is not part of a path split across two physical TUI rows.
		const end = line.text.replace(/ +[█▄▀▐▌] *$/, "").length;
		return { text: line.text.slice(0, end), starts: line.starts.slice(0, end), ends: line.ends.slice(0, end) };
	}
	const outputColumn = column + 1;
	const start = physical.starts.findIndex(cell => cell.x === outputColumn);
	if (start < 0) return null;
	let end = physical.text.replace(/ +[█▄▀▐▌] *$/, "").trimEnd().length;
	end = Math.max(start, end);
	return { text: physical.text.slice(start, end), starts: physical.starts.slice(start, end), ends: physical.ends.slice(start, end) };
}

/** OpenCode lays out indented paragraphs itself, without xterm's wrap flag. */
function linkLines(terminal: Terminal, y: number, rawRead: LineReader, ordinaryRead: LineReader, physicalRead: LineReader): LinkLine[] {
	const normal = ordinaryRead(y);
	if (!normal) return [];
	const ordinary: LinkLine = { line: normal, current: () => ordinaryRead(y)?.text === normal.text };
	const result: LinkLine[] = [];
	if (terminal.modes.mouseTrackingMode === "none") return [ordinary];
	const read: LineReader = row => notePaneLine(row, rawRead, physicalRead);
	// Only consider a short, consistently indented TUI paragraph. Real newlines
	// in ordinary terminal output remain separate; lookup still requires an
	// exact existing Markdown path and never salvages an outside-vault suffix.
	for (let first = Math.max(1, y - 7); first <= y; first++) {
		const initial = read(first);
		if (!initial || initial.starts[0]?.y !== first) continue;
		const indent = /^ {2,}(?:[-*•] )?/.exec(initial.text)?.[0].length;
		if (!indent) continue;
		if (/^[│┃]/.test(initial.text.slice(indent))) continue;
		const sources = [{ y: first, text: initial.text }];
		const initialEnd = initial.text.trimEnd().length;
		if (initialEnd <= indent) continue;
		let candidates: LogicalLine[] = [{ text: initial.text.slice(indent, initialEnd), starts: initial.starts.slice(indent, initialEnd), ends: initial.ends.slice(indent, initialEnd) }];
		const noteStartLimit = candidates[0].text.length - 1;
		const pathPrefix = /[\\/]/.test(candidates[0].text) && !/\.md(?:[:\s`"')]|$)/i.test(candidates[0].text);
		let continuationStart: IBufferCellPosition | undefined;
		for (let row = initial.ends[initial.ends.length - 1].y + 1; row < first + 8;) {
			const next = read(row);
			if (!next || next.starts[0]?.y !== row ||
				!next.text.startsWith(" ".repeat(indent)) || /\s/.test(next.text[indent] ?? " ")) break;
			const end = next.text.trimEnd().length;
			const fragment: LogicalLine = { text: next.text.slice(indent, end), starts: next.starts.slice(indent, end), ends: next.ends.slice(indent, end) };
			continuationStart ??= fragment.starts[0];
			// Each boundary can independently be a word break or a mid-word
			// break (including inside .md). Eight rows bound this to 128
			// candidates; only an exact indexed note becomes a link.
			candidates = appendNoteFragments(candidates, fragment);
			if (!candidates.length) break;
			sources.push({ y: row, text: next.text });
			const last = next.ends[next.ends.length - 1].y;
			row = last + 1;
			if (last < y) continue;
			const snapshot = sources.slice();
			const current = () => snapshot.every(source => read(source.y)?.text === source.text);
			for (const candidate of candidates) {
				const noteEnd = pathPrefix ? /\.md(?::[1-9]\d*(?::[1-9]\d*)?)?(?=$|[\s`"'<>\])},;.!?])/i.exec(candidate.text) : null;
				// Do not offer the root basename from a continuation of a longer
				// path, even when that full path is missing or outside the vault.
				const suffix = noteEnd && continuationStart ? { start: continuationStart, end: candidate.ends[noteEnd.index + noteEnd[0].length - 1] } : undefined;
				result.push({ line: candidate, current, continuation: "note", suffix, noteStartLimit });
			}
		}
	}
	return [...result, ordinary];
}

export class TerminalLinks implements ILinkProvider {
	private disposed = false;
	private revision = 0;
	private hovered: ILink | null = null;
	private capturedPrimaryPress = false;
	private suppressClickActivation = false;
	private validations = new WeakMap<ILink, () => boolean>();
	private pressed: { link: ILink; x: number; y: number; modified: boolean; dragged: boolean; handled: boolean } | null = null;
	private cleanups: Array<() => void> = [];
	private underlines: HTMLElement[] = [];

	private logicalLines: LogicalLineCache;

	constructor(private terminal: Terminal, private options: TerminalLinkOptions) {
		this.logicalLines = new LogicalLineCache(terminal);
		const invalidate = () => this.logicalLines.invalidate();
		const subscriptions = [terminal.onWriteParsed(invalidate), terminal.onResize(invalidate), terminal.onScroll(invalidate),
			terminal.buffer.onBufferChange(invalidate)];
		this.cleanups.push(() => subscriptions.forEach(subscription => subscription.dispose()));
	}

	private clearUnderlines(): void {
		for (const element of this.underlines) element.remove();
		this.underlines = [];
	}

	private showUnderlines(ranges: ILink["range"][]): void {
		this.clearUnderlines();
		const screen = this.terminal.element?.querySelector<HTMLElement>(".xterm-screen");
		if (!screen) return;
		const viewport = this.terminal.buffer.active.viewportY;
		for (const range of ranges) {
			const row = range.start.y - viewport;
			if (row < 1 || row > this.terminal.rows) continue;
			const underline = screen.createSpan();
			underline.className = "opencode-terminal-link-underline";
			underline.style.left = `${(range.start.x - 1) / this.terminal.cols * 100}%`;
			underline.style.width = `${(range.end.x - range.start.x + 1) / this.terminal.cols * 100}%`;
			underline.style.top = `calc(${row / this.terminal.rows * 100}% - 2px)`;
			underline.style.color = this.terminal.options.theme?.foreground ?? "";
			this.underlines.push(underline);
		}
	}

	provideLinks(y: number, callback: (links: ILink[] | undefined) => void): void {
		if (this.disposed) { callback(undefined); return; }
		const seen = new Set<string>();
		// Repeated suffixes across boundary combinations share one indexed
		// lookup. The cache lives only for this buffer snapshot.
		const noteCache = new Map<string, NoteTarget | null>();
		const read: LineReader = row => this.logicalLines.read(row, 8);
		const lines = [...wrappedTableWebLinks(this.terminal, y, read), ...wrappedWebLines(this.terminal, y, read),
			...wrappedTableNotes(this.terminal, y, read), ...linkLines(this.terminal, y, read, row => this.logicalLines.read(row), row => this.logicalLines.read(row, 1))];
		const suffixes = lines.flatMap(line => {
			// A prose or quoted cell can still use the ordinary parser. Only an
			// exact complete path or a reconstructed continuation owns its cells.
			if (line.exactNote && !line.continuation && !matchingNote(line.line.text, this.options, noteCache)) return [];
			return (line.suffixes ?? (line.suffix ? [line.suffix] : [])).map(range => ({
				range, noteOnly: line.exactNote || line.continuation === "note", wrapped: Boolean(line.continuation),
			}));
		});
		const before = (a: IBufferCellPosition, b: IBufferCellPosition) => a.y < b.y || (a.y === b.y && a.x <= b.x);
		const links = lines.flatMap(({ line, current, continuation, blocked, noteStartLimit, exactNote, exactWeb }) => {
			const note = exactNote ? matchingNote(line.text, this.options, noteCache) : null;
			const matches: TextMatch[] = exactNote ? (note ? [{ start: 0, end: line.text.length, text: line.text, note }] : [])
				: exactWeb ? [{ start: 0, end: line.text.length, text: line.text }]
					: findTerminalLinks(line.text, this.options, noteStartLimit, noteCache);
			return blocked ? [] : matches.flatMap(match => {
				const wholeRange = { start: line.starts[match.start], end: line.ends[match.end - 1] };
				if (continuation && (wholeRange.start.y === wholeRange.end.y || (continuation === "note" ? !match.note : match.note))) return [];
				if (!continuation && suffixes.some(suffix => ((!exactNote && !exactWeb) || suffix.wrapped) && (!suffix.noteOnly || match.note) && before(wholeRange.start, suffix.range.end) && before(suffix.range.start, wholeRange.end))) return [];
				if (wholeRange.start.y > y || wholeRange.end.y < y) return [];
				let range = wholeRange;
				const fragments: ILink["range"][] = [];
				if (continuation) {
					// xterm underlines full-width intermediate rows for multi-row
					// ranges. TUI layout has indentation/padding between fragments:
					// expose this row's actual cells, retaining the complete target.
					for (let index = match.start; index < match.end; index++) {
						const start = line.starts[index], end = line.ends[index];
						const previous = fragments[fragments.length - 1];
						if (previous?.start.y === start.y) previous.end = end;
						else fragments.push({ start, end });
					}
					const row = fragments.find(fragment => fragment.start.y === y);
					if (!row) return [];
					range = row;
				}
				const key = `${match.text}:${range.start.x}:${range.start.y}:${range.end.x}:${range.end.y}`;
				if (seen.has(key)) return [];
				seen.add(key);
				let released = false;
				const cols = this.terminal.cols;
				const viewportY = this.terminal.buffer.active.viewportY;
				const buffer = this.terminal.buffer.active;
				const valid = () => {
					// Writes can precede onWriteParsed (including xterm write callbacks).
					// Never compare a candidate against its own cached snapshot.
					this.logicalLines.invalidate();
					return !released && !this.disposed && this.terminal.cols === cols &&
						this.terminal.buffer.active === buffer && buffer.viewportY === viewportY &&
						current();
				};
				const link: ILink = {
					text: match.text,
					range,
					decorations: continuation ? { pointerCursor: true, underline: false } : undefined,
					activate: event => {
						if (valid() && !this.pressed?.handled) void this.activate(match.text, event);
					},
					hover: () => { if (valid()) { this.hovered = link; this.showUnderlines(fragments); } },
					leave: () => { if (this.hovered === link) { this.hovered = null; this.clearUnderlines(); } },
					dispose: () => { released = true; if (this.hovered === link) { this.hovered = null; this.clearUnderlines(); } },
				};
				this.validations.set(link, valid);
				return [link];
			});
		});
		callback(links.length ? links : undefined);
	}

	async activate(text: string, event: MouseEvent): Promise<void> {
		if (this.disposed || event.button !== 0 || this.suppressClickActivation || this.terminal.hasSelection()) return;
		const cell = this.cellAt(event);
		if (cell) {
			const osc = currentOsc8Link(this.terminal, cell);
			// xterm ignores unsafe OSC 8 providers and can then offer a textual
			// URL from the label. Never let that lower-priority callback bypass
			// the actual current OSC 8 target (including an unavailable registry).
			if (osc.present && osc.uri !== text) return;
		}
		if (this.pressed?.dragged) return;
		if (this.terminal.modes.mouseTrackingMode !== "none" && !this.options.isModEvent(event) &&
			!indexedNote(text, this.options)) return;
		const revision = this.revision;
		const hoveredRow = this.hovered?.text === text ? this.hovered.range.start.y : undefined;
		const snapshot = hoveredRow ? this.logicalLines.read(hoveredRow)?.text : undefined;
		try {
			const url = safeWebUrl(text);
			if (url) { await this.options.openExternal(url); return; }
			const external = this.options.allowExternalNotes
				? resolveExternalNoteTarget(text, this.options.vaultRoot, this.options.wslDistro) : null;
			if (external) {
				const file = await (this.options.realpath ?? fs.realpath)(external.path);
				if (!/\.md$/i.test(file) || !(await fs.stat(file)).isFile()) return;
				this.logicalLines.invalidate();
				if (this.disposed || revision !== this.revision || (hoveredRow && snapshot !== this.logicalLines.read(hoveredRow)?.text)) return;
				await this.options.openNote({ ...external, path: file }, event);
				return;
			}
			const note = indexedNote(text, this.options);
			if (!note) return;
			const realpath = this.options.realpath ?? fs.realpath;
			const api = pathApi(this.options.vaultRoot);
			const [root, file] = await Promise.all([
				realpath(this.options.vaultRoot),
				realpath(api.join(this.options.vaultRoot, note.path)),
			]);
			this.logicalLines.invalidate();
			if (this.disposed || revision !== this.revision || (hoveredRow && snapshot !== this.logicalLines.read(hoveredRow)?.text) || !containedRelative(root, file) || !this.options.hasNote(note.path)) return;
			await this.options.openNote(note, event);
		} catch (error) {
			if (!this.disposed) this.options.onError(error);
		}
	}

	private cellAt(event: MouseEvent): IBufferCellPosition | null {
		const screen = this.terminal.element?.querySelector(".xterm-screen");
		if (!screen || !screen.contains(event.target as Node)) return null;
		const rect = screen.getBoundingClientRect();
		if (!rect.width || !rect.height) return null;
		const x = Math.floor((event.clientX - rect.left) / (rect.width / this.terminal.cols)) + 1;
		const row = Math.floor((event.clientY - rect.top) / (rect.height / this.terminal.rows));
		if (x < 1 || x > this.terminal.cols || row < 0 || row >= this.terminal.rows) return null;
		return { x, y: row + this.terminal.buffer.active.viewportY + 1 };
	}

	attach(container: HTMLElement): void {
		const registration = this.terminal.registerLinkProvider(this);
		this.cleanups.push(() => registration.dispose());
		// xterm's OSC 8 provider has priority. Give it the same guarded opener.
		const previous = this.terminal.options.linkHandler;
		this.terminal.options.linkHandler = {
			activate: (event, text) => {
				const cell = cellAt(event);
				if (cell && currentOsc8Link(this.terminal, cell).uri === text && !this.pressed?.handled) void this.activate(text, event);
			},
				hover: (event, text, range) => {
				const cell = cellAt(event);
				if (cell && currentOsc8Link(this.terminal, cell).uri === text) {
					this.clearUnderlines();
					this.hovered = { text, range, activate: event => { void this.activate(text, event); } };
				}
			},
			leave: () => { this.hovered = null; this.clearUnderlines(); },
		};
		this.cleanups.push(() => { this.terminal.options.linkHandler = previous; });
		const cellAt = (event: MouseEvent) => this.cellAt(event);
		const contains = (link: ILink, cell: IBufferCellPosition): boolean => cell.y >= link.range.start.y && cell.y <= link.range.end.y &&
			(cell.y !== link.range.start.y || cell.x >= link.range.start.x) &&
			(cell.y !== link.range.end.y || cell.x <= link.range.end.x);
		const linkAt = (event: MouseEvent): ILink | null => {
			const cell = cellAt(event);
			if (!cell) return null;
			// Refresh OSC 8 metadata too: xterm's cached hover can describe the
			// previous target after a redraw. Preserve its priority over visible text.
			const osc = currentOsc8Link(this.terminal, cell);
			if (osc.present) return osc.uri && safeWebUrl(osc.uri)
				? { text: osc.uri, range: { start: cell, end: cell }, activate: event => { void this.activate(osc.uri!, event); } }
				: null;
			// Textual links are looked up fresh: xterm can retain old active-line
			// replies after mouseleave followed by a redraw outside the pointer.
			let result: ILink | null = null;
			this.provideLinks(cell.y, links => { result = links?.find(link => contains(link, cell)) ?? null; });
			return result;
		};
		const down = (event: MouseEvent) => {
			if (event.button !== 0) return;
			this.pressed = null;
			this.capturedPrimaryPress = false;
			// xterm may clear a selection during mousedown. Retain this decision
			// through mouseup and its later textual/OSC 8 activation callbacks.
			// Only the next primary press starts a new activation decision.
			this.suppressClickActivation = this.terminal.hasSelection();
			if (this.suppressClickActivation) return;
			const link = linkAt(event);
			if (!link) return;
			const modified = this.options.isModEvent(event);
			this.pressed = { link, x: event.clientX, y: event.clientY, modified, dragged: false, handled: false };
			// Existing vault notes belong to Obsidian even on an ordinary click.
			// Keep web links, external files and other TUI mouse input unchanged.
			if (modified || indexedNote(link.text, this.options)) {
				this.capturedPrimaryPress = true;
				event.preventDefault(); event.stopImmediatePropagation();
			}
		};
		const move = (event: MouseEvent) => {
			if (this.pressed && (Math.abs(event.clientX - this.pressed.x) > 3 || Math.abs(event.clientY - this.pressed.y) > 3)) this.pressed.dragged = true;
		};
		const up = (event: MouseEvent) => {
			if (event.button !== 0) return;
			const owned = this.capturedPrimaryPress;
			if (owned) {
				this.capturedPrimaryPress = false;
				event.preventDefault();
				event.stopImmediatePropagation();
			}
			const pressed = this.pressed;
			if (!pressed) return;
			if (!owned && this.terminal.modes.mouseTrackingMode !== "none") return;
			const current = linkAt(event);
			if (!pressed.dragged && current && current.text === pressed.link.text &&
				current.range.start.x === pressed.link.range.start.x && current.range.start.y === pressed.link.range.start.y &&
				current.range.end.x === pressed.link.range.end.x && current.range.end.y === pressed.link.range.end.y) {
				// Ordinary releases still reach xterm's selection service. Suppress
				// only its duplicate activation callback, not the mouse event.
				pressed.handled = true;
				void this.activate(current.text, event);
			}
			if (pressed.modified) this.pressed = null;
		};
		const clear = () => { this.logicalLines.invalidate(); this.revision++; this.hovered = null; this.pressed = null; this.clearUnderlines(); };
		container.addEventListener("mousedown", down, true);
		container.addEventListener("mousemove", move, true);
		const ownerDocument = container.ownerDocument;
		ownerDocument.addEventListener("mouseup", up, true);
		container.addEventListener("mouseleave", clear);
		const resize = this.terminal.onResize(clear);
		const scroll = this.terminal.onScroll(clear);
		const write = this.terminal.onWriteParsed(() => {
			// A write callback can run before onWriteParsed. xterm may already have
			// cached the links from that frame: retain unchanged hovered content.
			// Pending async filesystem work is still cancelled when another frame arrives.
			this.logicalLines.invalidate();
			this.revision++;
			if (this.hovered && this.validations.get(this.hovered)?.() === false) {
				this.hovered = null;
				this.pressed = null;
				this.clearUnderlines();
			}
		});
		this.cleanups.push(() => {
			container.removeEventListener("mousedown", down, true);
			container.removeEventListener("mousemove", move, true);
			ownerDocument.removeEventListener("mouseup", up, true);
			container.removeEventListener("mouseleave", clear);
			resize.dispose(); scroll.dispose(); write.dispose();
		});
	}

	dispose(): void {
		if (this.disposed) return;
		this.logicalLines.invalidate();
		this.disposed = true;
		this.capturedPrimaryPress = false;
		this.suppressClickActivation = false;
		this.hovered = null;
		this.pressed = null;
		this.clearUnderlines();
		for (const cleanup of this.cleanups.splice(0)) cleanup();
	}
}
