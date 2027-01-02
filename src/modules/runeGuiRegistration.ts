import * as fs from "node:fs";
import * as path from "node:path";
import { buildRuneGuiPluginFiles } from "./runeGuiPluginFiles";

export interface RuneGuiRegistrationPaths {
	pluginDir: string;
	configPath: string;
}

export interface RuneGuiRegistrationOptions {
	vaultRoot: string;
	vaultConfigDir: string;
	pluginId?: string;
}

export interface RuneGuiBridgeConnectionOptions {
	bridgePort: number;
	token: string;
}

export interface SyncRuneGuiRegistrationResult {
	pluginDir: string;
	configPath: string;
	filesUpdated: boolean;
	configUpdated: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveRuneGuiPaths(options: RuneGuiRegistrationOptions): RuneGuiRegistrationPaths {
	const pluginFolder = options.pluginId || "opencode";
	const configDir = options.vaultConfigDir.trim();
	if (!configDir) {
		throw new Error("Vault configDir is required to locate the plugin directory.");
	}
	const pluginDir = path.join(
		options.vaultRoot,
		configDir,
		"plugins",
		pluginFolder,
		"rune-gui-plugin"
	);
	const configPath = path.join(options.vaultRoot, ".opencode", "opencode.json");
	return { pluginDir, configPath };
}

function writeFileIfChanged(filePath: string, content: string): boolean {
	try {
		const existing = fs.readFileSync(filePath, "utf8");
		if (existing === content) return false;
	} catch {
		// File does not exist yet.
	}
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content, "utf8");
	return true;
}

export function materializeRuneGuiPluginFiles(pluginDir: string): boolean {
	const files = buildRuneGuiPluginFiles();
	const entries: Array<[string, string]> = [
		["package.json", files["package.json"]],
		["gui/plugin.toml", files["gui/plugin.toml"]],
		["gui/init.js", files["gui/init.js"]],
	];
	let anyChanged = false;
	for (const [relativePath, content] of entries) {
		const target = path.join(pluginDir, relativePath);
		if (writeFileIfChanged(target, content)) {
			anyChanged = true;
		}
	}
	return anyChanged;
}

function normalizePathForCompare(rawPath: string): string {
	const resolved = path.resolve(rawPath);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isOurPluginEntry(entry: unknown, pluginDir: string): boolean {
	const target = normalizePathForCompare(pluginDir);
	if (typeof entry === "string") {
		return normalizePathForCompare(entry) === target;
	}
	if (isRecord(entry) && typeof entry.package === "string" && entry.package.trim()) {
		return normalizePathForCompare(entry.package) === target;
	}
	return false;
}

function readExistingConfigObject(configPath: string): { exists: boolean; raw: string; data: Record<string, unknown> } {
	if (!fs.existsSync(configPath)) {
		return { exists: false, raw: "", data: {} };
	}
	const raw = fs.readFileSync(configPath, "utf8");
	const trimmed = raw.trim();
	if (!trimmed) {
		return { exists: true, raw, data: {} };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch (error) {
		throw new Error(
			`Cannot update ${configPath} because it is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
		);
	}
	if (!isRecord(parsed)) {
		throw new Error(`Cannot update ${configPath} because its top-level value is not a JSON object.`);
	}
	return { exists: true, raw, data: parsed };
}

export function registerRuneGuiPlugin(
	options: RuneGuiRegistrationOptions,
	connection: RuneGuiBridgeConnectionOptions
): SyncRuneGuiRegistrationResult {
	const { pluginDir, configPath } = resolveRuneGuiPaths(options);
	// Materialize plugin files only when bytes change so Rune's plugin trust hash stays intact.
	const filesUpdated = materializeRuneGuiPluginFiles(pluginDir);

	const { raw, data } = readExistingConfigObject(configPath);
	const existingPlugins: unknown[] = Array.isArray(data.plugins)
		? (data.plugins as unknown[]).slice()
		: [];
	const nextEntry = {
		package: pluginDir,
		options: {
			bridgePort: connection.bridgePort,
			token: connection.token,
		},
	};

	const filtered = existingPlugins.filter((entry) => !isOurPluginEntry(entry, pluginDir));
	filtered.push(nextEntry);

	const nextConfig: Record<string, unknown> = {
		...data,
		plugins: filtered,
	};
	const serialized = `${JSON.stringify(nextConfig, null, 2)}\n`;
	const configUpdated = raw !== serialized;
	if (configUpdated) {
		fs.mkdirSync(path.dirname(configPath), { recursive: true });
		fs.writeFileSync(configPath, serialized, "utf8");
	}

	return {
		pluginDir,
		configPath,
		filesUpdated,
		configUpdated,
	};
}

export function unregisterRuneGuiPlugin(options: RuneGuiRegistrationOptions): boolean {
	const { pluginDir, configPath } = resolveRuneGuiPaths(options);
	if (!fs.existsSync(configPath)) return false;

	const { data } = readExistingConfigObject(configPath);
	if (!Array.isArray(data.plugins)) return false;

	const nextPlugins = data.plugins.filter((entry) => !isOurPluginEntry(entry, pluginDir));
	if (nextPlugins.length === data.plugins.length) return false;

	const nextConfig: Record<string, unknown> = { ...data };
	if (nextPlugins.length > 0) {
		nextConfig.plugins = nextPlugins;
	} else {
		delete nextConfig.plugins;
	}

	// Preserve existing user config even if empty object, or remove only when we owned the sole key.
	if (Object.keys(nextConfig).length === 0) {
		try {
			fs.unlinkSync(configPath);
		} catch {
			fs.writeFileSync(configPath, "{}\n", "utf8");
		}
	} else {
		fs.writeFileSync(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`, "utf8");
	}
	return true;
}
