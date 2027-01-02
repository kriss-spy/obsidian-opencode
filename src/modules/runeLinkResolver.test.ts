import { describe, expect, it } from "vitest";
import { resolveRuneMarkdownLink } from "./runeLinkResolver";

describe("resolveRuneMarkdownLink", () => {
	const vaultRoot = "/vault";
	const vaultNotes = new Set([
		"Notes/hello.md",
		"Notes/my note.md",
		"docs/guide.md",
	]);

	it("resolves vault-relative Markdown paths with line, column, heading, and percent-encoding", () => {
		expect(resolveRuneMarkdownLink({
			href: "Notes/hello.md:12:4",
			vaultRoot,
			allowExternalNotes: true,
			hasVaultNote: (p) => vaultNotes.has(p),
			realpath: (p) => p,
		})).toEqual({
			external: false,
			path: "Notes/hello.md",
			line: 12,
			column: 4,
			heading: undefined,
		});

		expect(resolveRuneMarkdownLink({
			href: "./Notes/my%20note.md#Overview",
			vaultRoot,
			allowExternalNotes: true,
			hasVaultNote: (p) => vaultNotes.has(p),
			realpath: (p) => p,
		})).toEqual({
			external: false,
			path: "Notes/my note.md",
			line: undefined,
			column: undefined,
			heading: "Overview",
		});

		expect(resolveRuneMarkdownLink({
			href: "guide.md:7",
			base: "docs",
			vaultRoot,
			allowExternalNotes: true,
			hasVaultNote: (p) => vaultNotes.has(p),
			realpath: (p) => p,
		})).toEqual({
			external: false,
			path: "docs/guide.md",
			line: 7,
			column: undefined,
			heading: undefined,
		});
	});

	it("resolves file:// URIs and external Markdown paths only when allowed", () => {
		expect(resolveRuneMarkdownLink({
			href: "file:///vault/Notes/hello.md:3",
			vaultRoot,
			allowExternalNotes: false,
			hasVaultNote: (p) => vaultNotes.has(p),
			statFile: () => true,
			realpath: (p) => p,
		})).toEqual({
			external: false,
			path: "Notes/hello.md",
			line: 3,
			column: undefined,
			heading: undefined,
		});

		expect(resolveRuneMarkdownLink({
			href: "/outside/README.md:9:2",
			vaultRoot,
			allowExternalNotes: true,
			hasVaultNote: (p) => vaultNotes.has(p),
			statFile: (p) => p === "/outside/README.md",
			realpath: (p) => p,
		})).toEqual({
			external: true,
			path: "/outside/README.md",
			line: 9,
			column: 2,
			heading: undefined,
		});

		expect(resolveRuneMarkdownLink({
			href: "/outside/README.md:9:2",
			vaultRoot,
			allowExternalNotes: false,
			hasVaultNote: (p) => vaultNotes.has(p),
			statFile: (p) => p === "/outside/README.md",
			realpath: (p) => p,
		})).toBeNull();
	});

	it("rejects web URLs, non-Markdown files, traversal paths, and escaping symlinks", () => {
		expect(resolveRuneMarkdownLink({
			href: "https://example.com/readme.md",
			vaultRoot,
			allowExternalNotes: true,
			hasVaultNote: (p) => vaultNotes.has(p),
			realpath: (p) => p,
		})).toBeNull();

		expect(resolveRuneMarkdownLink({
			href: "Notes/script.ts:10",
			vaultRoot,
			allowExternalNotes: true,
			hasVaultNote: () => true,
			realpath: (p) => p,
		})).toBeNull();

		expect(resolveRuneMarkdownLink({
			href: "../../etc/secret.md",
			vaultRoot,
			allowExternalNotes: true,
			hasVaultNote: () => false,
			statFile: () => true,
			realpath: (p) => p,
		})).toBeNull();

		// Symlink inside vault pointing outside must be rejected.
		expect(resolveRuneMarkdownLink({
			href: "/vault/Notes/escape.md",
			vaultRoot,
			allowExternalNotes: true,
			hasVaultNote: () => false,
			statFile: () => true,
			realpath: (p) => (p === "/vault/Notes/escape.md" ? "/outside/secret.md" : p),
		})).toBeNull();
	});
});
