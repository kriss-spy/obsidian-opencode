import * as http from "node:http";
import * as path from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { browser, expect } from "@wdio/globals";

interface StubRuneBridgeServer {
	url: string;
	password: string;
	close: () => Promise<void>;
}

async function startStubRuneWithBridgePage(vaultDir: string): Promise<StubRuneBridgeServer> {
	const password = "rune-gui-plugin-e2e-password";
	const expectedAuth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64");
	const server = http.createServer((req, res) => {
		const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
		if (reqUrl.pathname === "/api/location/reload" && req.method === "POST") {
			res.writeHead(204);
			res.end();
			return;
		}
		if (reqUrl.pathname === "/api/session" && req.method === "GET") {
			if (req.headers.authorization !== expectedAuth) {
				res.writeHead(401);
				res.end("Unauthorized");
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({
				data: [{
					id: "ses_gui_e2e",
					title: "GUI Plugin Session",
					projectID: "proj-gui",
					location: { directory: vaultDir },
					time: { created: 1_700_000_000_000, updated: 1_700_000_005_000 },
				}],
				cursor: {},
			}));
			return;
		}
		res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
		res.end(`<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <link rel="modulepreload" href="boot.js">
  <link rel="preload" href="app_bg.wasm" as="fetch">
  <title>OpenCode Rune GUI Bridge Stub</title>
</head>
<body>
  <div id="status">RUNE_GUI_STUB_READY</div>
  <script>
    if (location.hash.includes('token=')) {
      history.replaceState(null, '', location.pathname + location.search);
    }
    window.__draftText = "Initial prompt text";
    window.__attachedFiles = [];
    window.__attachedQuotes = [];
    window.__startBridgeClient = function(port, token) {
      const base = "http://127.0.0.1:" + String(port);
      const headers = { "X-Obsidian-Token": token, "Content-Type": "application/json" };
      window.__sendOpenLink = (href) => fetch(base + "/event", {
        method: "POST",
        headers,
        body: JSON.stringify({ type: "open-link", href, sessionId: "ses_gui_e2e" }),
      });
      (async () => {
        await fetch(base + "/event", {
          method: "POST",
          headers,
          body: JSON.stringify({ type: "ready", pluginVersion: "1.0.0", sessionId: "ses_gui_e2e" }),
        });
        while (!window.__stopBridgeClient) {
          try {
            const res = await fetch(base + "/poll", { headers: { "X-Obsidian-Token": token } });
            if (!res.ok) break;
            const data = await res.json();
            for (const cmd of (data.commands || [])) {
              if (cmd.type === "get-draft") {
                await fetch(base + "/result", {
                  method: "POST",
                  headers,
                  body: JSON.stringify({
                    id: cmd.id,
                    ok: true,
                    data: { text: window.__draftText, sessionId: "ses_gui_e2e", directory: ${JSON.stringify(vaultDir)}, isEmpty: false },
                  }),
                });
              } else if (cmd.type === "set-draft") {
                window.__draftText = cmd.payload.text;
                await fetch(base + "/result", {
                  method: "POST",
                  headers,
                  body: JSON.stringify({
                    id: cmd.id,
                    ok: true,
                    data: { text: window.__draftText, matched: true, sessionId: "ses_gui_e2e" },
                  }),
                });
              } else if (cmd.type === "attach-file") {
                window.__attachedFiles.push(cmd.payload);
                await fetch(base + "/result", {
                  method: "POST",
                  headers,
                  body: JSON.stringify({
                    id: cmd.id,
                    ok: true,
                    data: { attachmentId: "att-" + String(window.__attachedFiles.length) },
                  }),
                });
              } else if (cmd.type === "attach-quote") {
                window.__attachedQuotes.push(cmd.payload);
                await fetch(base + "/result", {
                  method: "POST",
                  headers,
                  body: JSON.stringify({
                    id: cmd.id,
                    ok: true,
                    data: { attached: true },
                  }),
                });
              }
            }
          } catch (_) {
            break;
          }
        }
      })();
    };
  </script>
</body>
</html>`);
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Stub server failed to bind");
	return {
		url: `http://127.0.0.1:${address.port}`,
		password,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

describe("[issue #102 #80] Rune GUI plugin bridge inside sandboxed Electron webview", function () {
	it("registers plugin, opens Markdown links via CORS bridge, attaches active lines, and round-trips Obsidian drafts", async function () {
		const stub = path.resolve(`test/fixtures/opencode-stub${process.platform === "win32" ? ".cmd" : ""}`);
		const stateRoot = mkdtempSync(path.join(tmpdir(), "obsidian-rune-gui-e2e-"));
		const stateDir = path.join(stateRoot, "opencode");
		mkdirSync(stateDir, { recursive: true });
		const serviceFile = path.join(stateDir, "service.json");

		const vaultPath: string = await browser.execute(() => (window as any).app.vault.adapter.basePath);
		const server = await startStubRuneWithBridgePage(vaultPath);
		writeFileSync(
			serviceFile,
			JSON.stringify({ version: "2.7.0", url: server.url, pid: process.pid, password: server.password }),
			"utf8"
		);

		const previousSettings = await browser.execute(() => {
			const settings = (window as any).app.plugins.plugins.opencode.settings;
			return { ...settings, environmentVariables: { ...settings.environmentVariables } };
		});

		try {
			const bridgeInfo = await browser.execute(async (stubPath: string, xdgStateHome: string) => {
				const plugin = (window as any).app.plugins.plugins.opencode;
				await plugin.viewCoordinator.closeTerminal();
				await plugin.viewCoordinator.closeWebView();
				plugin.settings.opencodePath = stubPath;
				plugin.settings.environmentVariables = { XDG_STATE_HOME: xdgStateHome, OBSIDIAN_OPENCODE_V2: "1" };
				plugin.settings.enableRuneGuiPlugin = true;
				await plugin.saveSettings();
				await plugin.syncRuneGuiPluginState();
				await plugin.activateWebView({ sessionId: "ses_gui_e2e", directory: plugin.vaultRoot });
				const bridge = plugin.getRuneGuiBridge();
				return { port: bridge?.getPort() ?? 0, token: bridge?.getToken() ?? "" };
			}, stub, stateRoot);

			expect(bridgeInfo.port).toBeGreaterThan(0);
			expect(bridgeInfo.token.length).toBeGreaterThan(16);

			const opencodeConfigPath = path.join(vaultPath, ".opencode", "opencode.json");
			expect(existsSync(opencodeConfigPath)).toBe(true);
			const config = JSON.parse(readFileSync(opencodeConfigPath, "utf8")) as {
				plugins: Array<{ package: string; options: { bridgePort: number; token: string } }>;
			};
			expect(config.plugins[0].options.bridgePort).toBe(bridgeInfo.port);

			// Wait for the sandboxed webview guest to finish loading, then start the guest-side CORS bridge client.
			await browser.waitUntil(async () => browser.execute(async () => {
				const guest = document.querySelector("webview.opencode-web-guest") as any;
				if (!guest) return false;
				try {
					return (await guest.executeJavaScript("typeof window.__startBridgeClient === 'function'")) === true;
				} catch {
					return false;
				}
			}), { timeout: 15_000, timeoutMsg: "Sandboxed webview did not finish loading" });

			await browser.execute(async (serialized: string) => {
				const { port, token } = JSON.parse(serialized) as { port: number; token: string };
				const guest = document.querySelector("webview.opencode-web-guest") as any;
				await guest.executeJavaScript(`window.__startBridgeClient(${port}, ${JSON.stringify(token)})`);
			}, JSON.stringify(bridgeInfo));

			await browser.waitUntil(() => browser.execute(() => (
				(window as any).app.plugins.plugins.opencode.getRuneGuiBridgeStatus().status === "connected"
			)), { timeout: 10_000, timeoutMsg: "Sandboxed webview CORS bridge did not connect" });

			// 1. Open Markdown link from inside webview -> opens Smoke.md in Obsidian at line 2.
			await browser.execute(async () => {
				const guest = document.querySelector("webview.opencode-web-guest") as any;
				await guest.executeJavaScript(`window.__sendOpenLink("Smoke.md:2:1")`);
			});
			await browser.waitUntil(() => browser.execute(() => (
				(window as any).app.workspace.getActiveFile()?.path === "Smoke.md"
			)), { timeout: 10_000, timeoutMsg: "Clicking Markdown link via bridge did not open Smoke.md" });

			// 2. Active line reference -> attaches natively via Composer.AttachFile over the bridge.
			await browser.execute(() => {
				const view = (window as any).app.workspace.activeEditor;
				view?.editor?.setCursor({ line: 0, ch: 0 });
			});
			await browser.executeObsidianCommand("opencode:reference-active-line");
			await browser.waitUntil(async () => browser.execute(async () => {
				const guest = document.querySelector("webview.opencode-web-guest") as any;
				const attached = await guest.executeJavaScript("window.__attachedFiles");
				return Array.isArray(attached) && attached.length === 1;
			}), { timeout: 10_000, timeoutMsg: "Active line reference did not arrive as native attach-file" });
			const attached = await browser.execute(async () => {
				const guest = document.querySelector("webview.opencode-web-guest") as any;
				return guest.executeJavaScript("window.__attachedFiles");
			});
			expect(attached[0]).toMatchObject({ path: "Smoke.md", startLine: 1, stopLine: 1 });

			// 2b. Partial-line selection -> attaches exact selected text as a native quote card.
			await browser.execute(async () => {
				const app = (window as any).app;
				const smoke = app.vault.getFileByPath("Smoke.md");
				if (smoke) {
					await app.workspace.getLeaf(false).openFile(smoke, { active: true });
				}
				const view = app.workspace.activeEditor;
				const editor = view?.editor;
				const firstLine = editor?.getLine(0) ?? "";
				const split = Math.max(1, Math.floor(firstLine.length / 2));
				editor?.setSelection({ line: 0, ch: 0 }, { line: 0, ch: split });
			});
			await browser.executeObsidianCommand("opencode:reference-active-line");
			await browser.waitUntil(async () => browser.execute(async () => {
				const guest = document.querySelector("webview.opencode-web-guest") as any;
				const quotes = await guest.executeJavaScript("window.__attachedQuotes");
				return Array.isArray(quotes) && quotes.length === 1;
			}), { timeout: 10_000, timeoutMsg: "Partial-line selection did not arrive as native attach-quote" });
			const attachedQuotes = await browser.execute(async () => {
				const guest = document.querySelector("webview.opencode-web-guest") as any;
				return guest.executeJavaScript("window.__attachedQuotes");
			});
			expect(attachedQuotes[0]).toMatchObject({
				label: "Smoke.md:1",
				source: "Smoke.md:1",
			});
			expect(String(attachedQuotes[0].text).length).toBeGreaterThan(0);

			// 3. Edit composer draft in Obsidian (#80) -> resolves [[Smoke]] -> returns to Rune composer.
			await browser.executeObsidianCommand("opencode:edit-draft-in-obsidian");
			await browser.waitUntil(() => browser.execute(() => {
				const pathName = (window as any).app.workspace.getActiveFile()?.path ?? "";
				return pathName.startsWith("OpenCode draft ") && pathName.endsWith(".md");
			}), { timeout: 10_000, timeoutMsg: "Temporary draft note did not open" });

			const draftPath: string = await browser.execute(() => (window as any).app.workspace.getActiveFile().path);
			await browser.execute(() => {
				const editor = (window as any).app.workspace.activeEditor?.editor;
				editor.setValue("Updated draft referencing [[Smoke]].");
			});

			await browser.executeObsidianCommand("opencode:return-draft");
			await browser.waitUntil(async () => browser.execute(async () => {
				const guest = document.querySelector("webview.opencode-web-guest") as any;
				return (await guest.executeJavaScript("window.__draftText")) === "Updated draft referencing @Smoke.md.";
			}), { timeout: 10_000, timeoutMsg: "Returned draft did not reach Rune composer" });

			// Temporary draft note should be cleaned up after confirmed return.
			expect(await browser.execute((p: string) => Boolean((window as any).app.vault.getAbstractFileByPath(p)), draftPath)).toBe(false);

			// 4. Disabling cleans up .opencode/opencode.json and stops bridge.
			await browser.execute(async () => {
				const guest = document.querySelector("webview.opencode-web-guest") as any;
				await guest?.executeJavaScript("window.__stopBridgeClient = true");
				const plugin = (window as any).app.plugins.plugins.opencode;
				plugin.settings.enableRuneGuiPlugin = false;
				await plugin.saveSettings();
				await plugin.syncRuneGuiPluginState();
			});
			expect(existsSync(opencodeConfigPath)).toBe(false);
		} finally {
			await browser.execute(async (serialized: string) => {
				const plugin = (window as any).app.plugins.plugins.opencode;
				await plugin.viewCoordinator.closeWebView();
				plugin.settings = JSON.parse(serialized);
				await plugin.saveSettings();
				await plugin.syncRuneGuiPluginState();
			}, JSON.stringify(previousSettings));
			await server.close();
			rmSync(stateRoot, { recursive: true, force: true });
		}
	});
});
