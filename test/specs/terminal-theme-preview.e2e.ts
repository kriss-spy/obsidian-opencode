import * as path from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { browser, expect } from "@wdio/globals";

describe("terminal theme preview", () => {
	it("forwards held arrows and paints the captured frame only when complete", async () => {
		const directory = mkdtempSync(path.join(tmpdir(), "opencode-theme-"));
		const partial = path.join(directory, "partial");
		const stub = path.resolve(`test/fixtures/opencode-stub${process.platform === "win32" ? ".cmd" : ""}`);
		try {
			await browser.execute(async (stub: string, fixture: string, partial: string) => {
				const plugin = (window as any).app.plugins.plugins.opencode;
				plugin.settings.opencodePath = stub;
				plugin.settings.newSessionArgs = "";
				plugin.settings.environmentVariables = {
					OPENCODE_TEST_THEME_OUTPUT: fixture, OPENCODE_TEST_THEME_PARTIAL: partial,
				};
				await plugin.activateTerminalView();
			}, stub, path.resolve("test/fixtures/real-theme-preview-output.json"), partial);
			await browser.waitUntil(() => browser.execute(() => {
				const v = (window as any).app.workspace.getLeavesOfType("opencode-terminal")[0]?.view;
				return v?.startupInput?.ready;
			}));
			await browser.execute(async () => {
				const view = (window as any).app.workspace.getLeavesOfType("opencode-terminal")[0].view;
				const t = (window as any).app.workspace.getLeavesOfType("opencode-terminal")[0].view.terminal;
				const state = { synchronized: false, partialRenders: 0, completed: 0, navigationWrites: 0, writesDuringRepeat: 0, frameWrites: [] as Array<{ begin: boolean; end: boolean; at: number }>, disposed: [] as any[] };
				(window as any).__themeReplay = state;
				state.disposed.push(t.parser.registerCsiHandler({ prefix: "?", final: "h" }, (p: number[]) => {
					if (p.includes(2026)) state.synchronized = true;
					return false;
				}), t.parser.registerCsiHandler({ prefix: "?", final: "l" }, (p: number[]) => {
					if (p.includes(2026)) { state.synchronized = false; state.completed++; }
					return false;
				}), t.onRender(() => { if (state.synchronized) state.partialRenders++; }));
				const started = performance.now();
				const terminalWrite = t.write.bind(t);
				t.write = (data: string | Uint8Array, callback?: () => void) => {
					const text = typeof data === "string" ? data : new TextDecoder().decode(data);
					const begin = text.includes("\x1b[?2026h"), end = text.includes("\x1b[?2026l");
					if (begin || end) state.frameWrites.push({ begin, end, at: performance.now() - started });
					terminalWrite(data, callback);
				};
				state.disposed.push({ dispose: () => { t.write = terminalWrite; } });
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
				// Start the frame only after the independent navigation check.
				t.input("replay-frame", true);
			});
			await browser.waitUntil(async () => existsSync(partial));
			await browser.waitUntil(() => browser.execute(() => (window as any).__themeReplay.completed > 0));
			const result = await browser.execute(() => {
				const state = (window as any).__themeReplay;
				state.disposed.forEach((handler: any) => handler.dispose());
				delete (window as any).__themeReplay;
				return { partialRenders: state.partialRenders, completed: state.completed, navigationWrites: state.writesDuringRepeat, frameWrites: state.frameWrites };
			});
			const peer = JSON.parse(readFileSync(partial, "utf8"));
			mkdirSync("test-results/theme-preview", { recursive: true });
			writeFileSync("test-results/theme-preview/replay.json", JSON.stringify({ result, peer }, null, 2));
			expect(peer.completedAt - peer.firstChunkAt).toBeLessThan(1000);
			expect(result.frameWrites).toHaveLength(1);
			expect(result.frameWrites[0]).toMatchObject({ begin: true, end: true });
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
