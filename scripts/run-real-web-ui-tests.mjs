import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assets, verifyArtifact } from "./release-artifact.mjs";

export const REQUIRED_REAL_WEB_CHECKS = [
	"open-reload-reuse",
	"round-trip-switch",
	"sidebar-placement",
	"cleanup",
];

export function isRuneCapableVersion(version) {
	if (typeof version !== "string") return false;
	const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?/i.exec(version.trim());
	if (!match) return false;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	return major > 2 || (major === 2 && minor >= 6);
}

export function runRealWebUiTests() {
	const proof = path.resolve("test-results/obsidian/real-web-ui/passed.json");
	const results = path.resolve("test-results/obsidian/real-web-ui/results.json");
	// A previous local run must never make an empty/skipped invocation pass.
	rmSync(proof, { force: true });
	rmSync(results, { force: true });
	const artifact = process.env.OPENCODE_TEST_PLUGIN_DIR
		? verifyArtifact(process.env.OPENCODE_TEST_PLUGIN_DIR, process.env.CI_EXPECTED_SHA)
		: undefined;
	const result = spawnSync(process.execPath, ["./node_modules/@wdio/cli/bin/wdio.js", "run", "./wdio.real-web.conf.mts"], {
		stdio: "inherit",
		env: process.env,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) process.exit(result.status ?? 1);
	const evidence = JSON.parse(readFileSync(proof, "utf8"));
	if (evidence.platform !== process.platform || evidence.status !== "passed" ||
		(process.env.CI_EXPECTED_SHA && evidence.commit !== process.env.CI_EXPECTED_SHA)) {
		throw new Error("Real Rune web UI did not complete on the expected platform and commit");
	}
	if (evidence.serviceStopped !== true) {
		throw new Error("Real Rune web UI did not confirm isolated service cleanup");
	}
	if (!isRuneCapableVersion(evidence.serviceVersion)) {
		throw new Error(`Real Rune web UI requires OpenCode v2.6+ service evidence: ${evidence.serviceVersion ?? "missing"}`);
	}
	if (!Array.isArray(evidence.checks)) {
		throw new Error("Missing mandatory real Rune web UI checks list");
	}
	for (const check of REQUIRED_REAL_WEB_CHECKS) {
		if (!evidence.checks.includes(check)) {
			throw new Error(`Missing mandatory real Rune web UI check: ${check}`);
		}
	}
	if (artifact) {
		for (const name of assets) {
			if (evidence.artifactSha256?.[name] !== artifact.sha256[name]) {
				throw new Error(`Installed release artifact was not verified: ${name}`);
			}
		}
	}
	console.log(`Mandatory real Rune web UI checks completed: ${evidence.platform}, Obsidian ${evidence.appVersion}, ${evidence.cliVersion} (service ${evidence.serviceVersion})`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	runRealWebUiTests();
}
