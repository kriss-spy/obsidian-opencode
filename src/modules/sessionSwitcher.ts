import type { WorkspaceLeaf } from "obsidian";
import type { OpenCodeCliGeneration } from "../utils/opencodeExecutable";
import type { SessionLink } from "./sessionLinks";
import type { OpencodeServiceDiscoveryResult } from "./opencodeService";

export interface TerminalSwitchTarget {
	getCurrentSession(): Promise<SessionLink | null>;
	getLastLaunchArgs(): string[];
}

export interface WebSwitchTarget {
	getCurrentSessionId(): Promise<string | null>;
}

export interface SessionSwitcherDeps {
	terminalViewType: string;
	webViewType: string;
	getDefaultWorkingDirectory: () => string;
	getConfiguredNewSessionArgs: () => string;
	checkCliGeneration: () => Promise<OpenCodeCliGeneration>;
	discoverService: () => Promise<OpencodeServiceDiscoveryResult>;
	resolveSessionDirectory: (sessionId: string) => Promise<string | null>;
	seedTerminalSession: (session: SessionLink | null) => void;
	notice: (message: string) => void;
}

export function splitArgsString(raw: string): string[] {
	return raw.trim() ? raw.trim().split(/\s+/).filter(Boolean) : [];
}

export function hasStandaloneOrExternalServerArg(args: string[]): string | null {
	for (const arg of args) {
		if (arg === "--standalone") return "--standalone";
		if (arg === "--server" || arg.startsWith("--server=")) return "--server";
	}
	return null;
}

export class SessionSwitcher {
	constructor(private readonly deps: SessionSwitcherDeps) {}

	async switchTerminalToWeb(leaf: WorkspaceLeaf, terminalView: TerminalSwitchTarget): Promise<boolean> {
		let generation: OpenCodeCliGeneration;
		try {
			generation = await this.deps.checkCliGeneration();
		} catch (error) {
			this.deps.notice(
				error instanceof Error
					? `Unable to verify OpenCode version: ${error.message}`
					: "Unable to verify OpenCode version before switching to web UI."
			);
			return false;
		}
		if (generation !== "v2") {
			this.deps.notice("Web UI switching requires OpenCode v2.6+.");
			return false;
		}

		const launchedArgs = terminalView.getLastLaunchArgs();
		const effectiveArgs = launchedArgs.length > 0
			? launchedArgs
			: splitArgsString(this.deps.getConfiguredNewSessionArgs());
		const blockedFlag = hasStandaloneOrExternalServerArg(effectiveArgs);
		if (blockedFlag) {
			this.deps.notice(
				blockedFlag === "--standalone"
					? "Cannot switch a --standalone terminal session to the shared web UI."
					: "Cannot switch a terminal launched with --server to the shared web UI."
			);
			return false;
		}

		const serviceResult = await this.deps.discoverService();
		if (serviceResult.status === "unsupported") {
			this.deps.notice("Web UI requires OpenCode v2.6+ (Rune).");
			return false;
		}
		if (serviceResult.status !== "ready") {
			this.deps.notice("OpenCode background service is not running. Start it in settings or open the web UI to start it before switching.");
			return false;
		}

		const currentSession = await terminalView.getCurrentSession();
		await leaf.setViewState({
			type: this.deps.webViewType,
			active: true,
			state: {
				sessionId: currentSession?.id ?? null,
				directory: currentSession?.directory ?? null,
			},
		});
		return true;
	}

	async switchWebToTerminal(leaf: WorkspaceLeaf, webView: WebSwitchTarget): Promise<boolean> {
		const sessionId = await webView.getCurrentSessionId();
		if (sessionId) {
			const directory = (await this.deps.resolveSessionDirectory(sessionId))
				|| this.deps.getDefaultWorkingDirectory();
			this.deps.seedTerminalSession({ id: sessionId, directory });
		} else {
			this.deps.seedTerminalSession(null);
		}
		await leaf.setViewState({
			type: this.deps.terminalViewType,
			active: true,
		});
		return true;
	}
}
