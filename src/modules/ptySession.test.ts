import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, ChildProcess, execFileSync } from "child_process";
import { accessSync, statSync, writeFileSync } from "fs";
import * as os from "os";
import * as path from "path";
import { EventEmitter } from "events";
import type { Terminal } from "@xterm/xterm";
import { PtySession, stripWindowsConPtyProbeArtifact } from "./ptySession";
import { isAbsoluteExecutablePath } from "../utils/opencodeExecutable";
import * as themeOutput from "../../test/fixtures/real-theme-preview-output.json";
import * as flatpakEditorBuffer from "../../test/fixtures/issue-93-flatpak-editor-before.json";


vi.mock("obsidian", () => ({
	Notice: class {},
}));

vi.mock("child_process", () => ({
	spawn: vi.fn(),
	execFileSync: vi.fn().mockReturnValue("x64\n"),
}));

vi.mock("os", async (importOriginal) => ({
	...await importOriginal<typeof import("os")>(),
	release: vi.fn(() => "10.0.19045"),
}));

vi.mock("fs", () => ({
	accessSync: vi.fn(),
	statSync: vi.fn(() => ({ isFile: () => true })),
	existsSync: vi.fn().mockReturnValue(false),
	mkdtempSync: vi.fn().mockReturnValue("C:\\temp\\obsidian-opencode-test"),
	mkdirSync: vi.fn(),
	writeFileSync: vi.fn(),
	constants: { X_OK: 1 },
}));

interface MockProcess extends EventEmitter {
	pid?: number;
	stdin: { write: ReturnType<typeof vi.fn> };
	stdout: EventEmitter;
	stderr: EventEmitter;
	stdio: Array<EventEmitter | { write: ReturnType<typeof vi.fn> }>;
	kill: ReturnType<typeof vi.fn>;
}

function createProcess(): MockProcess {
	const process = new EventEmitter() as MockProcess;
	process.stdin = { write: vi.fn() };
	process.stdout = new EventEmitter();
	process.stderr = new EventEmitter();
	process.stdio = [process.stdin, process.stdout, process.stderr, { write: vi.fn() }, { write: vi.fn() }];
	process.kill = vi.fn();
	return process;
}

describe("PtySession", () => {
	it.each([false, true])("defaults terminal color capability and preserves explicit overrides (Flatpak=%s)", flatpak => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		vi.stubEnv("FLATPAK_ID", flatpak ? "md.obsidian.Obsidian" : "");
		try {
			for (const value of [undefined, "", "ansi256"]) {
				vi.mocked(spawn).mockClear();
				vi.mocked(spawn).mockReturnValue(createProcess() as unknown as ChildProcess);
				new PtySession().spawn(
					{ rows: 24, cols: 80, write: vi.fn(), writeln: vi.fn() } as unknown as Terminal,
					{ opencodePath: "opencode", cwd: "/tmp", args: [], environmentVariables: value === undefined ? {} : { COLORTERM: value } }
				);
				const call = vi.mocked(spawn).mock.calls[0];
				if (flatpak) expect(call[1]).toContain(`--env=COLORTERM=${value ?? "truecolor"}`);
				else expect(call[2]?.env?.COLORTERM).toBe(value ?? "truecolor");
			}
		} finally {
			platform.mockRestore();
			vi.unstubAllEnvs();
		}
	});
	it("keeps the captured real theme frame together across PTY chunks", () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		const child = createProcess();
		vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
		const terminal = { rows: themeOutput.rows, cols: themeOutput.cols, write: vi.fn(), writeln: vi.fn() };
		try {
			new PtySession().spawn(terminal as unknown as Terminal, { opencodePath: "opencode", cwd: "/tmp", args: [] });
			child.stdout.emit("data", Buffer.from(themeOutput.chunks[0].data, "base64"));
			expect(terminal.write).not.toHaveBeenCalled();
			child.stdout.emit("data", Buffer.from(themeOutput.chunks[1].data, "base64"));
			expect(terminal.write).toHaveBeenCalledTimes(1);
			expect(Buffer.from(terminal.write.mock.calls[0][0])).toEqual(Buffer.concat(themeOutput.chunks.map(c => Buffer.from(c.data, "base64"))));
		} finally { platform.mockRestore(); }
	});

	it("recognizes Windows absolute executable paths on every CI host", () => {
		expect(isAbsoluteExecutablePath("C:\\Users\\test\\opencode.ps1", "win32")).toBe(true);
		expect(isAbsoluteExecutablePath("C:\\Users\\test\\opencode.ps1", "linux")).toBe(false);
	});
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(accessSync).mockImplementation(() => undefined);
		vi.mocked(statSync).mockReturnValue({ isFile: () => true } as ReturnType<typeof statSync>);
		vi.stubGlobal("window", {
			setTimeout: (callback: () => void, delay?: number) => global.setTimeout(callback, delay),
			clearTimeout: (timeout: ReturnType<typeof setTimeout>) => global.clearTimeout(timeout),
		});
	});

	afterEach(() => vi.unstubAllGlobals());
	it.each([17763, 18309, 18361])("rejects unsupported Windows build %i before starting a helper", (build) => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
		vi.mocked(os.release).mockReturnValueOnce(`10.0.${build}`);
		const terminal = { rows: 24, cols: 80, write: vi.fn(), writeln: vi.fn() };
		try {
			new PtySession().spawn(terminal as unknown as Terminal, { opencodePath: "opencode", cwd: "C:\\vault", args: [] });
			expect(terminal.writeln).toHaveBeenCalledWith(expect.stringContaining("Windows 10 version 1903 (build 18362) or later"));
			expect(execFileSync).not.toHaveBeenCalled();
			expect(spawn).not.toHaveBeenCalled();
		} finally {
			platform.mockRestore();
		}
	});

	it("accepts Windows 10 version 1903 at the minimum supported build", () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
		vi.mocked(os.release).mockReturnValueOnce("10.0.18362");
		const child = createProcess();
		child.pid = 1234;
		vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
		const terminal = { rows: 24, cols: 80, write: vi.fn(), writeln: vi.fn() };
		try {
			new PtySession().spawn(terminal as unknown as Terminal, { opencodePath: "opencode", cwd: "C:\\vault", args: [] });
			expect(execFileSync).toHaveBeenCalled();
			expect(spawn).toHaveBeenCalled();
			expect(terminal.writeln).not.toHaveBeenCalled();
		} finally {
			platform.mockRestore();
		}
	});

	it("keeps the replacement PTY active when the killed PTY exits", () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		const oldProcess = createProcess();
		const replacementProcess = createProcess();
		vi.mocked(spawn)
			.mockReturnValueOnce(oldProcess as unknown as ChildProcess)
			.mockReturnValueOnce(replacementProcess as unknown as ChildProcess);

		const session = new PtySession();
		const terminal = {
			rows: 24,
			cols: 80,
			write: vi.fn(),
			writeln: vi.fn(),
		};
		const options = { opencodePath: "opencode", cwd: "/tmp", args: [] };

		try {
			session.spawn(terminal as unknown as Terminal, options);
			void session.kill();
			session.spawn(terminal as unknown as Terminal, options);
			oldProcess.emit("exit", 0, null);
			oldProcess.emit("close", 0, null);
			session.writeStdin("hello");

			expect(replacementProcess.stdin.write).toHaveBeenCalledWith("hello");
			expect(terminal.writeln).not.toHaveBeenCalled();
		} finally {
			platform.mockRestore();
		}
	});

	it("waits for Unix PTY output to close before completing shutdown", async () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		const child = createProcess();
		child.pid = 1234;
		vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
		const terminal = { rows: 24, cols: 80, write: vi.fn(), writeln: vi.fn() };

		try {
			const session = new PtySession();
			session.spawn(terminal as unknown as Terminal, { opencodePath: "opencode", cwd: "/tmp", args: [] });
			let stopped = false;
			const stopping = session.kill().then(() => { stopped = true; });
			await Promise.resolve();
			expect(stopped).toBe(false);
			child.emit("exit", 0, null);
			await Promise.resolve();
			expect(stopped).toBe(false);
			child.emit("close", 0, null);
			await stopping;
			expect(stopped).toBe(true);
		} finally {
			platform.mockRestore();
		}
	});

	it("passes the private editor server port to OpenCode", () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		const child = createProcess();
		vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);

		const session = new PtySession();
		const terminal = {
			rows: 24,
			cols: 80,
			write: vi.fn(),
			writeln: vi.fn(),
		};

		try {
			session.spawn(terminal as unknown as Terminal, {
				opencodePath: "opencode",
				cwd: "/tmp",
				args: [],
				editorPort: 43210,
			});

			expect(vi.mocked(spawn).mock.calls[0][2]?.env).toMatchObject({
				OPENCODE_EDITOR_SSE_PORT: "43210",
			});
		} finally {
			platform.mockRestore();
		}
	});

	it("passes the xterm pixel dimensions to the initial Unix PTY size", () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		const child = createProcess();
		vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
		const terminal = {
			rows: 24,
			cols: 80,
			element: { clientWidth: 960, clientHeight: 480 },
			write: vi.fn(),
			writeln: vi.fn(),
		};

		try {
			new PtySession().spawn(terminal as unknown as Terminal, {
				opencodePath: "opencode",
				cwd: "/tmp",
				args: [],
			});

			expect(vi.mocked(spawn).mock.calls[0][2]?.env?.OPENCODE_PTY_INITIAL_SIZE).toBe("24x80x960x480");
		} finally {
			platform.mockRestore();
		}
	});

	it("passes updated xterm pixel dimensions when resizing a Unix PTY", () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		const child = createProcess();
		vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
		const terminal = {
			rows: 24,
			cols: 80,
			element: { clientWidth: 960, clientHeight: 480 },
			write: vi.fn(),
			writeln: vi.fn(),
		};

		try {
			const session = new PtySession();
			session.spawn(terminal as unknown as Terminal, { opencodePath: "opencode", cwd: "/tmp", args: [] });
			terminal.rows = 30;
			terminal.cols = 100;
			terminal.element.clientWidth = 1200;
			terminal.element.clientHeight = 600;
			session.sendResize(terminal as unknown as Terminal);

			expect((child.stdio[3] as { write: ReturnType<typeof vi.fn> }).write).toHaveBeenLastCalledWith("30x100x1200x600\n");
		} finally {
			platform.mockRestore();
		}
	});

	it.skipIf(process.platform !== "linux").each(["sh", "bash"])("forwards Flatpak resizes to an editor descendant without a controlling terminal (%s)", async shell => {
		vi.stubEnv("FLATPAK_ID", "md.obsidian.Obsidian");
		const child = createProcess();
		vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
		try {
			new PtySession().spawn(
				{ rows: 24, cols: 50, write: vi.fn(), writeln: vi.fn() } as unknown as Terminal,
				{ opencodePath: "opencode", cwd: "/tmp", args: [] }
			);
			const args = vi.mocked(spawn).mock.calls[0][1];
			const wrapper = args[args.indexOf("sh") + 2];
			const actual = await vi.importActual<typeof import("child_process")>("child_process");
			const harness = `
import fcntl, json, os, pty, selectors, signal, struct, subprocess, sys, termios, time
editor_code = '''
import fcntl, json, signal, struct, sys, termios, time
def report(*args):
    rows, cols, _, _ = struct.unpack("HHHH", fcntl.ioctl(0, termios.TIOCGWINSZ, bytes(8)))
    print(json.dumps({"rows": rows, "cols": cols}), flush=True)
signal.signal(signal.SIGWINCH, report)
report()
while True: time.sleep(0.05)
'''
app_code = '''
import signal, subprocess, sys, time
child = subprocess.Popen([sys.executable, "-c", sys.argv[1]], start_new_session=True)
def stop(*args):
    child.terminate()
    child.wait(timeout=3)
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
while True: time.sleep(0.05)
'''
master, slave = pty.openpty()
fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 50, 0, 0))
wrapper = subprocess.Popen([sys.argv[3], "-c", sys.argv[1], "wrapper", "isolated-test", sys.executable, "-c", app_code, editor_code],
    stdin=slave, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
selector = selectors.DefaultSelector()
selector.register(wrapper.stdout, selectors.EVENT_READ)
def read_size():
    if not selector.select(3): return None
    return json.loads(wrapper.stdout.readline())
try:
    initial = read_size()
    # Let the wrapper observe the initial size before the resize under test.
    time.sleep(0.4)
    while selector.select(0): wrapper.stdout.readline()
    target = json.loads(sys.argv[2])
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", target["rows"], target["cols"], 0, 0))
    resized = read_size()
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 50, 0, 0))
    restored = read_size()
    print(json.dumps({"initial": initial, "resized": resized, "restored": restored}))
finally:
    wrapper.terminate()
    wrapper.wait(timeout=5)
    selector.close()
    os.close(master)
    os.close(slave)
`;
			const target = { rows: flatpakEditorBuffer.rows, cols: flatpakEditorBuffer.cols };
			const output = actual.execFileSync("python3", ["-c", harness, wrapper, JSON.stringify(target), shell], { encoding: "utf8", timeout: 12_000 });
			expect(JSON.parse(output)).toEqual({ initial: { rows: 24, cols: 50 }, resized: target, restored: { rows: 24, cols: 50 } });
		} finally {
			vi.unstubAllEnvs();
		}
	}, 15_000);

	it.skipIf(process.platform === "win32")("buffers incomplete Unix resize records and ignores malformed complete records", async () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		const child = createProcess();
		vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);

		try {
			new PtySession().spawn(
				{ rows: 24, cols: 80, write: vi.fn(), writeln: vi.fn() } as unknown as Terminal,
				{ opencodePath: "opencode", cwd: "/tmp", args: [] }
			);
			const proxy = vi.mocked(spawn).mock.calls[0][1][1];
			const actualChildProcess = await vi.importActual<typeof import("child_process")>("child_process");
			const harness = `
import json, sys
namespace = {"__name__": "proxy_test"}
exec(sys.argv[1], namespace)
chunks = iter([b"24x80x9", b"60x480\\nmalformed\\n30x100x1200x600\\n"])
resizes = []
namespace["read"] = lambda _fd, _size: next(chunks)
namespace["pack"] = lambda _format, *values: values
namespace["ioctl"] = lambda _fd, _request, payload: resizes.append(list(payload))
namespace["handle_resize"](99)
after_partial = list(resizes)
namespace["handle_resize"](99)
print(json.dumps({"after_partial": after_partial, "after_complete": resizes}))
`;
			const output = actualChildProcess.execFileSync("python3", ["-c", harness, proxy], { encoding: "utf8" });

			expect(JSON.parse(output)).toEqual({
				after_partial: [],
				after_complete: [[24, 80, 960, 480], [30, 100, 1200, 600]],
			});
		} finally {
			platform.mockRestore();
		}
	});

	it("keeps Unix PTY dimensions within uint16 winsize bounds", () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		const child = createProcess();
		vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
		const terminal = {
			rows: 100_000,
			cols: 100_000,
			element: { clientWidth: 100_000, clientHeight: 100_000 },
			write: vi.fn(),
			writeln: vi.fn(),
		};

		try {
			const session = new PtySession();
			session.spawn(terminal as unknown as Terminal, { opencodePath: "opencode", cwd: "/tmp", args: [] });
			expect(vi.mocked(spawn).mock.calls[0][2]?.env?.OPENCODE_PTY_INITIAL_SIZE).toBe("65535x65535x65535x65535");

			delete (terminal as { element?: unknown }).element;
			session.sendResize(terminal as unknown as Terminal);
			expect((child.stdio[3] as { write: ReturnType<typeof vi.fn> }).write).toHaveBeenLastCalledWith("65535x65535x0x0\n");
		} finally {
			platform.mockRestore();
		}
	});

	it("uses user-local auto-detection when the configured path is empty", () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		const child = createProcess();
		vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
		const detected = path.posix.join(os.homedir(), ".opencode/bin/opencode");
		vi.mocked(accessSync).mockImplementation((candidate) => {
			if (candidate !== detected) throw new Error("not found");
		});

		try {
			new PtySession().spawn(
				{ rows: 24, cols: 80, write: vi.fn(), writeln: vi.fn() } as unknown as Terminal,
				{ opencodePath: "", cwd: "/vault", args: [] }
			);

			expect(vi.mocked(spawn).mock.calls[0][1]).toEqual([
				"-c",
				expect.any(String),
				detected,
			]);
		} finally {
			platform.mockRestore();
		}
	});

	it("merges configured environment variables into the inherited environment", () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
		const child = createProcess();
		vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
		const terminal = { rows: 24, cols: 80, write: vi.fn(), writeln: vi.fn() };

		try {
			new PtySession().spawn(terminal as unknown as Terminal, {
				opencodePath: "opencode",
				cwd: "/tmp",
				args: [],
				editorPort: 43210,
				environmentVariables: {
					OPENCODE_CONFIG_DIR: "/tmp/vault",
					EMPTY: "",
					PATH: "/configured/bin",
					TERM: "configured-term",
					OPENCODE_EDITOR_SSE_PORT: "configured-port",
				},
			});

			expect(vi.mocked(spawn).mock.calls[0][2]?.env).toMatchObject({
				OPENCODE_CONFIG_DIR: "/tmp/vault",
				EMPTY: "",
				PATH: "/configured/bin",
				TERM: "xterm-256color",
				OPENCODE_EDITOR_SSE_PORT: "43210",
			});
			expect(vi.mocked(spawn).mock.calls[0][0]).not.toBe("python3");
			expect(vi.mocked(spawn).mock.calls[0][2]?.env?.HOME).toBe(process.env.HOME);
		} finally {
			platform.mockRestore();
		}
	});

	it("reports Windows native PTY setup failures in the terminal", () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
		vi.mocked(execFileSync).mockReturnValueOnce("arm64\n");
		vi.mocked(writeFileSync).mockImplementationOnce(() => {
			throw new Error("access denied");
		});
		const terminal = {
			rows: 30,
			cols: 100,
			write: vi.fn(),
			writeln: vi.fn(),
		};

		try {
			new PtySession().spawn(terminal as unknown as Terminal, {
				opencodePath: "opencode",
				cwd: "C:\\vault",
				args: [],
			});

			expect(terminal.writeln).toHaveBeenCalledWith(expect.stringContaining("access denied"));
			expect(spawn).not.toHaveBeenCalled();
		} finally {
			platform.mockRestore();
		}
	});

	it("launches the Windows ConPTY host inside a kill-on-close job owner", () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
		const child = createProcess();
		child.pid = 1234;
		const job = createProcess();
		job.pid = 5678;
		vi.mocked(spawn)
			.mockReturnValueOnce(child as unknown as ChildProcess)
			.mockReturnValueOnce(job as unknown as ChildProcess);
		const terminal = {
			rows: 30,
			cols: 100,
			write: vi.fn(),
			writeln: vi.fn(),
		};

		try {
			new PtySession().spawn(terminal as unknown as Terminal, {
				opencodePath: "opencode",
				cwd: "C:\\vault",
				args: [],
			});

			expect(spawn).toHaveBeenNthCalledWith(1, expect.stringMatching(/node\.exe$/i), [
				"-e",
				expect.any(String),
				expect.stringMatching(/[\\/]lib[\\/]index\.js$/i),
				"100",
				"30",
				expect.stringMatching(/opencode(?:\.[A-Z]+)?$/i),
			], expect.objectContaining({
				cwd: "C:\\vault",
				stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
				windowsHide: true,
			}));
			expect(spawn).toHaveBeenNthCalledWith(2, expect.stringMatching(/[\\/]windows-pty-job-host\.exe$/i), [
				String(process.pid),
				"1234",
			], expect.objectContaining({
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			}));
			job.stdout.emit("data", Buffer.from("ready\n"));
			expect((child.stdio[4] as { write: ReturnType<typeof vi.fn> }).write).toHaveBeenCalledWith("start\n");
		} finally {
			platform.mockRestore();
		}
	});

	it("launches a configured PowerShell script through powershell.exe", () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
		const child = createProcess();
		child.pid = 1234;
		const job = createProcess();
		job.pid = 5678;
		vi.mocked(spawn)
			.mockReturnValueOnce(child as unknown as ChildProcess)
			.mockReturnValueOnce(job as unknown as ChildProcess);

		try {
			new PtySession().spawn({ rows: 24, cols: 80, write: vi.fn(), writeln: vi.fn() } as unknown as Terminal, {
				opencodePath: "C:\\Users\\test\\opencode.ps1",
				cwd: "C:\\vault",
				args: ["--help"],
			});

			expect(spawn).toHaveBeenNthCalledWith(1, expect.stringMatching(/node\.exe$/i), [
				"-e",
				expect.any(String),
				expect.stringMatching(/[\\/]lib[\\/]index\.js$/i),
				"80",
				"24",
				expect.stringMatching(/powershell\.exe$/i),
				"-NoLogo",
				"-NoProfile",
				"-ExecutionPolicy",
				"Bypass",
				"-File",
				"C:\\Users\\test\\opencode.ps1",
				"--help",
			], expect.any(Object));
		} finally {
			platform.mockRestore();
		}
	});

	it("removes the terminal capability probe payload leaked by Windows ConPTY", () => {
		expect(stripWindowsConPtyProbeArtifact(
			"before+q4d73Gi=31337,s=1,v=1,a=q,t=d,f=24;AAAAafter"
		)).toBe("beforeafter");
		expect(stripWindowsConPtyProbeArtifact("before+q4d73after")).toBe("beforeafter");
	});

	it("stops a Windows PTY after an interrupt triggers TUI teardown", async () => {
		vi.useFakeTimers();
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
		const child = createProcess();
		child.pid = 1234;
		const job = createProcess();
		job.pid = 5678;
		vi.mocked(spawn)
			.mockReturnValueOnce(child as unknown as ChildProcess)
			.mockReturnValueOnce(job as unknown as ChildProcess);
		const terminal = { rows: 24, cols: 80, write: vi.fn(), writeln: vi.fn() };

		try {
			const session = new PtySession();
			session.spawn(terminal as unknown as Terminal, {
				opencodePath: "opencode",
				cwd: "C:\\vault",
				args: [],
			});
			session.writeStdin("\x03");
			child.stdout.emit("data", Buffer.from("\x1b[?2004l\x1b[?2031l"));

			expect(child.kill).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(100);
			expect(child.kill).toHaveBeenCalledOnce();
			job.stderr.emit("data", Buffer.from("Unable to read the Windows PTY host exit code\r\n"));
			child.emit("exit", null, "SIGTERM");
			expect(terminal.writeln).toHaveBeenCalledWith("\r\n[Process exited with code 0]\r\n");
			expect(terminal.write.mock.calls.flat().join("")).not.toContain("Unable to read");
		} finally {
			vi.useRealTimers();
			platform.mockRestore();
		}
	});

	it("waits for the Windows process tree to stop", async () => {
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
		const inheritedTerm = process.env.TERM;
		process.env.TERM = "dumb";
		const child = createProcess();
		child.pid = 1234;
		const job = createProcess();
		job.pid = 5678;
		const taskkill = createProcess();
		vi.mocked(spawn)
			.mockReturnValueOnce(child as unknown as ChildProcess)
			.mockReturnValueOnce(job as unknown as ChildProcess)
			.mockReturnValueOnce(taskkill as unknown as ChildProcess);
		const terminal = {
			rows: 30,
			cols: 100,
			write: vi.fn(),
			writeln: vi.fn(),
		};

		try {
			const session = new PtySession();
			session.spawn(terminal as unknown as Terminal, {
				opencodePath: "opencode",
				cwd: "C:\\vault",
				args: ["--help"],
				editorPort: 43210,
			});

			expect(spawn).toHaveBeenCalledWith(expect.stringMatching(/node\.exe$/i), [
				"-e",
				expect.stringMatching(/pendingWrites[\s\S]*handle\.resize\(cols, rows\)/),
				expect.stringMatching(/[\\/]lib[\\/]index\.js$/i),
				"100",
				"30",
				expect.stringMatching(/opencode(?:\.[A-Z]+)?$/i),
				"--help",
			], expect.objectContaining({
				cwd: "C:\\vault",
				stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
				windowsHide: true,
			}));
			expect(vi.mocked(spawn).mock.calls[0][2]?.env).toMatchObject({
				OPENCODE_EDITOR_SSE_PORT: "43210",
				TERM: "xterm-256color",
			});

			session.sendResize(terminal as unknown as Terminal);
			expect((child.stdio[3] as { write: ReturnType<typeof vi.fn> }).write).toHaveBeenLastCalledWith("100x30\n");
			session.writeStdin("hello");
			expect(child.stdin.write).toHaveBeenCalledWith("hello");

			let stopped = false;
			const stopping = session.kill().then(() => { stopped = true; });
			expect(spawn).toHaveBeenLastCalledWith("taskkill.exe", ["/pid", "1234", "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
			await Promise.resolve();
			expect(stopped).toBe(false);
			taskkill.emit("exit", 0, null);
			await Promise.resolve();
			expect(stopped).toBe(false);
			child.emit("exit", 0, null);
			job.emit("exit", 0, null);
			await stopping;
			expect(stopped).toBe(true);
		} finally {
			if (inheritedTerm === undefined) delete process.env.TERM;
			else process.env.TERM = inheritedTerm;
			platform.mockRestore();
		}
	});

	it("force-kills a Windows PTY host when taskkill does not finish", async () => {
		vi.useFakeTimers();
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
		const child = createProcess();
		child.pid = 1234;
		const job = createProcess();
		job.pid = 5678;
		const taskkill = createProcess();
		vi.mocked(spawn)
			.mockReturnValueOnce(child as unknown as ChildProcess)
			.mockReturnValueOnce(job as unknown as ChildProcess)
			.mockReturnValueOnce(taskkill as unknown as ChildProcess);
		const terminal = { rows: 24, cols: 80, write: vi.fn(), writeln: vi.fn() };

		try {
			const session = new PtySession();
			session.spawn(terminal as unknown as Terminal, {
				opencodePath: "opencode",
				cwd: "C:\\vault",
				args: [],
			});
			const stopping = session.kill();
			let stopped = false;
			void stopping.then(() => { stopped = true; });

			await vi.advanceTimersByTimeAsync(5000);
			expect(stopped).toBe(false);
			expect(child.kill).toHaveBeenCalled();
			expect(job.kill).toHaveBeenCalled();
			child.emit("exit", null, "SIGTERM");
			job.emit("exit", null, "SIGTERM");
			await stopping;
			expect(stopped).toBe(true);
		} finally {
			vi.useRealTimers();
			platform.mockRestore();
		}
	});
});
