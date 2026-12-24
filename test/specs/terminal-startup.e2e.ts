import * as path from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { browser, expect } from "@wdio/globals";

async function contents(): Promise<string> {
	return browser.execute(() => {
		const terminal = (window as any).app.workspace.getLeavesOfType("opencode-terminal")[0]?.view.terminal;
		return terminal ? Array.from({ length: terminal.buffer.active.length }, (_, row) =>
			terminal.buffer.active.getLine(row)?.translateToString(true)).join("\n") : "";
	});
}

describe("terminal startup input", () => {
	it("holds user input until the first frame while answering terminal probes", async () => {
		const directory = mkdtempSync(path.join(tmpdir(), "opencode-startup-"));
		const release = path.join(directory, "render");
		const stub = path.resolve(`test/fixtures/opencode-stub${process.platform === "win32" ? ".cmd" : ""}`);
		try {
			await browser.execute(async (stub: string, release: string) => {
				const plugin = (window as any).app.plugins.plugins.opencode;
				plugin.settings.opencodePath = stub;
				plugin.settings.newSessionArgs = "";
				plugin.settings.environmentVariables = { OPENCODE_TEST_STARTUP_RELEASE: release };
				await plugin.activateTerminalView();
			}, stub, release);
			await browser.waitUntil(async () => (await contents()).includes("STARTING"));
			await browser.execute(() => {
				const terminal = (window as any).app.workspace.getLeavesOfType("opencode-terminal")[0].view.terminal;
				terminal.input("startup-draft", true);
				terminal.input("\x1b[0n", false);
			});
			// This acknowledgement proves the peer drained earlier input too.
			// It avoids relying on an arbitrary sleep for the negative assertion.
			await browser.waitUntil(async () => (await contents()).includes("PROBE_ACK"));
			expect(await contents()).not.toContain("INPUT_BEFORE_FRAME");
			writeFileSync(release, "render now");
			await browser.waitUntil(async () => (await contents()).includes("RECEIVED:startup-draft"));
			expect(await contents()).toContain("READY");
		} finally {
			await browser.execute(async () => {
				await (window as any).app.plugins.plugins.opencode.viewCoordinator.closeTerminal();
			});
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
