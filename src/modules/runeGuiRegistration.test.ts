import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	registerRuneGuiPlugin,
	resolveRuneGuiPaths,
	unregisterRuneGuiPlugin,
} from "./runeGuiRegistration";

describe("runeGuiRegistration", () => {
	const tempDirs: string[] = [];

	function makeVault(): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-rune-gui-reg-"));
		tempDirs.push(dir);
		return dir;
	}

	afterEach(() => {
		while (tempDirs.length > 0) {
			fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
		}
	});

	it("materializes plugin files once and preserves unrelated .opencode/opencode.json settings", () => {
		const vaultRoot = makeVault();
		const opts = { vaultRoot, vaultConfigDir: "vault-config", pluginId: "opencode" };
		const { pluginDir, configPath } = resolveRuneGuiPaths(opts);

		fs.mkdirSync(path.dirname(configPath), { recursive: true });
		fs.writeFileSync(
			configPath,
			JSON.stringify({ model: "anthropic/claude", plugins: ["other-plugin"] }, null, 2),
			"utf8"
		);

		const first = registerRuneGuiPlugin(opts, { bridgePort: 41001, token: "tok-1" });
		expect(first.filesUpdated).toBe(true);
		expect(first.configUpdated).toBe(true);
		expect(fs.existsSync(path.join(pluginDir, "package.json"))).toBe(true);
		expect(fs.existsSync(path.join(pluginDir, "gui", "plugin.toml"))).toBe(true);
		expect(fs.existsSync(path.join(pluginDir, "gui", "init.js"))).toBe(true);

		// Rotating port/token updates only options and leaves plugin files untouched (preserves trust hash).
		const second = registerRuneGuiPlugin(opts, { bridgePort: 41002, token: "tok-2" });
		expect(second.filesUpdated).toBe(false);
		expect(second.configUpdated).toBe(true);

		const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
			model: string;
			plugins: Array<string | { package: string; options: { bridgePort: number; token: string } }>;
		};
		expect(config.model).toBe("anthropic/claude");
		expect(config.plugins).toHaveLength(2);
		expect(config.plugins[0]).toBe("other-plugin");
		expect(config.plugins[1]).toEqual({
			package: pluginDir,
			options: { bridgePort: 41002, token: "tok-2" },
		});

		// Unregister removes only our plugin entry and keeps user settings intact.
		expect(unregisterRuneGuiPlugin(opts)).toBe(true);
		const after = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
			model: string;
			plugins: string[];
		};
		expect(after).toEqual({ model: "anthropic/claude", plugins: ["other-plugin"] });
	});

	it("removes .opencode/opencode.json when our plugin was the only entry", () => {
		const vaultRoot = makeVault();
		const opts = { vaultRoot, vaultConfigDir: "vault-config", pluginId: "opencode" };
		const { configPath } = resolveRuneGuiPaths(opts);

		registerRuneGuiPlugin(opts, { bridgePort: 41001, token: "tok-1" });
		expect(fs.existsSync(configPath)).toBe(true);
		expect(unregisterRuneGuiPlugin(opts)).toBe(true);
		expect(fs.existsSync(configPath)).toBe(false);
	});

	it("refuses to overwrite invalid JSON in .opencode/opencode.json", () => {
		const vaultRoot = makeVault();
		const opts = { vaultRoot, vaultConfigDir: "vault-config", pluginId: "opencode" };
		const { configPath } = resolveRuneGuiPaths(opts);

		fs.mkdirSync(path.dirname(configPath), { recursive: true });
		fs.writeFileSync(configPath, "{ invalid json", "utf8");

		expect(() => registerRuneGuiPlugin(opts, { bridgePort: 41001, token: "tok-1" })).toThrow(/not valid JSON/i);
		expect(fs.readFileSync(configPath, "utf8")).toBe("{ invalid json");
	});
});
