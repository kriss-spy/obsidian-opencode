import assert from "node:assert/strict";
import test from "node:test";
import { parseReleases } from "../changelog.mjs";

test("only dated stable versions with popup content are bundled", () => {
	const input = [
		"## [Unreleased]", "Draft",
		"## [2.1.0] - Unpublished candidate", "Candidate",
		"## [2.0.1] - 2026-12-25", "<!-- skip-popup -->", "Silent patch",
		"## [2.0.0] - 2026-12-24", "", "### Added", "", "- **New** view",
		"## [2.0.0-beta.1] - 2026-12-23", "Beta",
		"## [1.1.0] - 2026-12-22", "",
		"## [1.0.0] - 2026-12-21", "~~~md", "## Example", "~~~", "",
		"[Unreleased]: https://example.org",
	].join("\r\n");
	assert.deepEqual(parseReleases(input), [
		{ version: "2.0.0", markdown: "### Added\n\n- **New** view" },
		{ version: "1.0.0", markdown: "~~~md\n## Example\n~~~" },
	]);
});
