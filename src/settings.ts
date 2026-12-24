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
	defaultView: DefaultViewSetting;
}

export const DEFAULT_SETTINGS: OpencodePluginSettings = {
	opencodePath: "",
	defaultWorkingDirectory: "",
	environmentVariables: {},
	terminalFontSize: 14,
	terminalFontFamily: "monospace",
	newSessionArgs: "",
	shiftEnterNewline: false,
	defaultView: "terminal",
};
