import * as path from "node:path";
import { browser, expect } from "@wdio/globals";

describe("[issue #76] active-note sessions panel from status bar", function () {
	it("opens from the status bar, lists editing sessions newest-first, follows note switches, and opens a session", async function () {
		const stub = path.resolve(
			`test/fixtures/opencode-note-sessions-stub${process.platform === "win32" ? ".cmd" : ""}`
		);
		const previousSettings = await browser.execute(() => {
			const plugin = (window as any).app.plugins.plugins.opencode;
			return {
				...plugin.settings,
				environmentVariables: { ...plugin.settings.environmentVariables },
			};
		});

		try {
			await browser.execute(async (stubPath: string) => {
				const app = (window as any).app;
				const plugin = app.plugins.plugins.opencode;
				await plugin.viewCoordinator.closeTerminal();
				for (const leaf of app.workspace.getLeavesOfType("opencode-note-sessions")) {
					leaf.detach();
				}
				plugin.settings.opencodePath = stubPath;
				plugin.settings.defaultWorkingDirectory = "";
				plugin.settings.defaultView = "terminal";
				plugin.settings.environmentVariables = {};
				await plugin.saveSettings();
				await app.workspace.getLeaf(false).openFile(app.vault.getAbstractFileByPath("Smoke.md"));
			}, stub);

			const historyButton = browser.$(".opencode-note-history-button");
			await expect(historyButton).toExist();
			await expect(historyButton).toHaveAttribute("title", "Sessions that changed this note");
			await historyButton.click();

			const panel = browser.$(".opencode-note-sessions-container");
			await expect(panel).toExist();

			await browser.waitUntil(async () => (
				(await panel.$$(".opencode-note-session-card").length) === 2
			), { timeoutMsg: "Expected two editing sessions for Smoke.md" });

			const titles = await browser.execute(() => (
				Array.from(document.querySelectorAll(".opencode-note-session-title"), (el) => el.textContent)
			));
			expect(titles).toEqual(["Polish Smoke note", "Reverted Smoke draft"]);
			await expect(panel).toHaveText(expect.stringContaining("Reverted"));
			await expect(panel).toHaveText(expect.stringContaining("+Updated line"));

			// Switch to another note without recorded edits: panel follows active note.
			await browser.execute(async () => {
				const app = (window as any).app;
				await app.workspace.getLeaf(false).openFile(app.vault.getAbstractFileByPath("Line reference 笔记.md"));
			});
			await browser.waitUntil(async () => (
				(await panel.getText()).includes("No recorded session edits")
			), { timeoutMsg: "Panel did not update to empty state for untouched note" });

			// Switch back to Smoke.md and click the newest session entry.
			await browser.execute(async () => {
				const app = (window as any).app;
				await app.workspace.getLeaf(false).openFile(app.vault.getAbstractFileByPath("Smoke.md"));
			});
			await browser.waitUntil(async () => (
				(await panel.$$(".opencode-note-session-trigger").length) === 2
			), { timeoutMsg: "Panel did not restore Smoke.md sessions" });

			await panel.$(".opencode-note-session-trigger").click();
			await browser.waitUntil(() => browser.execute(() => (
				(window as any).app.workspace.getLeavesOfType("opencode-terminal").length === 1
			)), { timeoutMsg: "Clicking a note session did not open the OpenCode terminal" });

			const context = await browser.execute(() => (window as any).app.plugins.plugins.opencode.lastOpenedEditContext);
			expect(context).toMatchObject({
				sessionId: "ses_newer",
				filePath: "Smoke.md",
				messageId: "msg_newer_edit",
				toolCallId: "call_newer_edit",
			});
		} finally {
			await browser.execute(async (serializedSettings: string) => {
				const app = (window as any).app;
				const plugin = app.plugins.plugins.opencode;
				await plugin.viewCoordinator.closeTerminal();
				for (const leaf of app.workspace.getLeavesOfType("opencode-note-sessions")) {
					leaf.detach();
				}
				plugin.settings = JSON.parse(serializedSettings);
				await plugin.saveSettings();
			}, JSON.stringify(previousSettings));
		}
	});
});
