import * as path from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { browser, expect } from "@wdio/globals";

describe("Terminal graphics and native mouse", () => {
	it("[issue #83] decodes SIXEL and delivers native clicks to Skills and other pickers", async function () {
		this.timeout(60_000);
		const artifacts = path.resolve(`test-results/obsidian/${process.platform === "win32" ? "windows" : process.platform}-protocols`);
		mkdirSync(artifacts, { recursive: true });
		const environment = await browser.executeObsidian(({ obsidian }) => ({
			obsidian: obsidian.apiVersion, userAgent: navigator.userAgent,
			node: (window as any).process.version,
			plugin: (window as any).app.plugins.plugins.opencode.manifest.version,
		}));
		writeFileSync(path.join(artifacts, "environment.json"), JSON.stringify({
			...environment, platform: process.platform, osRelease: release(), runnerNode: process.version,
			peer: "windows-protocol-stub.cjs (not OpenCode)",
		}, null, 2));
		await browser.execute(async (executable: string) => {
			const plugin = (window as any).app.plugins.plugins.opencode;
			await plugin.viewCoordinator.closeTerminal();
			plugin.settings.opencodePath = executable;
			plugin.settings.environmentVariables = {};
			plugin.settings.newSessionArgs = "";
			await plugin.activateTerminalView();
		}, path.resolve(`test/fixtures/windows-protocol-stub.${process.platform === "win32" ? "cmd" : "cjs"}`));
		try {
			await browser.waitUntil(() => browser.execute(() => {
				const buffer = (window as any).app.workspace.getLeavesOfType("opencode-terminal")[0]?.view.terminal?.buffer.active;
				return buffer && Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true)).join("\n").includes("PROTOCOL_READY");
			}), { timeout: 20_000 });
			const capture = await browser.execute(() => {
				const t = (window as any).app.workspace.getLeavesOfType("opencode-terminal")[0].view.terminal;
				const b = t.buffer.active;
				return { version: 1, cols: t.cols, rows: t.rows, buffer: b.type, baseY: b.baseY,
					viewportY: b.viewportY, cursorX: b.cursorX, cursorY: b.cursorY, mouseTrackingMode: t.modes.mouseTrackingMode,
					lines: Array.from({ length: b.length }, (_, i) => { const line = b.getLine(i); return {
						text: line.translateToString(false), isWrapped: line.isWrapped,
						cells: Array.from({ length: line.length }, (_, j) => { const c = line.getCell(j); return [c.getChars(), c.getWidth()]; }),
					}; }),
				};
			});
			writeFileSync(path.join(artifacts, "skills-buffer.json"), JSON.stringify(capture, null, 2));
			await browser.saveScreenshot(path.join(artifacts, "sixel-and-skills.png"));
			const negotiationText = capture.lines.map(line => line.text.trimEnd()).join("");
			const negotiation = JSON.parse(/NEGOTIATED:(\{[^}]+\})/.exec(negotiationText)?.[1] ?? "null");
			writeFileSync(path.join(artifacts, "negotiation.json"), JSON.stringify(negotiation, null, 2));
			expect(negotiation?.sixel).toBe(true);
			for (const dimension of ["window", "cell"]) {
				expect(negotiation?.[dimension]).toHaveLength(2);
				for (const pixels of negotiation[dimension]) expect(pixels).toBeGreaterThan(0);
			}
			const image = await browser.execute(() => {
				const v = (window as any).app.workspace.getLeavesOfType("opencode-terminal")[0].view;
				for (let y = 0; y < v.terminal.buffer.active.length; y++) for (let x = 0; x < v.terminal.cols; x++) {
					const image = v.imageAddon.getImageAtBufferCell(x, y);
					if (image) {
						const canvas = document.createElement("canvas");
						canvas.width = image.width; canvas.height = image.height;
						const context = canvas.getContext("2d")!;
						context.drawImage(image, 0, 0);
						const pixels = context.getImageData(0, 0, image.width, image.height).data;
						let mismatches = 0;
						for (let row = 0; row < 16; row++) for (let column = 0; column < 32; column++) {
							const percent = Math.round(row * 100 / 15);
							const expected = [Math.round((100 - percent) * 255 / 100), 0, Math.round(percent * 255 / 100), 255];
							const offset = (row * image.width + column) * 4;
							if (expected.some((value, channel) => pixels[offset + channel] !== value)) mismatches++;
						}
						return { width: image.width, height: image.height, checkedPixels: 512, mismatches };
					}
				}
				return null;
			});
			writeFileSync(path.join(artifacts, "image-fidelity.json"), JSON.stringify(image, null, 2));
			expect(image).toEqual({ width: 32, height: 16, checkedPixels: 512, mismatches: 0 });
			expect(capture.mouseTrackingMode).not.toBe("none");
			const clicks: string[] = [];
			for (const title of ["Skills", "Select model", "Sessions"]) {
				const point = await browser.execute(() => {
					const t = (window as any).app.workspace.getLeavesOfType("opencode-terminal")[0].view.terminal;
					const rect = t.element.querySelector(".xterm-screen").getBoundingClientRect();
					return { x: Math.round(rect.left + rect.width / t.cols * 5), y: Math.round(rect.top + rect.height / t.rows * 4.5) };
				});
				await browser.action("pointer").move(point).down().up().perform();
				await browser.waitUntil(() => browser.execute((expected: string) => {
					const b = (window as any).app.workspace.getLeavesOfType("opencode-terminal")[0].view.terminal.buffer.active;
					return Array.from({ length: b.length }, (_, i) => b.getLine(i)?.translateToString(true)).join("\n").includes(expected);
				}, `CLICKED:${title}:beta`), { timeout: 3000, timeoutMsg: `Native click did not select beta in ${title}` });
				clicks.push(`CLICKED:${title}:beta`);
				writeFileSync(path.join(artifacts, "clicks.json"), JSON.stringify(clicks, null, 2));
				await browser.saveScreenshot(path.join(artifacts, `${title.replace(/ /g, "-").toLowerCase()}-clicked.png`));
				await browser.keys("n");
			}
		} finally {
			await browser.execute(async () => { await (window as any).app.plugins.plugins.opencode.viewCoordinator.closeTerminal(); });
		}
	});
});
