import { describe, expect, it, vi } from "vitest";
import type { WorkspaceLeaf } from "obsidian";
import {
	hasStandaloneOrExternalServerArg,
	SessionSwitcher,
	TerminalSwitchTarget,
	WebSwitchTarget,
} from "./sessionSwitcher";
import type { SessionLink } from "./sessionLinks";

function createLeaf() {
	const setViewState = vi.fn().mockResolvedValue(undefined);
	return {
		leaf: { setViewState } as unknown as WorkspaceLeaf,
		setViewState,
	};
}

describe("SessionSwitcher", () => {
	it("detects --standalone and --server flags", () => {
		expect(hasStandaloneOrExternalServerArg(["--model", "foo/bar"])).toBeNull();
		expect(hasStandaloneOrExternalServerArg(["--standalone"])).toBe("--standalone");
		expect(hasStandaloneOrExternalServerArg(["--server", "http://127.0.0.1:9999"])).toBe("--server");
		expect(hasStandaloneOrExternalServerArg(["--server=http://remote:4096"])).toBe("--server");
	});

	it("switches CLI -> Web UI in place and passes the active session", async () => {
		const { leaf, setViewState } = createLeaf();
		const notice = vi.fn();
		const terminal: TerminalSwitchTarget = {
			getCurrentSession: vi.fn().mockResolvedValue({ id: "ses_live_1", directory: "/vault" }),
			getLastLaunchArgs: () => ["--model", "opencode/kimi"],
		};
		const switcher = new SessionSwitcher({
			terminalViewType: "opencode-terminal",
			webViewType: "opencode-web",
			getDefaultWorkingDirectory: () => "/vault",
			getConfiguredNewSessionArgs: () => "",
			checkCliGeneration: async () => "v2",
			discoverService: async () => ({
				status: "ready",
				statePath: "/state/service.json",
				runeCapable: true,
				service: { version: "2.6.7", url: "http://127.0.0.1:49374", pid: 1, password: "pw" },
			}),
			resolveSessionDirectory: async () => "/vault",
			seedTerminalSession: vi.fn(),
			notice,
		});

		const switched = await switcher.switchTerminalToWeb(leaf, terminal);
		expect(switched).toBe(true);
		expect(notice).not.toHaveBeenCalled();
		expect(setViewState).toHaveBeenCalledWith({
			type: "opencode-web",
			active: true,
			state: { sessionId: "ses_live_1", directory: "/vault" },
		});
	});

	it("blocks CLI -> Web UI on v1 stable, --standalone, and stopped service without replacing leaf", async () => {
		const baseDeps = {
			terminalViewType: "opencode-terminal",
			webViewType: "opencode-web",
			getDefaultWorkingDirectory: () => "/vault",
			getConfiguredNewSessionArgs: () => "",
			resolveSessionDirectory: async () => "/vault",
			seedTerminalSession: vi.fn(),
		};

		// v1 stable
		const first = createLeaf();
		const notice1 = vi.fn();
		const v1Switcher = new SessionSwitcher({
			...baseDeps,
			checkCliGeneration: async () => "stable",
			discoverService: async () => ({ status: "stopped", statePath: "", reason: "stopped" }),
			notice: notice1,
		});
		expect(await v1Switcher.switchTerminalToWeb(first.leaf, {
			getCurrentSession: async () => null,
			getLastLaunchArgs: () => [],
		})).toBe(false);
		expect(notice1).toHaveBeenCalledWith(expect.stringContaining("OpenCode v2.6+"));
		expect(first.setViewState).not.toHaveBeenCalled();

		// --standalone
		const second = createLeaf();
		const notice2 = vi.fn();
		const standaloneSwitcher = new SessionSwitcher({
			...baseDeps,
			checkCliGeneration: async () => "v2",
			discoverService: async () => ({
				status: "ready",
				statePath: "",
				runeCapable: true,
				service: { version: "2.6.7", url: "http://127.0.0.1:49374", pid: 1, password: "pw" },
			}),
			notice: notice2,
		});
		expect(await standaloneSwitcher.switchTerminalToWeb(second.leaf, {
			getCurrentSession: async () => ({ id: "ses_1", directory: "/vault" }),
			getLastLaunchArgs: () => ["--standalone"],
		})).toBe(false);
		expect(notice2).toHaveBeenCalledWith(expect.stringContaining("--standalone"));
		expect(second.setViewState).not.toHaveBeenCalled();

		// stopped service
		const third = createLeaf();
		const notice3 = vi.fn();
		const stoppedSwitcher = new SessionSwitcher({
			...baseDeps,
			checkCliGeneration: async () => "v2",
			discoverService: async () => ({ status: "stopped", statePath: "", reason: "not running" }),
			notice: notice3,
		});
		expect(await stoppedSwitcher.switchTerminalToWeb(third.leaf, {
			getCurrentSession: async () => ({ id: "ses_1", directory: "/vault" }),
			getLastLaunchArgs: () => [],
		})).toBe(false);
		expect(notice3).toHaveBeenCalledWith(expect.stringContaining("background service is not running"));
		expect(third.setViewState).not.toHaveBeenCalled();
	});

	it("switches Web UI -> CLI in place, resolving session directory or falling back to default CWD", async () => {
		const { leaf, setViewState } = createLeaf();
		const seeded: Array<SessionLink | null> = [];
		const webView: WebSwitchTarget = {
			getCurrentSessionId: vi.fn().mockResolvedValue("ses_web_42"),
		};
		const switcher = new SessionSwitcher({
			terminalViewType: "opencode-terminal",
			webViewType: "opencode-web",
			getDefaultWorkingDirectory: () => "/vault",
			getConfiguredNewSessionArgs: () => "",
			checkCliGeneration: async () => "v2",
			discoverService: async () => ({ status: "stopped", statePath: "", reason: "" }),
			resolveSessionDirectory: async () => "/vault/subdir",
			seedTerminalSession: (s) => seeded.push(s),
			notice: vi.fn(),
		});

		expect(await switcher.switchWebToTerminal(leaf, webView)).toBe(true);
		expect(seeded).toEqual([{ id: "ses_web_42", directory: "/vault/subdir" }]);
		expect(setViewState).toHaveBeenCalledWith({
			type: "opencode-terminal",
			active: true,
		});

		// Home screen with no active session
		const home = createLeaf();
		expect(await switcher.switchWebToTerminal(home.leaf, {
			getCurrentSessionId: async () => null,
		})).toBe(true);
		expect(seeded[1]).toBeNull();
	});
});
