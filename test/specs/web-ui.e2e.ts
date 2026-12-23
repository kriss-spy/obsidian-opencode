import * as http from "node:http";
import * as path from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { browser, expect } from "@wdio/globals";

interface StubRuneServer {
	url: string;
	password: string;
	close: () => Promise<void>;
}

async function startStubRuneServer(vaultDir: string): Promise<StubRuneServer> {
	const password = "stage1-e2e-stub-password";
	const expectedAuth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64");
	const server = http.createServer((req, res) => {
		const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
		if (reqUrl.pathname === "/api/session" && req.method === "GET") {
			if (req.headers.authorization !== expectedAuth) {
				res.writeHead(401);
				res.end("Unauthorized");
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({
				data: [{
					id: "ses_web_alpha",
					title: "Web Alpha",
					projectID: "proj-1",
					location: { directory: vaultDir },
					time: { created: 1_700_000_000_000, updated: 1_700_000_005_000 },
				}],
				cursor: {},
			}));
			return;
		}
		if (reqUrl.pathname.startsWith("/api/session/") && req.method === "GET") {
			if (req.headers.authorization !== expectedAuth) {
				res.writeHead(401);
				res.end("Unauthorized");
				return;
			}
			const sessionId = decodeURIComponent(reqUrl.pathname.slice("/api/session/".length));
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({
				data: {
					id: sessionId,
					title: `Session ${sessionId}`,
					projectID: "proj-1",
					location: { directory: vaultDir },
					time: { created: 1_700_000_000_000, updated: 1_700_000_005_000 },
				},
			}));
			return;
		}
		// Serve minimal Rune-like HTML (matching boot.js + app_bg.wasm markers and #token stripping).
		res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
		res.end(`<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <link rel="modulepreload" href="boot.js">
  <link rel="preload" href="app_bg.wasm" as="fetch">
  <title>OpenCode Stub</title>
</head>
<body>
  <div id="status">RUNE_STUB_READY</div>
  <button id="switch-beta" type="button">Switch Beta</button>
  <div role="form" aria-label="Prompt" style="width:400px;height:80px;margin-top:16px;">
    <textarea aria-label="Prompt" id="prompt-input" style="width:100%;height:60px;"></textarea>
  </div>
  <script>
    if (location.hash.includes('token=')) {
      history.replaceState(null, '', location.pathname + location.search);
    }
    document.getElementById('switch-beta').addEventListener('click', () => {
      const u = new URL(location.href);
      u.searchParams.set('session', 'ses_web_beta');
      history.pushState(null, '', u.pathname + u.search);
    });
  </script>
</body>
</html>`);
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Stub Rune server failed to bind");
	}
	return {
		url: `http://127.0.0.1:${address.port}`,
		password,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

describe("OpenCode Rune web UI and surface switching", function () {
	it("[smoke] opens web UI, tracks in-app session navigation, switches Web <-> Terminal in place, and guards --standalone", async function () {
		const stub = path.resolve(`test/fixtures/opencode-stub${process.platform === "win32" ? ".cmd" : ""}`);
		const stateRoot = mkdtempSync(path.join(tmpdir(), "obsidian-opencode-web-e2e-"));
		const stateDir = path.join(stateRoot, "opencode");
		mkdirSync(stateDir, { recursive: true });
		const serviceFile = path.join(stateDir, "service.json");

		const vaultPath: string = await browser.execute(() => (window as any).app.vault.adapter.basePath);
		const runeServer = await startStubRuneServer(vaultPath);
		const previousSettings = await browser.execute(() => {
			const settings = (window as any).app.plugins.plugins.opencode.settings;
			return { ...settings, environmentVariables: { ...settings.environmentVariables } };
		});

		try {
			// 1. Stopped service state shows inline recovery UI
			await browser.execute(async (stubPath: string, xdgStateHome: string) => {
				const plugin = (window as any).app.plugins.plugins.opencode;
				await plugin.viewCoordinator.closeTerminal();
				await plugin.viewCoordinator.closeWebView();
				plugin.settings.opencodePath = stubPath;
				plugin.settings.newSessionArgs = "";
				plugin.settings.environmentVariables = {
					OBSIDIAN_OPENCODE_V2: "1",
					XDG_STATE_HOME: xdgStateHome,
				};
				await plugin.saveSettings();
			}, stub, stateRoot);

			await browser.executeObsidianCommand("opencode:open-web-ui");
			await browser.waitUntil(() => browser.execute(() => {
				const status = document.querySelector(".opencode-web-status");
				return Boolean(status?.textContent?.includes("Start OpenCode service"));
			}), { timeoutMsg: "Stopped service recovery UI did not appear" });

			// 2. Write live service.json and reconnect -> sandboxed <webview> mounts in main tab
			writeFileSync(serviceFile, JSON.stringify({
				id: "stub-svc",
				version: "2.6.7",
				url: runeServer.url,
				pid: process.pid,
				password: runeServer.password,
			}));

			await browser.execute(async () => {
				await (window as any).app.plugins.plugins.opencode.reconnectWebViews();
			});

			await browser.waitUntil(() => browser.execute(async () => {
				const leaf = (window as any).app.workspace.getLeavesOfType("opencode-web")[0];
				const guest = leaf?.view?.containerEl?.querySelector("webview");
				if (!guest) return false;
				try {
					const text = await guest.executeJavaScript("document.getElementById('status')?.textContent ?? ''");
					return text === "RUNE_STUB_READY";
				} catch {
					return false;
				}
			}), { timeout: 15_000, timeoutMsg: "Sandboxed Rune stub webview did not load" });

			const initialWebState = await browser.execute(async () => {
				const leaf = (window as any).app.workspace.getLeavesOfType("opencode-web")[0];
				const guest = leaf.view.containerEl.querySelector("webview");
				return {
					webpreferences: guest.getAttribute("webpreferences"),
					partition: guest.getAttribute("partition"),
					url: guest.getURL(),
					session: await leaf.view.getCurrentSession(),
					isMainTab: leaf.getRoot() === (window as any).app.workspace.rootSplit,
				};
			});
			expect(initialWebState.webpreferences).toBe("contextIsolation=yes,sandbox=yes,nodeIntegration=no,webSecurity=yes");
			expect(initialWebState.partition).toMatch(/^persist:obsidian-opencode-/);
			expect(initialWebState.url).not.toContain("#token=");
			expect(initialWebState.session?.id).toBe("ses_web_alpha");
			expect(initialWebState.isMainTab).toBe(true);

			// 3. In-app session navigation updates tracked session ID via did-navigate-in-page
			await browser.execute(async () => {
				const leaf = (window as any).app.workspace.getLeavesOfType("opencode-web")[0];
				const guest = leaf.view.containerEl.querySelector("webview");
				await guest.executeJavaScript("document.getElementById('switch-beta').click()");
			});
			await browser.waitUntil(() => browser.execute(async () => {
				const leaf = (window as any).app.workspace.getLeavesOfType("opencode-web")[0];
				return (await leaf.view.getCurrentSessionId()) === "ses_web_beta";
			}), { timeoutMsg: "did-navigate-in-page did not update tracked session ID" });

			// 3.5. Add active line or selection inserts directly into the Rune web UI composer
			await browser.execute(async () => {
				const app = (window as any).app;
				const file = app.vault.getAbstractFileByPath("Smoke.md");
				const leaf = app.workspace.getLeaf("tab");
				await leaf.openFile(file);
				leaf.view.editor.setCursor({ line: 0, ch: 0 });
				leaf.view.editor.focus();
			});
			await browser.executeObsidianCommand("opencode:reference-active-line");
			await browser.waitUntil(() => browser.execute(async () => {
				const leaf = (window as any).app.workspace.getLeavesOfType("opencode-web")[0];
				const guest = leaf?.view?.containerEl?.querySelector("webview");
				if (!guest) return false;
				try {
					const val = await guest.executeJavaScript("document.getElementById('prompt-input')?.value ?? ''");
					return String(val).includes("@Smoke.md#1");
				} catch {
					return false;
				}
			}), { timeout: 10_000, timeoutMsg: "Active line reference was not inserted directly into web UI composer" });

			// 4. Switch Web UI -> Terminal in place (replaces leaf & resumes ses_web_beta)
			await browser.executeObsidianCommand("opencode:switch-surface");
			await browser.waitUntil(() => browser.execute(() => {
				const webCount = (window as any).app.workspace.getLeavesOfType("opencode-web").length;
				const termLeaf = (window as any).app.workspace.getLeavesOfType("opencode-terminal")[0];
				if (webCount !== 0 || !termLeaf) return false;
				const terminal = termLeaf.view.terminal;
				if (!terminal) return false;
				const lines = Array.from({ length: terminal.buffer.active.length }, (_, i) =>
					terminal.buffer.active.getLine(i)?.translateToString(true) ?? ""
				).join("\n");
				return lines.includes('"-s","ses_web_beta"');
			}), { timeout: 15_000, timeoutMsg: "Web -> Terminal switch did not resume ses_web_beta in place" });

			// 5. --standalone guard blocks Terminal -> Web UI without closing terminal
			await browser.execute(async () => {
				const plugin = (window as any).app.plugins.plugins.opencode;
				await plugin.viewCoordinator.closeTerminal();
				plugin.settings.newSessionArgs = "--standalone";
				await plugin.saveSettings();
				await plugin.activateTerminalView();
			});
			await browser.waitUntil(() => browser.execute(() => {
				const view = (window as any).app.workspace.getLeavesOfType("opencode-terminal")[0]?.view;
				if (!view?.terminal) return false;
				const args = typeof view.getLastLaunchArgs === "function" ? view.getLastLaunchArgs() : [];
				if (!args.includes("--standalone")) return false;
				const joined = Array.from({ length: view.terminal.buffer.active.length }, (_, i) =>
					view.terminal.buffer.active.getLine(i)?.translateToString(true) ?? ""
				).join("");
				return joined.includes('"--standalone"');
			}), { timeout: 10_000, timeoutMsg: "Standalone terminal did not launch with --standalone" });

			await browser.executeObsidianCommand("opencode:switch-surface");
			await browser.pause(400);
			const afterStandaloneGuard = await browser.execute(() => ({
				terminalCount: (window as any).app.workspace.getLeavesOfType("opencode-terminal").length,
				webCount: (window as any).app.workspace.getLeavesOfType("opencode-web").length,
			}));
			expect(afterStandaloneGuard).toEqual({ terminalCount: 1, webCount: 0 });

			// 6. Normal sidebar terminal -> Web UI preserves sidebar placement with sidebar-closed=1
			await browser.execute(async () => {
				const plugin = (window as any).app.plugins.plugins.opencode;
				await plugin.viewCoordinator.closeTerminal();
				plugin.settings.newSessionArgs = "";
				await plugin.saveSettings();
				await plugin.activateTerminalView();
			});
			await browser.waitUntil(() => browser.execute(() => {
				const termLeaf = (window as any).app.workspace.getLeavesOfType("opencode-terminal")[0];
				return Boolean(termLeaf?.view?.terminal);
			}), { timeout: 10_000 });

			await browser.executeObsidianCommand("opencode:switch-surface");
			await browser.waitUntil(() => browser.execute(() => {
				const webLeaf = (window as any).app.workspace.getLeavesOfType("opencode-web")[0];
				const guest = webLeaf?.view?.containerEl?.querySelector("webview");
				if (!guest) return false;
				const src = guest.getAttribute("src") || "";
				return src.includes("sidebar-closed=1");
			}), { timeout: 15_000, timeoutMsg: "Sidebar Terminal -> Web UI switch did not preserve sidebar with sidebar-closed=1" });

			// 7. Toggle sidebar collapses and re-expands the sidebar Web UI leaf without spawning a terminal
			await browser.executeObsidianCommand("opencode:toggle-terminal-sidebar");
			await browser.waitUntil(() => browser.execute(() => Boolean((window as any).app.workspace.rightSplit?.collapsed)));
			await browser.executeObsidianCommand("opencode:toggle-terminal-sidebar");
			await browser.waitUntil(() => browser.execute(() => !(window as any).app.workspace.rightSplit?.collapsed));
			const afterSidebarToggle = await browser.execute(() => ({
				webCount: (window as any).app.workspace.getLeavesOfType("opencode-web").length,
				terminalCount: (window as any).app.workspace.getLeavesOfType("opencode-terminal").length,
			}));
			expect(afterSidebarToggle).toEqual({ webCount: 1, terminalCount: 0 });
		} finally {
			await browser.execute(async (settings: typeof previousSettings) => {
				const plugin = (window as any).app.plugins.plugins.opencode;
				await plugin.viewCoordinator.closeWebView();
				await plugin.viewCoordinator.closeTerminal();
				plugin.settings = settings;
				await plugin.saveSettings();
			}, previousSettings);
			await runeServer.close();
			rmSync(stateRoot, { recursive: true, force: true });
		}
	});
});
