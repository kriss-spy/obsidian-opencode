import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { browser, expect } from "@wdio/globals";
import { resolveOpencodeExecutable } from "../../src/utils/opencodeExecutable";
import { startRealWebService } from "../helpers/realWebService";
import { captureTerminalBuffer } from "../../scripts/capture-terminal-fixture.mjs";

const artifacts = path.resolve("test-results/obsidian/real-web-ui");

async function closeSurfaces(): Promise<void> {
	await browser.execute(async () => {
		const app = (window as any).app, plugin = app.plugins.plugins.opencode;
		const terminals = app.workspace.getLeavesOfType("opencode-terminal").map((leaf: any) => leaf.view);
		await plugin.viewCoordinator.closeWebView();
		await plugin.viewCoordinator.closeTerminal();
		await Promise.all(terminals.map((view: any) => view.lifecycle.enqueue(() => {})));
	});
}

async function webSnapshot() {
	return browser.execute(async () => {
		const leaf = (window as any).app.workspace.getLeavesOfType("opencode-web")[0];
		const view = leaf?.view, guest = view?.guest;
		let page: { canvas: boolean; prompt: boolean; text: string } | null = null;
		let url = "";
		if (guest) {
			try {
				url = guest.getURL().replace(/#.*/, "");
				page = await guest.executeJavaScript(`({
					canvas: !!document.querySelector('canvas')?.width,
					prompt: !!document.querySelector('[role="form"][aria-label="Prompt"]'),
					text: document.body.innerText.slice(0, 12000)
				})`);
			} catch { /* Guest can be between documents during boot. */ }
		}
		return {
			leafId: leaf?.id, sessionId: view ? await view.getCurrentSessionId() : null,
			status: view?.rootContainer?.innerText ?? "", url, page,
			serviceVersion: view?.activeService?.version ?? null,
			notices: Array.from(document.querySelectorAll(".notice"), notice => notice.textContent),
		};
	});
}

async function waitForRune(sessionId: string): Promise<void> {
	try {
		await browser.waitUntil(async () => {
			const snapshot = await webSnapshot();
			return snapshot.page?.canvas === true && snapshot.page.prompt && snapshot.sessionId === sessionId;
		}, { timeout: 45_000, timeoutMsg: "Real Rune WASM did not render the requested session and prompt" });
	} catch (error) {
		throw new Error(`${String(error)}\n${JSON.stringify(await webSnapshot())}`);
	}
}

describe("Real OpenCode Rune web UI", function () {
	let service: Awaited<ReturnType<typeof startRealWebService>>;
	let sessionId: string;
	let previous: any;
	const startedAt = new Date().toISOString();
	const results: { test: string; status: string }[] = [];

	before(async function () {
		this.timeout(60_000);
		mkdirSync(artifacts, { recursive: true });
		rmSync(path.join(artifacts, "results.json"), { force: true });
		const executable = resolveOpencodeExecutable(process.env.OPENCODE_REAL_EXECUTABLE ?? "opencode");
		const vault: string = await browser.execute(() => (window as any).app.vault.adapter.basePath);
		service = await startRealWebService(executable, vault);
		sessionId = await service.createSession("Windows Rune real switching");
		previous = await browser.execute(() => {
			const settings = (window as any).app.plugins.plugins.opencode.settings;
			return { ...settings, environmentVariables: { ...settings.environmentVariables } };
		});
		await closeSurfaces();
		await browser.execute(async (opencodePath: string, environment: Record<string, string>) => {
			const plugin = (window as any).app.plugins.plugins.opencode;
			Object.assign(plugin.settings, { opencodePath, environmentVariables: environment, newSessionArgs: "", defaultWorkingDirectory: "", defaultView: "web" });
			plugin.sessionArgs = null;
			await plugin.saveSettings();
		}, executable, service.environment);
	});

	afterEach(async function () {
		const test = this.currentTest!;
		results.push({ test: test.title, status: test.state ?? "unknown" });
		const name = `case-${results.length}`;
		writeFileSync(path.join(artifacts, `${name}.json`), JSON.stringify(await webSnapshot(), null, 2));
		await browser.saveScreenshot(path.join(artifacts, `${name}.png`));
		const buffer = await browser.execute((capture: string) => {
			const terminal = (window as any).app.workspace.getLeavesOfType("opencode-terminal")[0]?.view.terminal;
			return terminal ? new Function(`return (${capture})(arguments[0])`)(terminal) : null;
		}, captureTerminalBuffer.toString());
		if (buffer) writeFileSync(path.join(artifacts, `${name}-buffer.json`), JSON.stringify(buffer, null, 2));
		await closeSurfaces();
	});

	after(async function () {
		this.timeout(30_000);
		try {
			await closeSurfaces();
			if (previous) await browser.execute(async (settings: any) => {
				const plugin = (window as any).app.plugins.plugins.opencode;
				plugin.settings = settings;
				await plugin.saveSettings();
			}, previous);
		} finally {
			await service?.stop();
			writeFileSync(path.join(artifacts, "results.json"), JSON.stringify({
				startedAt, completedAt: new Date().toISOString(),
				platform: process.platform, cliVersion: service?.cliVersion, serviceVersion: service?.version,
				commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
				app: await browser.executeObsidian(({ obsidian }) => ({ version: obsidian.apiVersion, userAgent: navigator.userAgent })),
				results, serviceStopped: true,
			}, null, 2));
		}
	});

	it("opens real Rune with the public command, reloads it, and reuses the loaded view", async function () {
		await browser.executeObsidianCommand("opencode:open-web-ui");
		await waitForRune(sessionId);
		expect((await webSnapshot()).serviceVersion).toBe(service.version);
		await browser.execute(() => {
			const guest = (window as any).app.workspace.getLeavesOfType("opencode-web")[0].view.guest;
			(window as any).__realRuneReloaded = false;
			guest.addEventListener("dom-ready", () => { (window as any).__realRuneReloaded = true; }, { once: true });
			guest.reload();
		});
		await browser.waitUntil(() => browser.execute(() => (window as any).__realRuneReloaded === true), {
			timeout: 30_000, timeoutMsg: "Real Rune did not finish reloading its document",
		});
		await waitForRune(sessionId);
		const leafId = String((await webSnapshot()).leafId);
		for (let index = 0; index < 3; index++) {
			await browser.executeObsidianCommand("opencode:open-web-ui");
			await waitForRune(sessionId);
			expect((await webSnapshot()).leafId).toBe(leafId);
		}
	});

	it("switches the same real session Web -> Terminal -> Web three times in place", async function () {
		await browser.executeObsidianCommand("opencode:open-web-ui");
		await waitForRune(sessionId);
		const leafId = String((await webSnapshot()).leafId);
		for (let index = 0; index < 3; index++) {
			await browser.executeObsidianCommand("opencode:switch-surface");
			await browser.waitUntil(() => browser.execute(async (id: string, expectedLeaf: string) => {
				const app = (window as any).app, leaf = app.workspace.getLeavesOfType("opencode-terminal")[0];
				return leaf?.id === expectedLeaf && (await leaf.view.getCurrentSession())?.id === id
					&& app.workspace.getLeavesOfType("opencode-web").length === 0;
			}, sessionId, leafId), { timeout: 30_000, timeoutMsg: "Real terminal did not resume the web session in the same leaf" });
			await browser.executeObsidianCommand("opencode:switch-surface");
			await waitForRune(sessionId);
			expect((await webSnapshot()).leafId).toBe(leafId);
		}
	});

	it("opens real Rune from a fresh sidebar terminal and preserves sidebar placement", async function () {
		await browser.executeObsidianCommand("opencode:open-terminal");
		await browser.waitUntil(() => browser.execute(() => {
			const view = (window as any).app.workspace.getLeavesOfType("opencode-terminal")[0]?.view;
			const buffer = view?.terminal?.buffer.active;
			return buffer && Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.translateToString(true) ?? "").join("\n").includes("Ask anything");
		}), { timeout: 30_000, timeoutMsg: "Real sidebar terminal did not render its prompt" });
		await browser.executeObsidianCommand("opencode:switch-surface");
		await waitForRune(sessionId);
		expect(await browser.execute(() => {
			const app = (window as any).app, leaf = app.workspace.getLeavesOfType("opencode-web")[0];
			return leaf.getRoot() === app.workspace.rightSplit && leaf.view.guest.getURL().includes("sidebar-closed=1");
		})).toBe(true);
	});
});
