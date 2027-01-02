import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assets, stageArtifact } from "../release-artifact.mjs";
import { formatGithubEnv, OPENCODE_CI_TARGETS, resolveInstallTarget } from "../install-ci-opencode.mjs";
import { isRuneCapableVersion, REQUIRED_REAL_WEB_CHECKS } from "../run-real-web-ui-tests.mjs";

const runner = fileURLToPath(new URL("../run-real-web-ui-tests.mjs", import.meta.url));
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const commit = "a".repeat(40);
const passed = {
	status: "passed",
	platform: process.platform,
	arch: process.arch,
	commit,
	appVersion: "1.14.5",
	cliVersion: "opencode v2.6.7",
	serviceVersion: "2.6.7",
	serviceStopped: true,
	checks: [...REQUIRED_REAL_WEB_CHECKS],
};

function invoke({ proof, stale = false, exit = 0, artifact = false, installed = false } = {}) {
	const directory = mkdtempSync(path.join(tmpdir(), "real web runner contract "));
	try {
		const environment = { ...process.env, CI_EXPECTED_SHA: commit };
		delete environment.OPENCODE_TEST_PLUGIN_DIR;
		if (artifact) {
			const source = path.join(directory, "source");
			mkdirSync(source);
			for (const name of assets) writeFileSync(path.join(source, name), `fixture ${name}`);
			environment.OPENCODE_TEST_PLUGIN_DIR = path.join(directory, "candidate");
			const evidence = stageArtifact(source, environment.OPENCODE_TEST_PLUGIN_DIR, commit);
			if (installed) proof = { ...proof, artifactSha256: evidence.sha256 };
		}
		const child = path.join(directory, "node_modules/@wdio/cli/bin/wdio.js");
		mkdirSync(path.dirname(child), { recursive: true });
		if (stale) {
			mkdirSync(path.join(directory, "test-results/obsidian/real-web-ui"), { recursive: true });
			writeFileSync(path.join(directory, "test-results/obsidian/real-web-ui/passed.json"), JSON.stringify(passed));
			writeFileSync(path.join(directory, "test-results/obsidian/real-web-ui/results.json"), JSON.stringify(passed));
		}
		writeFileSync(child, `
			const fs = require("node:fs");
			const proof = ${JSON.stringify(proof ?? null)};
			if (proof) {
				fs.mkdirSync("test-results/obsidian/real-web-ui", { recursive: true });
				fs.writeFileSync("test-results/obsidian/real-web-ui/passed.json", JSON.stringify(proof));
			}
			process.exit(${exit});
		`);
		return spawnSync(process.execPath, [runner], {
			cwd: directory, env: environment, encoding: "utf8", timeout: 10_000,
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

test("an empty or skipped real-web invocation cannot reuse an old passing result", () => {
	const result = invoke({ stale: true });
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /ENOENT/);
});

test("a failing real-web app run cannot be rescued by a completion file", () => {
	assert.equal(invoke({ proof: passed, exit: 7 }).status, 7);
});

test("a complete passing real-web run is accepted", () => {
	const result = invoke({ proof: passed });
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /Mandatory real Rune web UI checks completed/);
});

test("real-web evidence from another platform is rejected", () => {
	assert.notEqual(invoke({ proof: { ...passed, platform: "wrong-platform" } }).status, 0);
});

test("real-web evidence from another commit is rejected", () => {
	assert.notEqual(invoke({ proof: { ...passed, commit: "b".repeat(40) } }).status, 0);
});

test("real-web evidence without isolated service cleanup confirmation is rejected", () => {
	const result = invoke({ proof: { ...passed, serviceStopped: false } });
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /isolated service cleanup/);
});

test("real-web evidence from a pre-2.6 OpenCode service is rejected", () => {
	const result = invoke({ proof: { ...passed, serviceVersion: "2.1.4" } });
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /OpenCode v2\.6\+/);
});

test("missing mandatory real-web coverage check is rejected", () => {
	for (const missing of REQUIRED_REAL_WEB_CHECKS) {
		const result = invoke({ proof: { ...passed, checks: passed.checks.filter(check => check !== missing) } });
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, new RegExp(`Missing mandatory real Rune web UI check: ${missing}`));
	}
});

test("packaged real-web candidates require matching installed asset evidence", () => {
	assert.equal(invoke({ proof: passed, artifact: true, installed: true }).status, 0);
	assert.match(invoke({ proof: passed, artifact: true }).stderr, /Installed release artifact was not verified/);
	assert.match(invoke({ proof: { ...passed, artifactSha256: { "main.js": "wrong" } }, artifact: true }).stderr,
		/Installed release artifact was not verified/);
});

test("CI OpenCode installer separates pinned CLI and Rune web targets", () => {
	const cli = resolveInstallTarget([]);
	assert.equal(cli, OPENCODE_CI_TARGETS.cli);
	assert.equal(cli.version, "2.1.4");
	assert.equal(formatGithubEnv(cli, "/tmp/cli"), "OPENCODE_REAL_EXECUTABLE=/tmp/cli\nOPENCODE_WINDOWS_EXECUTABLE=/tmp/cli\n");

	const web = resolveInstallTarget(["--web"]);
	assert.equal(web, OPENCODE_CI_TARGETS.web);
	assert.equal(isRuneCapableVersion(web.version), true);
	assert.equal(formatGithubEnv(web, "/tmp/web"), "OPENCODE_REAL_WEB_EXECUTABLE=/tmp/web\n");
	assert.doesNotMatch(formatGithubEnv(web, "/tmp/web"), /OPENCODE_REAL_EXECUTABLE=/);

	assert.throws(() => resolveInstallTarget(["--unknown"]), /Usage:/);
});

test("compatibility workflow and package scripts wire mandatory real-web verification", () => {
	const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
	assert.equal(pkg.scripts["ci:install-opencode:web"], "node scripts/install-ci-opencode.mjs --web");
	assert.equal(pkg.scripts["test:obsidian:real-web"], "npm run build && node scripts/run-real-web-ui-tests.mjs");

	const wdioConfig = readFileSync(path.join(repoRoot, "wdio.real-web.conf.mts"), "utf8");
	assert.match(wdioConfig, /specs:\s*\["\.\/test\/specs\/real-web-ui\.e2e\.ts"\]/);
	assert.match(wdioConfig, /grep:\s*undefined/);
	assert.match(wdioConfig, /forbidPending:\s*true/);
	assert.match(wdioConfig, /failZero:\s*true/);

	const workflow = readFileSync(path.join(repoRoot, ".github/workflows/compatibility.yml"), "utf8");
	const platformsBlock = workflow.slice(workflow.indexOf("  platforms:"), workflow.indexOf("  windows-terminal-links:"));
	assert.match(platformsBlock, /runner:\s*\[ubuntu-latest,\s*windows-latest,\s*macos-latest\]/);
	assert.match(platformsBlock, /obsidian:\s*\["1\.12\.7",\s*"latest"\]/);
	assert.match(platformsBlock, /OPENCODE_TEST_PLUGIN_DIR:\s*release-artifact/);
	assert.match(platformsBlock, /run:\s*npm run ci:install-opencode:web/);
	const realWebStep = platformsBlock.match(/- name: Mandatory real OpenCode Rune web UI[\s\S]*?(?=\n      - |\n\n|$)/)?.[0] ?? "";
	assert.match(realWebStep, /run:\s*npm run test:obsidian:real-web/);
	assert.doesNotMatch(realWebStep, /\bif:/);
	assert.doesNotMatch(realWebStep, /continue-on-error/);
});
