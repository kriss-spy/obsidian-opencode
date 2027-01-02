import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export interface ResolvedRuneNoteLink {
	external: boolean;
	path: string;
	line?: number;
	column?: number;
	heading?: string;
}

export interface ResolveRuneLinkOptions {
	href: string;
	vaultRoot: string;
	base?: string;
	directory?: string | null;
	allowExternalNotes: boolean;
	hasVaultNote: (vaultRelativePath: string) => boolean;
	statFile?: (filePath: string) => boolean;
	realpath?: (filePath: string) => string;
}

const DISALLOWED_SCHEME_RE = /^(?:https?|mailto|javascript|data|obsidian|vscode|cursor):/i;
const LINE_COL_SUFFIX_RE = /:(\d+)(?::(\d+))?$/;

function defaultStatFile(filePath: string): boolean {
	try {
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function defaultRealpath(filePath: string): string {
	return fs.realpathSync.native(filePath);
}

function safeDecode(raw: string): string {
	try {
		return decodeURIComponent(raw);
	} catch {
		return raw;
	}
}

function isInsideRoot(root: string, candidate: string): boolean {
	const rel = path.relative(root, candidate);
	return rel !== "" && !rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel);
}

export function resolveRuneMarkdownLink(options: ResolveRuneLinkOptions): ResolvedRuneNoteLink | null {
	const raw = options.href.trim();
	if (!raw || DISALLOWED_SCHEME_RE.test(raw)) return null;

	const statFile = options.statFile ?? defaultStatFile;
	const realpath = options.realpath ?? defaultRealpath;

	// Strip optional #heading fragment first (preserving :line:col before #).
	let withoutFragment = raw;
	let heading: string | undefined;
	const hashIdx = raw.indexOf("#");
	if (hashIdx >= 0) {
		withoutFragment = raw.slice(0, hashIdx);
		const rawHeading = safeDecode(raw.slice(hashIdx + 1)).trim();
		if (rawHeading) heading = rawHeading;
	}

	// Strip optional query string.
	const queryIdx = withoutFragment.indexOf("?");
	if (queryIdx >= 0) {
		withoutFragment = withoutFragment.slice(0, queryIdx);
	}

	// Extract optional :line or :line:column suffix.
	let line: number | undefined;
	let column: number | undefined;
	const lineMatch = LINE_COL_SUFFIX_RE.exec(withoutFragment);
	if (lineMatch) {
		const parsedLine = Number.parseInt(lineMatch[1], 10);
		if (Number.isFinite(parsedLine) && parsedLine > 0) {
			line = parsedLine;
		}
		if (lineMatch[2]) {
			const parsedCol = Number.parseInt(lineMatch[2], 10);
			if (Number.isFinite(parsedCol) && parsedCol > 0) {
				column = parsedCol;
			}
		}
		withoutFragment = withoutFragment.slice(0, lineMatch.index);
	}

	let candidatePath = withoutFragment.trim();
	if (!candidatePath) return null;

	if (/^file:\/\//i.test(candidatePath)) {
		try {
			candidatePath = fileURLToPath(candidatePath);
		} catch {
			return null;
		}
	} else {
		candidatePath = safeDecode(candidatePath);
	}

	if (!/\.(?:md|markdown)$/i.test(candidatePath)) return null;

	let canonicalVaultRoot: string;
	try {
		canonicalVaultRoot = realpath(path.resolve(options.vaultRoot));
	} catch {
		canonicalVaultRoot = path.resolve(options.vaultRoot);
	}

	const tryVaultRelative = (relCandidate: string): ResolvedRuneNoteLink | null => {
		const normalized = relCandidate.replace(/\\/g, "/").replace(/^\/+/, "");
		if (!normalized || normalized.split("/").some((seg) => seg === "..")) return null;
		if (options.hasVaultNote(normalized)) {
			return { external: false, path: normalized, line, column, heading };
		}
		return null;
	};

	// 1. Direct vault-relative path lookup (fastest and handles exact Obsidian paths).
	if (!path.isAbsolute(candidatePath)) {
		const directRel = path.posix.normalize(candidatePath.replace(/\\/g, "/")).replace(/^\.\//, "");
		const directHit = tryVaultRelative(directRel);
		if (directHit) return directHit;

		// 2. Relative to link.base or session directory.
		const bases = [
			options.base ? path.resolve(canonicalVaultRoot, options.base) : null,
			options.directory ? path.resolve(options.directory) : null,
			canonicalVaultRoot,
		].filter((value): value is string => Boolean(value));

		for (const baseDir of bases) {
			const abs = path.resolve(baseDir, candidatePath);
			if (isInsideRoot(canonicalVaultRoot, abs)) {
				const rel = path.relative(canonicalVaultRoot, abs).split(path.sep).join("/");
				const hit = tryVaultRelative(rel);
				if (hit) return hit;
			}
		}
		return null;
	}

	// 3. Absolute path (in-vault or external Markdown on Obsidian 1.14.2+).
	const normalizedAbs = path.resolve(candidatePath);
	if (!statFile(normalizedAbs)) return null;
	let resolvedAbs: string;
	try {
		resolvedAbs = realpath(normalizedAbs);
	} catch {
		return null;
	}
	if (!/\.md$/i.test(resolvedAbs)) return null;

	if (isInsideRoot(canonicalVaultRoot, resolvedAbs)) {
		const rel = path.relative(canonicalVaultRoot, resolvedAbs).split(path.sep).join("/");
		const hit = tryVaultRelative(rel);
		if (hit) return hit;
	}

	// Never follow an in-vault symlink to an external file.
	if (isInsideRoot(canonicalVaultRoot, normalizedAbs)) return null;
	if (!options.allowExternalNotes) return null;

	return {
		external: true,
		path: resolvedAbs,
		line,
		column,
		heading,
	};
}
