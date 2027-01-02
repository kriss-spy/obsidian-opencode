import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createChildEnvironment, EnvironmentVariables, flatpakEnvironmentArgs } from "../utils/environment";
import { resolveOpencodeExecutable } from "../utils/opencodeExecutable";

export interface OpencodeServiceRecord {
	id?: string;
	version: string;
	url: string;
	pid: number;
	password: string;
}

export type OpencodeServiceDiscoveryResult =
	| {
		status: "ready";
		service: OpencodeServiceRecord;
		statePath: string;
		runeCapable: boolean;
	}
	| {
		status: "stopped";
		statePath: string;
		reason: string;
	}
	| {
		status: "unsupported";
		statePath: string;
		reason: string;
		version?: string;
	}
	| {
		status: "invalid";
		statePath: string;
		reason: string;
	};

export interface RedactedServiceDiagnostics {
	status: OpencodeServiceDiscoveryResult["status"];
	statePath: string;
	url?: string;
	version?: string;
	pid?: number;
	runeCapable?: boolean;
	reason?: string;
}

export interface LoopbackHttpResponse {
	status: number;
	body: string;
}

export type LoopbackRequestFn = (options: {
	url: string;
	method?: "GET" | "POST";
	headers?: Record<string, string>;
	body?: string;
	timeoutMs?: number;
	agent?: http.Agent;
}) => Promise<LoopbackHttpResponse>;

export interface ServiceDiscoveryOptions {
	platform?: NodeJS.Platform;
	environment?: NodeJS.ProcessEnv;
	configuredEnvironment?: EnvironmentVariables;
	homeDirectory?: string;
	isFlatpak?: boolean;
	readFile?: (filePath: string) => Promise<string | null>;
	request?: LoopbackRequestFn;
	timeoutMs?: number;
}

export interface StartServiceOptions extends ServiceDiscoveryOptions {
	opencodePath: string;
	cwd: string;
	pollTimeoutMs?: number;
	pollIntervalMs?: number;
	spawnDetached?: (command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string) => void;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const RUNE_MIN_MAJOR = 2;
const RUNE_MIN_MINOR = 6;
const SAFE_SESSION_ID_RE = /^ses_[\w-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isLoopbackHttpUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== "http:") return false;
		if (parsed.username || parsed.password) return false;
		return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
	} catch {
		return false;
	}
}

export function normalizeServiceUrl(rawUrl: string): string {
	return rawUrl.trim().replace(/\/+$/, "");
}

export function parseServiceRecord(rawJson: string): OpencodeServiceRecord {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawJson);
	} catch {
		throw new Error("OpenCode service state file contains invalid JSON.");
	}
	if (!isRecord(parsed)) {
		throw new Error("OpenCode service state must be a JSON object.");
	}
	const rawUrl = typeof parsed.url === "string" ? normalizeServiceUrl(parsed.url) : "";
	if (!rawUrl || !isLoopbackHttpUrl(rawUrl)) {
		throw new Error("OpenCode service URL must be a local loopback http:// address.");
	}
	if (typeof parsed.password !== "string" || !parsed.password.trim()) {
		throw new Error("OpenCode service state is missing authentication credentials.");
	}
	const version = typeof parsed.version === "string" ? parsed.version.trim() : "";
	const pid = typeof parsed.pid === "number" && Number.isFinite(parsed.pid) ? parsed.pid : 0;
	const id = typeof parsed.id === "string" && parsed.id.trim() ? parsed.id.trim() : undefined;
	return {
		id,
		version,
		url: rawUrl,
		pid,
		password: parsed.password,
	};
}

export function isRuneCapableVersion(version: string): boolean {
	const match = version.trim().match(/^v?(\d+)\.(\d+)(?:\.(\d+))?/i);
	if (!match) return false;
	const major = Number.parseInt(match[1], 10);
	const minor = Number.parseInt(match[2], 10);
	if (major > RUNE_MIN_MAJOR) return true;
	return major === RUNE_MIN_MAJOR && minor >= RUNE_MIN_MINOR;
}

export function hasRuneWebMarkers(indexHtml: string): boolean {
	return /\bboot\.js\b/i.test(indexHtml) && /\bapp_bg\.wasm\b/i.test(indexHtml);
}

export function buildBasicAuthHeader(password: string): string {
	return `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`;
}

export function resolveServiceStateCandidates(options: {
	platform?: NodeJS.Platform;
	environment?: NodeJS.ProcessEnv;
	configuredEnvironment?: EnvironmentVariables;
	homeDirectory?: string;
} = {}): string[] {
	const platform = options.platform ?? process.platform;
	const env = options.environment ?? process.env;
	const home = options.homeDirectory ?? os.homedir();
	const pathApi = platform === "win32" ? path.win32 : path.posix;
	const explicitXdgStateHome = options.configuredEnvironment?.XDG_STATE_HOME?.trim();
	if (explicitXdgStateHome) {
		return [pathApi.join(explicitXdgStateHome, "opencode", "service.json")];
	}
	const candidates: string[] = [];
	const pushUnique = (candidate: string | null | undefined) => {
		if (!candidate) return;
		if (!candidates.includes(candidate)) candidates.push(candidate);
	};

	const xdgStateHome = env.XDG_STATE_HOME?.trim();
	if (xdgStateHome) {
		pushUnique(pathApi.join(xdgStateHome, "opencode", "service.json"));
	}

	if (platform === "win32") {
		const localAppData = env.LOCALAPPDATA?.trim();
		if (localAppData) {
			pushUnique(pathApi.join(localAppData, "opencode", "service.json"));
		}
		pushUnique(pathApi.join(home, ".local", "state", "opencode", "service.json"));
		return candidates;
	}

	// On Linux (including Flatpak where XDG_STATE_HOME may point inside ~/.var/app/...)
	// and macOS, OpenCode v2 stores service.json under ~/.local/state/opencode/service.json.
	pushUnique(pathApi.join(home, ".local", "state", "opencode", "service.json"));
	if (platform === "darwin") {
		pushUnique(pathApi.join(home, "Library", "Application Support", "opencode", "service.json"));
	}
	return candidates;
}

export function loopbackHttpRequest(options: {
	url: string;
	method?: "GET" | "POST";
	headers?: Record<string, string>;
	body?: string;
	timeoutMs?: number;
	agent?: http.Agent;
}): Promise<LoopbackHttpResponse> {
	return new Promise((resolve, reject) => {
		let parsed: URL;
		try {
			parsed = new URL(options.url);
		} catch (error) {
			reject(error instanceof Error ? error : new Error("Invalid URL"));
			return;
		}
		if (!isLoopbackHttpUrl(parsed.origin)) {
			reject(new Error("Refusing non-loopback HTTP request."));
			return;
		}
		const payload = options.body !== undefined ? Buffer.from(options.body, "utf8") : undefined;
		const headers: Record<string, string> = { ...(options.headers ?? {}) };
		if (payload !== undefined && !headers["Content-Length"]) {
			headers["Content-Length"] = String(payload.byteLength);
		}
		const req = http.request({
			hostname: parsed.hostname,
			port: parsed.port ? Number.parseInt(parsed.port, 10) : 80,
			path: `${parsed.pathname}${parsed.search}`,
			method: options.method ?? "GET",
			headers,
			agent: options.agent,
		}, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk: Buffer | string) => {
				chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
			});
			res.on("end", () => {
				resolve({
					status: res.statusCode ?? 0,
					body: Buffer.concat(chunks).toString("utf8"),
				});
			});
		});
		const timeoutMs = options.timeoutMs ?? 2_500;
		req.setTimeout(timeoutMs, () => {
			req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
		});
		req.on("error", (error) => reject(error));
		if (payload !== undefined) req.write(payload);
		req.end();
	});
}

function defaultIsFlatpak(): boolean {
	return fs.existsSync("/.flatpak-info") || Boolean(process.env.FLATPAK_ID);
}

function readHostFileViaFlatpak(filePath: string): Promise<string | null> {
	return new Promise((resolve) => {
		execFile("flatpak-spawn", ["--host", "cat", filePath], { timeout: 2_500 }, (err, stdout) => {
			if (err || !stdout) {
				resolve(null);
				return;
			}
			resolve(stdout.toString());
		});
	});
}

async function defaultReadStateFile(filePath: string, isFlatpak: boolean): Promise<string | null> {
	try {
		return fs.readFileSync(filePath, "utf8");
	} catch {
		if (isFlatpak) {
			return readHostFileViaFlatpak(filePath);
		}
		return null;
	}
}

export async function discoverOpencodeService(
	options: ServiceDiscoveryOptions = {}
): Promise<OpencodeServiceDiscoveryResult> {
	const platform = options.platform ?? process.platform;
	const homeDirectory = options.homeDirectory ?? os.homedir();
	const isFlatpak = options.isFlatpak ?? defaultIsFlatpak();
	const mergedEnvironment = createChildEnvironment(
		options.environment ?? process.env,
		options.configuredEnvironment ?? {},
		platform,
		homeDirectory
	);
	const candidates = resolveServiceStateCandidates({
		platform,
		environment: mergedEnvironment,
		configuredEnvironment: options.configuredEnvironment,
		homeDirectory,
	});
	const readFile = options.readFile ?? ((filePath: string) => defaultReadStateFile(filePath, isFlatpak));
	const request = options.request ?? loopbackHttpRequest;
	const timeoutMs = options.timeoutMs ?? 2_500;

	let firstExistingPath: string | null = null;
	let lastInvalidReason: string | null = null;

	for (const candidate of candidates) {
		const raw = await readFile(candidate);
		if (raw === null) continue;
		firstExistingPath = firstExistingPath ?? candidate;
		let service: OpencodeServiceRecord;
		try {
			service = parseServiceRecord(raw);
		} catch (error) {
			lastInvalidReason = error instanceof Error ? error.message : "Invalid OpenCode service state.";
			continue;
		}

		// Verify live reachability & Rune Web capability against the local service.
		let indexResponse: LoopbackHttpResponse;
		try {
			indexResponse = await request({
				url: `${service.url}/`,
				method: "GET",
				headers: { Authorization: buildBasicAuthHeader(service.password) },
				timeoutMs,
			});
		} catch {
			return {
				status: "stopped",
				statePath: candidate,
				reason: "OpenCode background service is not responding.",
			};
		}

		if (indexResponse.status === 401 || indexResponse.status === 403) {
			return {
				status: "invalid",
				statePath: candidate,
				reason: "OpenCode background service rejected the credentials in service.json.",
			};
		}
		if (indexResponse.status < 200 || indexResponse.status >= 400) {
			return {
				status: "stopped",
				statePath: candidate,
				reason: `OpenCode background service returned HTTP ${indexResponse.status}.`,
			};
		}

		const runeCapable = isRuneCapableVersion(service.version) || hasRuneWebMarkers(indexResponse.body);
		if (!runeCapable) {
			return {
				status: "unsupported",
				statePath: candidate,
				version: service.version || undefined,
				reason: "Web UI requires OpenCode v2.6+ (Rune).",
			};
		}

		return {
			status: "ready",
			service,
			statePath: candidate,
			runeCapable: true,
		};
	}

	const fallbackPath = firstExistingPath ?? candidates[0] ?? "";
	if (lastInvalidReason) {
		return {
			status: "invalid",
			statePath: fallbackPath,
			reason: lastInvalidReason,
		};
	}
	return {
		status: "stopped",
		statePath: fallbackPath,
		reason: "OpenCode background service is not running.",
	};
}

function defaultSpawnDetached(
	command: string,
	args: string[],
	env: NodeJS.ProcessEnv,
	cwd: string
): void {
	const child = spawn(command, args, {
		cwd,
		env,
		stdio: "ignore",
		detached: true,
		windowsHide: true,
	});
	child.on("error", (error) => {
		console.debug("Failed to launch OpenCode background service", error);
	});
	child.unref();
}

export async function startOpencodeService(
	options: StartServiceOptions
): Promise<OpencodeServiceDiscoveryResult> {
	const platform = options.platform ?? process.platform;
	const homeDirectory = options.homeDirectory ?? os.homedir();
	const isFlatpak = options.isFlatpak ?? defaultIsFlatpak();
	const configuredEnv = options.configuredEnvironment ?? {};
	const env = createChildEnvironment(
		options.environment ?? process.env,
		isFlatpak ? {} : configuredEnv,
		platform,
		homeDirectory
	);
	const executable = resolveOpencodeExecutable(options.opencodePath || "opencode", {
		platform,
		environment: env,
		homeDirectory,
	});
	const spawnDetached = options.spawnDetached ?? defaultSpawnDetached;

	if (isFlatpak) {
		spawnDetached(
			"flatpak-spawn",
			["--host", ...flatpakEnvironmentArgs(configuredEnv), executable, "service", "start"],
			env,
			options.cwd
		);
	} else {
		spawnDetached(executable, ["service", "start"], env, options.cwd);
	}

	const pollTimeoutMs = options.pollTimeoutMs ?? 12_000;
	const pollIntervalMs = options.pollIntervalMs ?? 250;
	const deadline = Date.now() + pollTimeoutMs;
	let lastResult: OpencodeServiceDiscoveryResult = {
		status: "stopped",
		statePath: resolveServiceStateCandidates({
			platform,
			environment: env,
			configuredEnvironment: configuredEnv,
			homeDirectory,
		})[0] ?? "",
		reason: "Timed out waiting for OpenCode background service to start.",
	};

	while (Date.now() < deadline) {
		const result = await discoverOpencodeService(options);
		lastResult = result;
		if (result.status === "ready" || result.status === "unsupported") {
			return result;
		}
		await delay(pollIntervalMs);
	}

	return lastResult;
}

export function redactServiceForDiagnostics(
	result: OpencodeServiceDiscoveryResult
): RedactedServiceDiagnostics {
	if (result.status === "ready") {
		return {
			status: "ready",
			statePath: result.statePath,
			url: result.service.url,
			version: result.service.version,
			pid: result.service.pid,
			runeCapable: result.runeCapable,
		};
	}
	return {
		status: result.status,
		statePath: result.statePath,
		version: result.status === "unsupported" ? result.version : undefined,
		reason: result.reason,
	};
}

export async function fetchServiceSessionDirectory(
	service: OpencodeServiceRecord,
	sessionId: string,
	request: LoopbackRequestFn = loopbackHttpRequest
): Promise<string | null> {
	if (!SAFE_SESSION_ID_RE.test(sessionId)) return null;
	try {
		const response = await request({
			url: `${service.url}/api/session/${encodeURIComponent(sessionId)}`,
			method: "GET",
			headers: { Authorization: buildBasicAuthHeader(service.password) },
			timeoutMs: 3_000,
		});
		if (response.status < 200 || response.status >= 300) return null;
		const parsed: unknown = JSON.parse(response.body);
		if (!isRecord(parsed) || !isRecord(parsed.data) || !isRecord(parsed.data.location)) return null;
		return typeof parsed.data.location.directory === "string" && parsed.data.location.directory.trim()
			? parsed.data.location.directory
			: null;
	} catch {
		return null;
	}
}

export async function reloadOpencodeServiceLocation(
	service: OpencodeServiceRecord,
	request: LoopbackRequestFn = loopbackHttpRequest
): Promise<boolean> {
	try {
		const response = await request({
			url: `${service.url}/api/location/reload`,
			method: "POST",
			headers: { Authorization: buildBasicAuthHeader(service.password) },
			timeoutMs: 5_000,
		});
		return response.status >= 200 && response.status < 300;
	} catch {
		return false;
	}
}

export async function fetchMostRecentVaultSessionId(
	service: OpencodeServiceRecord,
	directory: string,
	request: LoopbackRequestFn = loopbackHttpRequest
): Promise<string | null> {
	try {
		const query = `/api/session?directory=${encodeURIComponent(directory)}&roots=true&limit=1&order=desc`;
		const response = await request({
			url: `${service.url}${query}`,
			method: "GET",
			headers: { Authorization: buildBasicAuthHeader(service.password) },
			timeoutMs: 3_000,
		});
		if (response.status < 200 || response.status >= 300) return null;
		const parsed: unknown = JSON.parse(response.body);
		if (!isRecord(parsed) || !Array.isArray(parsed.data) || parsed.data.length === 0) return null;
		const first: unknown = parsed.data[0];
		if (!isRecord(first) || typeof first.id !== "string" || !SAFE_SESSION_ID_RE.test(first.id)) return null;
		return first.id;
	} catch {
		return null;
	}
}

export async function createServiceSessionAndPrompt(
	service: OpencodeServiceRecord,
	options: {
		directory: string;
		prompt: string;
	},
	request: LoopbackRequestFn = loopbackHttpRequest
): Promise<string> {
	const auth = buildBasicAuthHeader(service.password);
	const created = await request({
		url: `${service.url}/api/session`,
		method: "POST",
		headers: {
			Authorization: auth,
			"Content-Type": "application/json",
			"x-opencode-directory": options.directory,
		},
		body: JSON.stringify({}),
		timeoutMs: 5_000,
	});
	if (created.status < 200 || created.status >= 300) {
		throw new Error(`Unable to create OpenCode session (HTTP ${created.status}).`);
	}
	const parsed: unknown = JSON.parse(created.body);
	const sessionId = isRecord(parsed) && isRecord(parsed.data) && typeof parsed.data.id === "string"
		? parsed.data.id
		: "";
	if (!SAFE_SESSION_ID_RE.test(sessionId)) {
		throw new Error("OpenCode returned an invalid session ID.");
	}
	const sent = await request({
		url: `${service.url}/api/session/${encodeURIComponent(sessionId)}/prompt`,
		method: "POST",
		headers: {
			Authorization: auth,
			"Content-Type": "application/json",
			"x-opencode-directory": options.directory,
		},
		body: JSON.stringify({ text: options.prompt }),
		timeoutMs: 5_000,
	});
	if (sent.status < 200 || sent.status >= 300) {
		throw new Error(`Unable to send prompt to OpenCode session (HTTP ${sent.status}).`);
	}
	return sessionId;
}
