import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Extract the native package directly; no global install, launcher shim, or
// developer configuration is involved. npm verifies the registry tarball integrity.
export const OPENCODE_CI_TARGETS = {
	cli: {
		name: "cli",
		scriptName: "ci:install-opencode",
		version: "2.1.4",
		envVars: ["OPENCODE_REAL_EXECUTABLE", "OPENCODE_WINDOWS_EXECUTABLE"],
	},
	web: {
		name: "web",
		scriptName: "ci:install-opencode:web",
		version: "2.6.7",
		envVars: ["OPENCODE_REAL_WEB_EXECUTABLE"],
	},
};

export function resolveInstallTarget(argv = []) {
	if (argv.length === 0) return OPENCODE_CI_TARGETS.cli;
	if (argv.length === 1 && argv[0] === "--web") return OPENCODE_CI_TARGETS.web;
	throw new Error("Usage: node scripts/install-ci-opencode.mjs [--web]");
}

export function formatGithubEnv(target, executable) {
	return target.envVars.map(name => `${name}=${executable}\n`).join("");
}

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function installCiOpencode(argv = process.argv.slice(2)) {
	const target = resolveInstallTarget(argv);
	if (!["linux", "darwin", "win32"].includes(process.platform) || !["x64", "arm64"].includes(process.arch)) {
		throw new Error(`Unsupported CI platform: ${process.platform}/${process.arch}`);
	}
	if (!process.env.npm_execpath) throw new Error(`Run with npm run ${target.scriptName}`);
	const directory = mkdtempSync(path.join(process.env.RUNNER_TEMP ?? tmpdir(), `opencode-ci-${target.name}-`));
	const platform = process.platform === "win32" ? "windows" : process.platform;
	const spec = `@opencode/cli-${platform}-${process.arch}@${target.version}`;
	const packed = JSON.parse(execFileSync(process.execPath, [process.env.npm_execpath,
		"pack", spec, "--pack-destination", directory, "--json"], { encoding: "utf8" }));
	if (packed.length !== 1 || packed[0].version !== target.version) throw new Error("Unexpected OpenCode package");
	execFileSync("tar", ["-xzf", path.join(directory, packed[0].filename), "-C", directory]);
	const manifest = JSON.parse(readFileSync(path.join(directory, "package/package.json"), "utf8"));
	if (manifest.version !== target.version) throw new Error("Unexpected extracted OpenCode version");
	const executable = path.join(directory, "package/bin", process.platform === "win32" ? "opencode.exe" : "opencode");
	if (process.platform !== "win32") chmodSync(executable, 0o755);
	const actual = execFileSync(executable, ["--version"], { encoding: "utf8", timeout: 30_000 }).trim();
	const versionPattern = new RegExp(`^(?:opencode\\s+)?v?${escapeRegExp(target.version)}$`, "i");
	if (!versionPattern.test(actual)) throw new Error(`Unexpected OpenCode binary: ${actual}`);
	console.log(`${process.platform}/${process.arch} (${target.name}): ${actual}\n${executable}`);
	if (process.env.GITHUB_ENV) {
		appendFileSync(process.env.GITHUB_ENV, formatGithubEnv(target, executable));
	}
	return { target, executable, actual };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	installCiOpencode();
}
