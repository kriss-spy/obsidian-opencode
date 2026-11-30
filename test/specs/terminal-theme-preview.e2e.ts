import * as path from "node:path";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { browser, expect } from "@wdio/globals";

describe("terminal theme preview", () => {
	it("forwards held arrows and paints the captured frame only when complete", async () => {
		const directory = mkdtempSync(path.join(tmpdir(), "opencode-theme-"));
		const release = path.join(directory, "release"), partial = path.join(directory, "partial");
		const stub = path.resolve(`test/fixtures/opencode-stub${process.platform === "win32" ? ".cmd" : ""}`);
		try {
			await browser.execute(async (stub: string, fixture: string, release: string, partial: string) => {
				const plugin = (window as any).app.plugins.plugins.opencode;
				plugin.settings.opencodePath = stub;
				plugin.settings.newSessionArgs = "";
				plugin.settings.environmentVariables = {
					OPENCODE_TEST_THEME_OUTPUT: fixture, OPENCODE_TEST_THEME_RELEASE: release, OPENCODE_TEST_THEME_PARTIAL: partial,
				};
				await plugin.activateTerminalView();
			}, stub, path.resolve("test/fixtures/real-theme-preview-output.json"), release, partial);
			await browser.waitUntil(() => browser.execute(() => {
				const v = (window as any).app.workspace.getLeavesOfType("opencode-terminal")[0]?.view;
				return v?.startupInput?.ready;
			}));
			await browser.execute(async () => {
				const view = (window as any).app.workspace.getLeavesOfType("opencode-terminal")[0].view;
				const t = (window as any).app.workspace.getLeavesOfType("opencode-terminal")[0].view.terminal;
				const state = { synchronized: false, partialRenders: 0, completed: 0, navigationWrites: 0, writesDuringRepeat: 0, disposed: [] as any[] };
				(window as any).__themeReplay = state;
				state.disposed.push(t.parser.registerCsiHandler({ prefix: "?", final: "h" }, (p: number[]) => {
					if (p.includes(2026)) state.synchronized = true;
					return false;
				}), t.parser.registerCsiHandler({ prefix: "?", final: "l" }, (p: number[]) => {
					if (p.includes(2026)) { state.synchronized = false; state.completed++; }
					return false;
				}), t.onRender(() => { if (state.synchronized) state.partialRenders++; }));
				const write = view.ptySession.writeStdin.bind(view.ptySession);
				view.ptySession.writeStdin = (data: string) => {
					if (data.includes("\x1b[B")) state.navigationWrites++;
					write(data);
				};
				state.disposed.push({ dispose: () => { view.ptySession.writeStdin = write; } });
				for (let i = 0; i < 20; i++) {
					t.input("\x1b[B", true);
					await new Promise(resolve => setTimeout(resolve, 30));
				}
				state.writesDuringRepeat = state.navigationWrites;
			});
			await browser.waitUntil(async () => existsSync(partial));
			// Keep the real transport boundary open across several display frames.
			await new Promise(resolve => setTimeout(resolve, 150));
			writeFileSync(release, "complete frame");
			await browser.waitUntil(() => browser.execute(() => (window as any).__themeReplay.completed > 0));
			const result = await browser.execute(() => {
				const state = (window as any).__themeReplay;
				state.disposed.forEach((handler: any) => handler.dispose());
				delete (window as any).__themeReplay;
				return { partialRenders: state.partialRenders, completed: state.completed, navigationWrites: state.writesDuringRepeat };
			});
			expect(result.navigationWrites).toBe(20);
			expect(result.completed).toBe(1);
			expect(result.partialRenders).toBe(0);
		} finally {
			await browser.execute(async () => {
				const state = (window as any).__themeReplay;
				state?.disposed.forEach((handler: any) => handler.dispose());
				delete (window as any).__themeReplay;
				await (window as any).app.plugins.plugins.opencode.viewCoordinator.closeTerminal();
			});
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
