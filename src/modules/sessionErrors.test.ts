import { describe, expect, it } from "vitest";
import { sessionListErrorMessage } from "./sessionErrors";
import {
	CliCommandError,
	CliNotFoundError,
	CliPermissionError,
	IncompatibleCliError,
	MalformedCliOutputError,
	UnsupportedCliError,
} from "../utils/opencode";

describe("sessionListErrorMessage", () => {
	it("maps each OpenCode session error to a clear message", () => {
		expect(sessionListErrorMessage(new IncompatibleCliError("Codex CLI"))).toContain("Codex CLI");
		expect(sessionListErrorMessage(new CliNotFoundError("opencode"))).toContain("OpenCode could not be found");
		expect(sessionListErrorMessage(new CliPermissionError("opencode"))).toContain("access was denied");
		expect(sessionListErrorMessage(new UnsupportedCliError("unsupported"))).toContain("not supported");
		expect(sessionListErrorMessage(new MalformedCliOutputError("bad json"))).toContain("invalid session data");
		expect(sessionListErrorMessage(new CliCommandError("exit 1"))).toContain("failed while loading sessions");
		expect(sessionListErrorMessage(new Error("unknown"))).toContain("Could not run OpenCode");
	});
});
