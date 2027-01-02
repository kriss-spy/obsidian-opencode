import { App, Notice, PluginSettingTab, Setting, SettingDefinitionItem } from "obsidian";
import type OpencodePlugin from "./main";
import { DefaultViewSetting } from "./settings";
import { parseEnvironmentVariables, serializeEnvironmentVariables } from "./utils/environment";
import {
	discoverOpencodeService,
	redactServiceForDiagnostics,
	startOpencodeService,
} from "./modules/opencodeService";
import { OpencodeClient } from "./utils/opencode";

const environmentVariableFormat = "NAME=value";
const environmentVariableExample = [
	"EDITOR=/usr/bin/nvim",
	"VISUAL=/usr/bin/nvim",
	"GIT_EDITOR=/usr/bin/nvim",
	"OPENCODE_DISABLE_TERMINAL_TITLE=1",
].join("\n");

const DEFAULT_VIEW_OPTIONS: Record<DefaultViewSetting, string> = {
	terminal: "Terminal",
	web: "Web UI",
	"last-used": "Last used",
};

function isDefaultViewSetting(value: unknown): value is DefaultViewSetting {
	return value === "terminal" || value === "web" || value === "last-used";
}

export class OpencodeSettingTab extends PluginSettingTab {
	plugin: OpencodePlugin;

	constructor(app: App, plugin: OpencodePlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{
				name: "Default view",
				desc: "Choose whether opencode opens in the integrated terminal, the embedded rune web UI (opencode v2.6+), or the last used surface.",
				control: { type: "dropdown", key: "defaultView", options: DEFAULT_VIEW_OPTIONS },
			},
			{
				name: "Opencode path",
				desc: "Leave empty to auto-detect opencode, or enter an executable name, ~/ path, or full path.",
				control: { type: "text", key: "opencodePath", placeholder: "Opencode" },
			},
			{
				name: "Default working directory",
				desc: "Default directory to start opencode in. Leave empty to use the vault root.",
				control: { type: "text", key: "defaultWorkingDirectory", placeholder: "/path/to/project" },
			},
			{
				name: "Environment variables",
				desc: `One environment variable per line in ${environmentVariableFormat} format. Values are literal; empty values are allowed.`,
				control: {
					type: "textarea",
					key: "environmentVariables",
					placeholder: environmentVariableExample,
					rows: 5,
					validate: (value) => {
						try {
							parseEnvironmentVariables(value);
						} catch (error) {
							return error instanceof Error ? error.message : "Invalid environment variables.";
						}
					},
				},
			},
			{
				name: "Terminal font size",
				desc: "Font size for the integrated terminal.",
				control: { type: "slider", key: "terminalFontSize", min: 8, max: 32, step: 1 },
			},
			{
				name: "Terminal font family",
				desc: "Font family for the integrated terminal.",
				control: { type: "text", key: "terminalFontFamily", placeholder: "Monospace" },
			},
			{
				name: "New session arguments",
				desc: "Additional arguments to pass when starting a new opencode session (e.g. --model provider/model).",
				control: { type: "text", key: "newSessionArgs", placeholder: "--model opencode-go/kimi-k2.6" },
			},
			{
				name: "Shift + Enter for newline",
				desc: "When enabled, Shift + Enter inserts a newline. The default OpenCode shortcut is Alt + Enter.",
				control: { type: "toggle", key: "shiftEnterNewline" },
			},
			{
				name: "Show release notes",
				desc: "Show what’s new after an update.",
				control: { type: "toggle", key: "showReleaseNotes" },
			},
			{
				name: "Enable rune GUI plugin",
				desc: "Register a local opencode v2.7+ GUI plugin in .opencode/opencode.json for clickable Markdown links, native composer attachments, and editing drafts in Obsidian.",
				control: { type: "toggle", key: "enableRuneGuiPlugin" },
			},
		];
	}

	getControlValue(key: string): unknown {
		switch (key) {
			case "showReleaseNotes": return this.plugin.settings.showReleaseNotes;
			case "enableRuneGuiPlugin": return this.plugin.settings.enableRuneGuiPlugin;
			case "defaultView": return this.plugin.settings.defaultView;
			case "opencodePath": return this.plugin.settings.opencodePath;
			case "defaultWorkingDirectory": return this.plugin.settings.defaultWorkingDirectory;
			case "environmentVariables": return serializeEnvironmentVariables(this.plugin.settings.environmentVariables);
			case "terminalFontSize": return this.plugin.settings.terminalFontSize;
			case "terminalFontFamily": return this.plugin.settings.terminalFontFamily;
			case "newSessionArgs": return this.plugin.settings.newSessionArgs;
			case "shiftEnterNewline": return this.plugin.settings.shiftEnterNewline;
			default: return undefined;
		}
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		switch (key) {
			case "showReleaseNotes":
				if (typeof value === "boolean") this.plugin.settings.showReleaseNotes = value;
				break;
			case "enableRuneGuiPlugin":
				if (typeof value === "boolean") {
					this.plugin.settings.enableRuneGuiPlugin = value;
					await this.plugin.saveSettings();
					await this.plugin.syncRuneGuiPluginState({ reconnectWebViews: true });
					return;
				}
				break;
			case "defaultView":
				if (isDefaultViewSetting(value)) this.plugin.settings.defaultView = value;
				break;
			case "opencodePath":
				if (typeof value === "string") this.plugin.settings.opencodePath = value.trim();
				break;
			case "defaultWorkingDirectory":
				if (typeof value === "string") this.plugin.settings.defaultWorkingDirectory = value;
				break;
			case "environmentVariables":
				if (typeof value === "string") this.plugin.settings.environmentVariables = parseEnvironmentVariables(value);
				break;
			case "terminalFontSize":
				if (typeof value === "number") this.plugin.settings.terminalFontSize = value;
				break;
			case "terminalFontFamily":
				if (typeof value === "string") this.plugin.settings.terminalFontFamily = value || "monospace";
				break;
			case "newSessionArgs":
				if (typeof value === "string") this.plugin.settings.newSessionArgs = value;
				break;
			case "shiftEnterNewline":
				if (typeof value === "boolean") this.plugin.settings.shiftEnterNewline = value;
				break;
			default:
				return;
		}
		await this.plugin.saveSettings();
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName("Default view")
			.setDesc("Choose whether opencode opens in the integrated terminal, the embedded rune web UI (opencode v2.6+), or the last used surface.")
			.addDropdown((dropdown) =>
				dropdown
					.addOptions(DEFAULT_VIEW_OPTIONS)
					.setValue(this.plugin.settings.defaultView)
					.onChange(async (value) => {
						if (!isDefaultViewSetting(value)) return;
						this.plugin.settings.defaultView = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Opencode path")
			.setDesc("Leave empty to auto-detect opencode, or enter an executable name, ~/ path, or full path.")
			.addText((text) =>
				text
					.setPlaceholder("Opencode")
					.setValue(this.plugin.settings.opencodePath)
					.onChange(async (value) => {
						this.plugin.settings.opencodePath = value.trim();
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Default working directory")
			.setDesc("Default directory to start opencode in. Leave empty to use the vault root.")
			.addText((text) =>
				text
					.setPlaceholder("/path/to/project")
					.setValue(this.plugin.settings.defaultWorkingDirectory)
					.onChange(async (value) => {
						this.plugin.settings.defaultWorkingDirectory = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Environment variables")
			.setDesc(`One environment variable per line in ${environmentVariableFormat} format. Values are literal; empty values are allowed.`)
			.addTextArea((text) => {
				text
					.setPlaceholder(environmentVariableExample)
					.setValue(serializeEnvironmentVariables(this.plugin.settings.environmentVariables))
					.onChange(async (value) => {
						try {
							const variables = parseEnvironmentVariables(value);
							text.inputEl.setCustomValidity("");
							this.plugin.settings.environmentVariables = variables;
							await this.plugin.saveSettings();
						} catch (error) {
							text.inputEl.setCustomValidity(error instanceof Error ? error.message : String(error));
							text.inputEl.reportValidity();
						}
					});
				text.inputEl.rows = 5;
			});

		new Setting(containerEl)
			.setName("Terminal font size")
			.setDesc("Font size for the integrated terminal.")
			.addSlider((slider) =>
				slider
					.setLimits(8, 32, 1)
					.setValue(this.plugin.settings.terminalFontSize)
					.onChange(async (value) => {
						this.plugin.settings.terminalFontSize = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Terminal font family")
			.setDesc("Font family for the integrated terminal.")
			.addText((text) =>
				text
					.setPlaceholder("Monospace")
					.setValue(this.plugin.settings.terminalFontFamily)
					.onChange(async (value) => {
						this.plugin.settings.terminalFontFamily = value || "monospace";
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("New session arguments")
			.setDesc("Additional arguments to pass when starting a new opencode session (e.g. --model provider/model).")
			.addText((text) =>
				text
					.setPlaceholder("--model opencode-go/kimi-k2.6")
					.setValue(this.plugin.settings.newSessionArgs)
					.onChange(async (value) => {
						this.plugin.settings.newSessionArgs = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Shift + Enter for newline")
			.setDesc("When enabled, Shift + Enter inserts a newline. The default OpenCode shortcut is Alt + Enter.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.shiftEnterNewline)
					.onChange(async (value) => {
						this.plugin.settings.shiftEnterNewline = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Show release notes")
			.setDesc("Show what’s new after an update.")
			.addToggle(toggle => toggle.setValue(this.plugin.settings.showReleaseNotes)
				.onChange(value => this.setControlValue("showReleaseNotes", value)));

		const guiPluginSetting = new Setting(containerEl)
			.setName("Enable rune GUI plugin")
			.setDesc("Register a local opencode v2.7+ GUI plugin in .opencode/opencode.json for clickable Markdown links, native composer attachments, and editing drafts in Obsidian.");

		const refreshGuiPluginStatus = () => {
			if (!this.plugin.settings.enableRuneGuiPlugin) {
				guiPluginSetting.setDesc(
					"Disabled. Enable to register a local opencode v2.7+ GUI plugin in .opencode/opencode.json for clickable Markdown links, native composer attachments, and editing drafts in Obsidian."
				);
				return;
			}
			const state = this.plugin.getRuneGuiBridgeStatus();
			if (state.status === "connected") {
				const ver = state.pluginVersion ? ` v${state.pluginVersion}` : "";
				guiPluginSetting.setDesc(
					`Connected${ver} via 127.0.0.1:${state.port}. Markdown links open in Obsidian, drag-drop attaches natively, and drafts can be edited in Obsidian.`
				);
			} else if (state.status === "waiting") {
				guiPluginSetting.setDesc(
					`Waiting for rune on 127.0.0.1:${state.port}. Open the web UI and approve the one-time plugin trust prompt in rune.`
				);
			} else {
				guiPluginSetting.setDesc("Starting local rune GUI plugin bridge...");
			}
		};

		guiPluginSetting.addToggle((toggle) =>
			toggle
				.setValue(this.plugin.settings.enableRuneGuiPlugin)
				.onChange(async (value) => {
					this.plugin.settings.enableRuneGuiPlugin = value;
					await this.plugin.saveSettings();
					await this.plugin.syncRuneGuiPluginState({ reconnectWebViews: true });
					refreshGuiPluginStatus();
				})
		);
		refreshGuiPluginStatus();

		const webStatusSetting = new Setting(containerEl)
			.setName("Web UI service status")
			.setDesc("Checking local opencode v2.6+ background service...");

		const refreshWebStatus = async () => {
			webStatusSetting.setDesc("Checking local opencode v2.6+ background service...");
			const cwd = this.plugin.settings.defaultWorkingDirectory || this.plugin.vaultRoot;
			let cliLabel = "CLI: unknown";
			try {
				const compat = await new OpencodeClient(
					this.plugin.settings.opencodePath || "opencode",
					cwd,
					this.plugin.settings.environmentVariables
				).checkCompatibility();
				cliLabel = `CLI: ${compat.generation}`;
			} catch {
				cliLabel = "CLI: unavailable";
			}
			const discovery = await discoverOpencodeService({
				configuredEnvironment: this.plugin.settings.environmentVariables,
			});
			const diagnostics = redactServiceForDiagnostics(discovery);
			if (diagnostics.status === "ready") {
				const versionLabel = diagnostics.version ? ` v${diagnostics.version}` : "";
				webStatusSetting.setDesc(`${cliLabel} | Background service running on ${diagnostics.url}${versionLabel}.`);
			} else if (diagnostics.status === "unsupported") {
				webStatusSetting.setDesc(`${cliLabel} | ${diagnostics.reason ?? "Web UI requires OpenCode v2.6+."}`);
			} else {
				webStatusSetting.setDesc(`${cliLabel} | Background service stopped (${diagnostics.reason ?? "not running"}).`);
			}
		};

		webStatusSetting
			.addButton((button) =>
				button
					.setButtonText("Start background service")
					.onClick(async () => {
						button.setDisabled(true);
						try {
							const cwd = this.plugin.settings.defaultWorkingDirectory || this.plugin.vaultRoot;
							const started = await startOpencodeService({
								opencodePath: this.plugin.settings.opencodePath || "opencode",
								cwd,
								configuredEnvironment: this.plugin.settings.environmentVariables,
							});
							if (started.status === "ready") {
								new Notice(`OpenCode service running on ${started.service.url}`);
								await this.plugin.reconnectWebViews();
							} else {
								new Notice(started.reason);
							}
						} finally {
							button.setDisabled(false);
							await refreshWebStatus();
						}
					})
			)
			.addButton((button) =>
				button
					.setButtonText("Reconnect")
					.onClick(async () => {
						await refreshWebStatus();
						await this.plugin.reconnectWebViews();
					})
			);

		void refreshWebStatus();
	}
}
