import { readFileSync } from "node:fs";
import { parseReleases } from "../../scripts/changelog.mjs";
import { browser, expect } from "@wdio/globals";

describe("OpenCode release notes", () => {
	const modal = ".opencode-release-notes";
	async function reload(previousRelease?: string, showReleaseNotes = true) {
		await browser.execute(async (previous, show) => {
			const plugins = (window as any).app.plugins;
			const plugin = plugins.plugins.opencode;
			if (previous) {
				plugin.settings.previousRelease = previous;
				plugin.settings.showReleaseNotes = show;
				await plugin.saveSettings();
			}
			await plugins.disablePlugin("opencode");
			await plugins.enablePlugin("opencode");
		}, previousRelease, showReleaseNotes);
	}

	it("welcomes a new vault once and records dismissal", async () => {
		await browser.execute(async () => {
			await (window as any).app.plugins.plugins.opencode.saveData(null);
		});
		await reload();
		await expect(browser.$(modal)).toHaveText(expect.stringContaining("Welcome to OpenCode"));
		await browser.$(modal + " button.mod-cta").click();
		await browser.waitUntil(() => browser.execute(async () => {
			const plugin = (window as any).app.plugins.plugins.opencode;
			return (await plugin.loadData())?.previousRelease === plugin.manifest.version;
		}));
		await reload();
		await expect(browser.$(modal)).not.toExist();
	});

	it("shows the latest highlights to existing users without a saved version", async () => {
		await browser.execute(async () => {
			await (window as any).app.plugins.plugins.opencode.saveData({ defaultView: "terminal" });
		});
		await reload();
		const current = await browser.execute(() => (window as any).app.plugins.plugins.opencode.manifest.version);
		const releases = parseReleases(readFileSync("CHANGELOG.md", "utf8"));
		if (!releases.some(entry => entry.version === current)) {
			await expect(browser.$(modal)).not.toExist();
			return;
		}
		await expect(browser.$(modal)).toHaveText(expect.stringContaining("What’s new in OpenCode"));
		await browser.$(modal + " button.mod-cta").click();
	});

	it("shows missed notes, respects the toggle and skips downgrades", async () => {
		await reload("2.3.2");
		await expect(browser.$(modal)).toHaveText(expect.stringContaining("Rune web UI"));
		const text = await browser.$(modal).getText();
		expect(text).toContain("Copy resumable OpenCode session links");
		expect(text).not.toContain("Candidate for #81");
		await browser.keys("Escape");
		await browser.$(modal).waitForExist({ reverse: true });
		await reload("2.4.1", false);
		await expect(browser.$(modal)).not.toExist();
		await reload("99.0.0");
		await expect(browser.$(modal)).not.toExist();
	});
});
