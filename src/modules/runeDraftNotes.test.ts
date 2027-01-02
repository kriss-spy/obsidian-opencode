import { describe, expect, it } from "vitest";
import type { HeadingCache } from "obsidian";
import {
	findHeadingSectionRange,
	resolveDraftWikilinks,
	HeadingSectionTarget,
} from "./runeDraftNotes";

function heading(text: string, level: number, lineZeroBased: number): HeadingCache {
	return {
		heading: text,
		level,
		position: {
			start: { line: lineZeroBased, col: 0, offset: 0 },
			end: { line: lineZeroBased, col: text.length, offset: text.length },
		},
	};
}

describe("findHeadingSectionRange", () => {
	const headings: HeadingCache[] = [
		heading("Overview", 1, 0),
		heading("Architecture", 2, 4),
		heading("Bridge", 3, 9),
		heading("Testing", 2, 15),
	];

	it("includes nested subsections and ends before the next equal or higher heading", () => {
		expect(findHeadingSectionRange(headings, "Architecture", 25)).toEqual({
			lineStart: 5,
			lineEnd: 15,
		});
	});

	it("extends the final heading section to the end of the note", () => {
		expect(findHeadingSectionRange(headings, "Testing", 25)).toEqual({
			lineStart: 16,
			lineEnd: 25,
		});
	});

	it("returns null when heading is not found", () => {
		expect(findHeadingSectionRange(headings, "Nonexistent", 25)).toBeNull();
	});
});

describe("resolveDraftWikilinks", () => {
	const targets: Record<string, HeadingSectionTarget> = {
		"Notes/plan": {
			filePath: "Notes/plan.md",
			headings: [heading("Goals", 2, 2), heading("Next", 2, 8)],
			totalLines: 14,
		},
		"My Folder/Design Doc": {
			filePath: "My Folder/Design Doc.md",
			headings: [heading("API", 2, 4)],
			totalLines: 12,
		},
	};

	it("converts wikilinks and heading wikilinks to OpenCode-compatible references", () => {
		const result = resolveDraftWikilinks(
			"Review [[Notes/plan#Goals|the goals]] and [[My Folder/Design Doc]] please.",
			(linkPath) => targets[linkPath] ?? null
		);
		expect(result.errors).toEqual([]);
		expect(result.text).toBe(
			'Review @Notes/plan.md#3-8 and "My Folder/Design Doc.md" please.'
		);
	});

	it("formats heading sections in paths with spaces safely as explicit file line references", () => {
		const result = resolveDraftWikilinks(
			"Check [[My Folder/Design Doc#API]].",
			(linkPath) => targets[linkPath] ?? null
		);
		expect(result.errors).toEqual([]);
		expect(result.text).toBe('Check File "My Folder/Design Doc.md" (lines 5-12).');
	});

	it("reports unresolved, ambiguous, and missing-heading wikilinks without throwing", () => {
		const result = resolveDraftWikilinks(
			"See [[Missing]], [[Dup]], and [[Notes/plan#Unknown]].",
			(linkPath) => {
				if (linkPath === "Dup") return { ambiguous: ["a/Dup.md", "b/Dup.md"] };
				return targets[linkPath] ?? null;
			}
		);
		expect(result.errors).toHaveLength(3);
		expect(result.errors[0]).toContain("Unresolved note link: [[Missing]]");
		expect(result.errors[1]).toContain("Ambiguous note link [[Dup]]");
		expect(result.errors[2]).toContain("Heading not found");
	});
});
