import type { EnvironmentVariables } from "./utils/environment";

export type DefaultViewSetting = "terminal" | "web" | "last-used";

export interface OpencodePluginSettings {
	opencodePath: string;
	defaultWorkingDirectory: string;
	environmentVariables: EnvironmentVariables;
	terminalFontSize: number;
	terminalFontFamily: string;
	newSessionArgs: string;
	shiftEnterNewline: boolean;
	showReleaseNotes: boolean;
	previousRelease: string | null;
	defaultView: DefaultViewSetting;
	enableRuneGuiPlugin: boolean;
}

export const DEFAULT_SETTINGS: OpencodePluginSettings = {
	opencodePath: "",
	defaultWorkingDirectory: "",
	environmentVariables: {},
	terminalFontSize: 14,
	terminalFontFamily: "monospace",
	newSessionArgs: "",
	shiftEnterNewline: false,
	showReleaseNotes: true,
	previousRelease: null,
	defaultView: "terminal",
	enableRuneGuiPlugin: false,
};
