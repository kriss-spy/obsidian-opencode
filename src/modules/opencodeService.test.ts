import { describe, expect, it, vi } from "vitest";
import {
	buildBasicAuthHeader,
	createServiceSessionAndPrompt,
	discoverOpencodeService,
	fetchMostRecentVaultSessionId,
	fetchServiceSessionDirectory,
	hasRuneWebMarkers,
	isLoopbackHttpUrl,
	isRuneCapableVersion,
	parseServiceRecord,
	redactServiceForDiagnostics,
	resolveServiceStateCandidates,
	startOpencodeService,
} from "./opencodeService";

describe("opencodeService", () => {
	it("validates loopback http URLs and rejects remote or credentialed URLs", () => {
		expect(isLoopbackHttpUrl("http://127.0.0.1:49374")).toBe(true);
		expect(isLoopbackHttpUrl("http://localhost:4096")).toBe(true);
		expect(isLoopbackHttpUrl("http://[::1]:4096")).toBe(true);
		expect(isLoopbackHttpUrl("https://127.0.0.1:49374")).toBe(false);
		expect(isLoopbackHttpUrl("http://192.168.1.20:49374")).toBe(false);
		expect(isLoopbackHttpUrl("http://user:pass@127.0.0.1:49374")).toBe(false);
		expect(isLoopbackHttpUrl("not-a-url")).toBe(false);
	});

	it("parses valid service.json records and never exposes password in errors", () => {
		const record = parseServiceRecord(JSON.stringify({
			id: "svc-1",
			version: "2.6.7",
			url: "http://127.0.0.1:49374/",
			pid: 1234,
			password: "super-secret-password",
		}));
		expect(record).toEqual({
			id: "svc-1",
			version: "2.6.7",
			url: "http://127.0.0.1:49374",
			pid: 1234,
			password: "super-secret-password",
		});

		expect(() => parseServiceRecord(JSON.stringify({
			version: "2.6.7",
			url: "http://example.com:49374",
			pid: 1,
			password: "secret-should-not-leak",
		}))).toThrow(/loopback/i);
		try {
			parseServiceRecord(JSON.stringify({
				version: "2.6.7",
				url: "http://example.com:49374",
				pid: 1,
				password: "secret-should-not-leak",
			}));
		} catch (error) {
			expect(String(error)).not.toContain("secret-should-not-leak");
		}
		expect(() => parseServiceRecord(JSON.stringify({ url: "http://127.0.0.1:4096", password: "" }))).toThrow(/credentials/i);
		expect(() => parseServiceRecord("{bad json")).toThrow(/invalid JSON/i);
	});

	it("identifies Rune-capable versions and HTML fallback markers", () => {
		expect(isRuneCapableVersion("2.6.0")).toBe(true);
		expect(isRuneCapableVersion("v2.6.7")).toBe(true);
		expect(isRuneCapableVersion("2.7.0-beta.1")).toBe(true);
		expect(isRuneCapableVersion("3.0.0")).toBe(true);
		expect(isRuneCapableVersion("2.5.9")).toBe(false);
		expect(isRuneCapableVersion("1.4.6")).toBe(false);
		expect(isRuneCapableVersion("dev")).toBe(false);

		expect(hasRuneWebMarkers('<link href="boot.js?v=1"><link href="app_bg.wasm?v=1">')).toBe(true);
		expect(hasRuneWebMarkers("<html><body>old solidjs app</body></html>")).toBe(false);
	});

	it("resolves service.json candidate paths across Linux, Flatpak, macOS, and Windows", () => {
		expect(resolveServiceStateCandidates({
			platform: "linux",
			homeDirectory: "/home/alice",
			environment: { XDG_STATE_HOME: "/home/alice/.var/app/md.obsidian.Obsidian/state" },
		})).toEqual([
			"/home/alice/.var/app/md.obsidian.Obsidian/state/opencode/service.json",
			"/home/alice/.local/state/opencode/service.json",
		]);

		// Explicit per-vault XDG_STATE_HOME isolates discovery without falling back to host home.
		expect(resolveServiceStateCandidates({
			platform: "linux",
			homeDirectory: "/home/alice",
			environment: { XDG_STATE_HOME: "/custom/state" },
			configuredEnvironment: { XDG_STATE_HOME: "/custom/state" },
		})).toEqual([
			"/custom/state/opencode/service.json",
		]);

		expect(resolveServiceStateCandidates({
			platform: "darwin",
			homeDirectory: "/Users/alice",
			environment: {},
		})).toEqual([
			"/Users/alice/.local/state/opencode/service.json",
			"/Users/alice/Library/Application Support/opencode/service.json",
		]);

		expect(resolveServiceStateCandidates({
			platform: "win32",
			homeDirectory: "C:\\Users\\alice",
			environment: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
		})).toEqual([
			"C:\\Users\\alice\\AppData\\Local\\opencode\\service.json",
			"C:\\Users\\alice\\.local\\state\\opencode\\service.json",
		]);
	});

	it("discovers a live Rune service and redacts password from diagnostics", async () => {
		const raw = JSON.stringify({
			id: "svc-1",
			version: "2.6.7",
			url: "http://127.0.0.1:49374",
			pid: 4242,
			password: "top-secret-password",
		});
		const request = vi.fn().mockResolvedValue({
			status: 200,
			body: '<!doctype html><link href="boot.js"><link href="app_bg.wasm">',
		});

		const result = await discoverOpencodeService({
			platform: "linux",
			homeDirectory: "/home/alice",
			environment: {},
			isFlatpak: false,
			readFile: async (p) => (p === "/home/alice/.local/state/opencode/service.json" ? raw : null),
			request,
		});

		expect(result.status).toBe("ready");
		if (result.status === "ready") {
			expect(result.service.url).toBe("http://127.0.0.1:49374");
			expect(request).toHaveBeenCalledWith(expect.objectContaining({
				url: "http://127.0.0.1:49374/",
				headers: { Authorization: buildBasicAuthHeader("top-secret-password") },
			}));
		}

		const diagnostics = redactServiceForDiagnostics(result);
		expect(diagnostics).toEqual({
			status: "ready",
			statePath: "/home/alice/.local/state/opencode/service.json",
			url: "http://127.0.0.1:49374",
			version: "2.6.7",
			pid: 4242,
			runeCapable: true,
		});
		expect(JSON.stringify(diagnostics)).not.toContain("top-secret-password");
	});

	it("accepts dev version strings when index HTML contains Rune markers and rejects pre-Rune servers", async () => {
		const devRaw = JSON.stringify({ version: "nightly", url: "http://127.0.0.1:49374", pid: 1, password: "pw" });
		const devReady = await discoverOpencodeService({
			platform: "linux",
			homeDirectory: "/home/alice",
			environment: {},
			isFlatpak: false,
			readFile: async () => devRaw,
			request: async () => ({ status: 200, body: '<script src="boot.js"></script><link href="app_bg.wasm">' }),
		});
		expect(devReady.status).toBe("ready");

		const preRuneRaw = JSON.stringify({ version: "2.5.1", url: "http://127.0.0.1:49374", pid: 1, password: "pw" });
		const unsupported = await discoverOpencodeService({
			platform: "linux",
			homeDirectory: "/home/alice",
			environment: {},
			isFlatpak: false,
			readFile: async () => preRuneRaw,
			request: async () => ({ status: 200, body: "<html><body>solidjs</body></html>" }),
		});
		expect(unsupported.status).toBe("unsupported");
	});

	it("reports stopped when service.json is stale or missing, and invalid on 401", async () => {
		const missing = await discoverOpencodeService({
			platform: "linux",
			homeDirectory: "/home/alice",
			environment: {},
			isFlatpak: false,
			readFile: async () => null,
		});
		expect(missing.status).toBe("stopped");

		const stale = await discoverOpencodeService({
			platform: "linux",
			homeDirectory: "/home/alice",
			environment: {},
			isFlatpak: false,
			readFile: async () => JSON.stringify({ version: "2.6.7", url: "http://127.0.0.1:49374", pid: 99, password: "pw" }),
			request: async () => { throw new Error("ECONNREFUSED"); },
		});
		expect(stale.status).toBe("stopped");

		const rejected = await discoverOpencodeService({
			platform: "linux",
			homeDirectory: "/home/alice",
			environment: {},
			isFlatpak: false,
			readFile: async () => JSON.stringify({ version: "2.6.7", url: "http://127.0.0.1:49374", pid: 99, password: "pw" }),
			request: async () => ({ status: 401, body: "Unauthorized" }),
		});
		expect(rejected.status).toBe("invalid");
	});

	it("starts opencode service detached and polls until ready", async () => {
		let attempts = 0;
		const spawnDetached = vi.fn();
		const result = await startOpencodeService({
			opencodePath: "/usr/local/bin/opencode",
			cwd: "/vault",
			platform: "linux",
			homeDirectory: "/home/alice",
			environment: {},
			isFlatpak: false,
			pollIntervalMs: 5,
			pollTimeoutMs: 500,
			spawnDetached,
			readFile: async () => {
				attempts += 1;
				if (attempts < 2) return null;
				return JSON.stringify({ version: "2.6.7", url: "http://127.0.0.1:49374", pid: 100, password: "pw" });
			},
			request: async () => ({ status: 200, body: "boot.js app_bg.wasm" }),
		});

		expect(spawnDetached).toHaveBeenCalledWith(
			"/usr/local/bin/opencode",
			["service", "start"],
			expect.any(Object),
			"/vault"
		);
		expect(result.status).toBe("ready");
	});

	it("queries session directory, most recent vault session, and creates prompted session", async () => {
		const service = { version: "2.6.7", url: "http://127.0.0.1:49374", pid: 1, password: "pw" };

		const dir = await fetchServiceSessionDirectory(service, "ses_abc123", async () => ({
			status: 200,
			body: JSON.stringify({ data: { id: "ses_abc123", location: { directory: "/vault/proj" } } }),
		}));
		expect(dir).toBe("/vault/proj");

		const recent = await fetchMostRecentVaultSessionId(service, "/vault", async () => ({
			status: 200,
			body: JSON.stringify({ data: [{ id: "ses_latest_1" }] }),
		}));
		expect(recent).toBe("ses_latest_1");

		const calls: Array<{ url: string; method?: string; body?: string }> = [];
		const createdId = await createServiceSessionAndPrompt(service, {
			directory: "/vault",
			prompt: "Summarize this note",
		}, async (opts) => {
			calls.push({ url: opts.url, method: opts.method, body: opts.body });
			if (opts.url.endsWith("/api/session")) {
				return { status: 200, body: JSON.stringify({ data: { id: "ses_new_99" } }) };
			}
			return { status: 200, body: JSON.stringify({ data: { ok: true } }) };
		});
		expect(createdId).toBe("ses_new_99");
		expect(calls).toHaveLength(2);
		expect(calls[1].url).toBe("http://127.0.0.1:49374/api/session/ses_new_99/prompt");
		expect(JSON.parse(calls[1].body!)).toEqual({ text: "Summarize this note" });
	});
});
