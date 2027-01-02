import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	buildBasicAuthHeader,
	discoverOpencodeService,
	isRuneCapableVersion,
	loopbackHttpRequest,
	parseServiceRecord,
} from "../../src/modules/opencodeService";

/** Owns a foreground service and fresh state; never attaches to the user's daemon. */
export async function startRealWebService(executable: string, cwd: string) {
	const cliVersion = execFileSync(executable, ["--version"], { encoding: "utf8", timeout: 30_000 }).trim();
	if (!isRuneCapableVersion(cliVersion.replace(/^opencode\s+/i, ""))) {
		throw new Error(`Real Rune-capable OpenCode required: ${cliVersion}`);
	}
	const profile = mkdtempSync(path.join(tmpdir(), "obsidian-real-rune-"));
	const environment = {
		XDG_CONFIG_HOME: path.join(profile, "config"), XDG_DATA_HOME: path.join(profile, "data"),
		XDG_CACHE_HOME: path.join(profile, "cache"), XDG_STATE_HOME: path.join(profile, "state"),
		OPENCODE_CONFIG_DIR: path.join(profile, "config", "opencode"),
	};
	const child = spawn(executable, ["serve", "--hostname", "127.0.0.1", "--port", "0", "--service"], {
		cwd, env: { ...process.env, ...environment }, stdio: "ignore", windowsHide: true,
		detached: process.platform !== "win32",
	});
	let launchError: Error | null = null;
	child.on("error", error => { launchError = error; });
	const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
	const signalPosixGroup = (signal: NodeJS.Signals) => {
		if (!child.pid) return;
		try {
			process.kill(-child.pid, signal);
		} catch {
			try { child.kill(signal); } catch { /* Process already exited. */ }
		}
	};
	const stop = async () => {
		if (child.exitCode === null && child.signalCode === null && child.pid) {
			if (process.platform === "win32") {
				execFileSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
				await Promise.race([exited, delay(10_000).then(() => { throw new Error("Isolated Rune service did not exit"); })]);
			} else {
				signalPosixGroup("SIGTERM");
				const exitedGracefully = await Promise.race([exited.then(() => true), delay(3_000).then(() => false)]);
				if (!exitedGracefully && child.exitCode === null && child.signalCode === null) {
					signalPosixGroup("SIGKILL");
					await Promise.race([exited, delay(5_000).then(() => { throw new Error("Isolated Rune service did not exit"); })]);
				}
			}
		}
		const resolved = path.resolve(profile);
		if (path.dirname(resolved) !== path.resolve(tmpdir()) || !path.basename(resolved).startsWith("obsidian-real-rune-")) {
			throw new Error("Refusing to remove unexpected test profile");
		}
		rmSync(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	};
	try {
		const statePath = path.join(environment.XDG_STATE_HOME, "opencode", "service.json");
		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline) {
			if (launchError) throw launchError;
			if (child.exitCode !== null) throw new Error(`Isolated Rune service exited with ${child.exitCode}`);
			const discovery = await discoverOpencodeService({ configuredEnvironment: environment });
			if (discovery.status === "ready") {
				const service = parseServiceRecord(readFileSync(statePath, "utf8"));
				if (service.version !== cliVersion.replace(/^opencode\s+v?/i, "")) {
					throw new Error("Isolated service version differs from the selected CLI");
				}
				return {
					environment, cliVersion, version: service.version, pid: service.pid, stop,
					async createSession(title: string): Promise<string> {
						const request = () => loopbackHttpRequest({
							url: `${service.url}/api/session`, method: "POST",
							headers: { Authorization: buildBasicAuthHeader(service.password), "Content-Type": "application/json", "x-opencode-directory": cwd },
							body: JSON.stringify({ title, location: { directory: cwd } }), timeoutMs: 5_000,
						});
						let response = await request();
						const retryDeadline = Date.now() + 10_000;
						while (response.status === 503 && Date.now() < retryDeadline) {
							await delay(200);
							response = await request();
						}
						if (response.status !== 200) throw new Error(`Create isolated session returned HTTP ${response.status}`);
						const id: unknown = JSON.parse(response.body).data?.id;
						if (typeof id !== "string" || !/^ses_[\w-]+$/.test(id)) throw new Error("Invalid isolated session ID");
						return id;
					},
				};
			}
			await delay(100);
		}
		throw new Error("Isolated Rune service did not become ready");
	} catch (error) {
		await stop();
		throw error;
	}
}
