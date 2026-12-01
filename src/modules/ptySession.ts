import { SynchronizedOutput } from "./synchronizedOutput";
import { Terminal } from "@xterm/xterm";
import { spawn, ChildProcess, execFileSync } from "child_process";
import { Notice } from "obsidian";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { materializeWindowsNodePty } from "../pty/windowsNodePty";
import { WINDOWS_PTY_JOB_HOST_BASE64 } from "../pty/windowsPtyJobHost";
import { createChildEnvironment, EnvironmentVariables, flatpakEnvironmentArgs } from "../utils/environment";
import { resolveOpencodeExecutable } from "../utils/opencodeExecutable";

const FLATPAK_OVERRIDE_COMMAND = "flatpak override --user --talk-name=org.freedesktop.Flatpak md.obsidian.Obsidian";
const WINDOWS_CONPTY_PROBE_ARTIFACT = "+q4d73Gi=31337,s=1,v=1,a=q,t=d,f=24;AAAA";
const WINDOWS_CONPTY_XTGETTCAP_ARTIFACT = "+q4d73";
const WINDOWS_TUI_TEARDOWN_SEQUENCES = ["\x1b[?2004l", "\x1b[?2031l"];

export function stripWindowsConPtyProbeArtifact(output: string): string {
	return output
		.split(WINDOWS_CONPTY_PROBE_ARTIFACT).join("")
		.split(WINDOWS_CONPTY_XTGETTCAP_ARTIFACT).join("");
}

// When the PTY proxy execs into `flatpak-spawn --host`, the host-side process
// has no controlling terminal, so the kernel never delivers SIGWINCH after
// TIOCSWINSZ (the winsize itself propagates, the signal does not). The TUI
// then keeps drawing at its startup size and overlaps itself on every
// terminal resize. This host-side supervisor polls the PTY winsize and
// forwards SIGWINCH explicitly, including to external editor descendants.
// Those children may start their own sessions, so signaling only the app PID
// or its process group does not reach them. It also tears the app down when the plugin
// kills the proxy, since nothing else carries the signal across the portal
// boundary. Must not contain single quotes (it is passed as one argv element
// to `sh -c`).
const FLATPAK_HOST_RESIZE_WRAPPER = `
token=$1
shift
# Dash redirects an asynchronous command stdin before applying 0<&0.
# Save the PTY first, then close the duplicate in both parent and child.
exec 3<&0
"$@" 0<&3 3<&- &
pid=$!
exec 3<&-
last=""
forward_resize() {
  kill -WINCH "$1" 2>/dev/null
  for child in $(ps -o pid= --ppid "$1" 2>/dev/null); do
    forward_resize "$child"
  done
}
trap 'kill -TERM "$pid" 2>/dev/null; exit 0' TERM INT HUP
while kill -0 "$pid" 2>/dev/null; do
  cur=$(stty size 2>/dev/null)
  if [ -n "$cur" ] && [ "$cur" != "$last" ]; then
    forward_resize "$pid"
    last="$cur"
  fi
  sleep 0.3
done
wait "$pid"
`;

const UNIX_PSEUDOTERMINAL_PY = `
import sys, os
import signal
import subprocess
from os import execvp, read, write, waitpid, waitstatus_to_exitcode
from fcntl import ioctl
from pty import fork
from termios import TIOCSWINSZ
from struct import pack, error as StructError
from selectors import DefaultSelector, EVENT_READ

_CHUNK_SIZE = 1024
_CMDIO = 3
_KILL_TOKEN = os.environ.get("OPENCODE_PTY_KILL_TOKEN", "")
_resize_buffer = b""

def forward_termination(signum, frame):
    # Killing the proxy closes the PTY master, but the kernel cannot carry a
    # hangup across the flatpak portal boundary to the host-side process.
    # The kill token identifies this session's host supervisor so pkill can
    # deliver SIGTERM to it (the supervisor then terminates the TUI).
    if _KILL_TOKEN:
        subprocess.Popen(["flatpak-spawn", "--host", "pkill", "--signal", "TERM", "-f", _KILL_TOKEN])
    sys.exit(0)

if _KILL_TOKEN:
    signal.signal(signal.SIGTERM, forward_termination)
    signal.signal(signal.SIGINT, forward_termination)

def write_all(fd, data):
    while data:
        data = data[write(fd, data):]

def main():
    pid, pty_fd = fork()
    if pid == 0:
        execvp(sys.argv[1], sys.argv[1:])

    initial_size = os.environ.get("OPENCODE_PTY_INITIAL_SIZE", "")
    if initial_size:
        try:
            rows, columns, pixel_width, pixel_height = (int(s) for s in initial_size.split("x"))
            ioctl(pty_fd, TIOCSWINSZ, pack("HHHH", rows, columns, pixel_width, pixel_height))
        except (ValueError, OSError):
            pass

    with DefaultSelector() as selector:
        selector.register(pty_fd, EVENT_READ, lambda: forward_pty(pty_fd))
        selector.register(0, EVENT_READ, lambda: forward_stdin(pty_fd))
        selector.register(_CMDIO, EVENT_READ, lambda: handle_resize(pty_fd))

        while True:
            events = selector.select()
            for key, _ in events:
                key.data()
            if not any(key.data for key in selector.get_map().values() if key.data):
                break

    waitstatus_to_exitcode(waitpid(pid, 0)[1])

def forward_pty(pty_fd):
    try:
        data = read(pty_fd, _CHUNK_SIZE)
    except OSError:
        data = b""
    if not data:
        sys.exit(0)
    write_all(1, data)

def forward_stdin(pty_fd):
    try:
        data = read(0, _CHUNK_SIZE)
    except OSError:
        data = b""
    if not data:
        sys.exit(0)
    write_all(pty_fd, data)

def handle_resize(pty_fd):
    global _resize_buffer
    try:
        data = read(_CMDIO, _CHUNK_SIZE)
    except OSError:
        data = b""
    if not data:
        return
    _resize_buffer += data
    while b"\\n" in _resize_buffer:
        line, _resize_buffer = _resize_buffer.split(b"\\n", 1)
        try:
            rows, columns, pixel_width, pixel_height = (
                int(s.strip()) for s in line.decode("UTF-8", "strict").split("x")
            )
            ioctl(pty_fd, TIOCSWINSZ, pack("HHHH", rows, columns, pixel_width, pixel_height))
        except (UnicodeDecodeError, ValueError, StructError, OSError):
            pass

if __name__ == "__main__":
    main()
`;

const WINDOWS_PTY_HOST_JS = String.raw`
const fs = require("fs");
const [ptyPath, colsText, rowsText, file, ...args] = process.argv.slice(1);
const pty = require(ptyPath);
let handle;
let ready = false;
let pendingResize;
let pendingWrites = [];
function start() {
  handle = pty.spawn(file, args, { env: process.env, cwd: process.cwd(),
    cols: Number(colsText), rows: Number(rowsText), useConpty: true, useConptyDll: true });
  handle.onData((data) => {
      if (!ready) {
        ready = true;
        if (pendingResize) handle.resize(pendingResize.cols, pendingResize.rows);
        pendingResize = undefined;
        for (const pendingWrite of pendingWrites) handle.write(pendingWrite);
        pendingWrites = [];
      }
      process.stdout.write(data);
    });
  handle.onExit((info) => process.exit(info.exitCode || 0));
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (data) => {
  if (ready) handle.write(data);
  else pendingWrites.push(data);
});
let pending = "";
fs.createReadStream(null, { fd: 3 }).setEncoding("utf8").on("data", (data) => {
  pending += data;
  let newline;
  while ((newline = pending.indexOf("\n")) >= 0) {
    const [cols, rows] = pending.slice(0, newline).split("x").map(Number);
    pending = pending.slice(newline + 1);
    if (cols > 0 && rows > 0) {
      if (ready) handle.resize(cols, rows);
      else pendingResize = { cols, rows };
    }
  }
});
fs.createReadStream(null, { fd: 4 }).once("data", start);
process.on("SIGTERM", () => {
  if (handle) handle.kill();
  else process.exit(0);
});
`;

let materializedWindowsPtyJobHost: string | null = null;

function materializeWindowsPtyJobHost(): string {
	if (materializedWindowsPtyJobHost) return materializedWindowsPtyJobHost;
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-opencode-job-"));
	const executable = path.join(directory, "windows-pty-job-host.exe");
	fs.writeFileSync(executable, Buffer.from(WINDOWS_PTY_JOB_HOST_BASE64, "base64"), { flag: "wx", mode: 0o700 });
	materializedWindowsPtyJobHost = executable;
	return executable;
}

export interface PtySessionOptions {
	opencodePath: string;
	cwd: string;
	args: string[];
	environmentVariables?: EnvironmentVariables;
	editorPort?: number;
}

function unixTerminalSize(terminal: Terminal): string {
	const clamp = (value: number, minimum: number) => {
		const integer = Number.isFinite(value) ? Math.round(value) : minimum;
		return Math.min(65535, Math.max(minimum, integer));
	};
	return [
		clamp(terminal.rows, 1),
		clamp(terminal.cols, 1),
		clamp(terminal.element?.clientWidth ?? 0, 0),
		clamp(terminal.element?.clientHeight ?? 0, 0),
	].join("x");
}

enum PtyBackend {
	Unix,
	WindowsConPty,
}

function childExit(child: ChildProcess | null): Promise<void> {
	if (!child || !child.pid || child.exitCode != null || child.signalCode != null) return Promise.resolve();
	return new Promise((resolve) => {
		const finish = () => {
			child.removeListener("exit", finish);
			resolve();
		};
		child.once("exit", finish);
	});
}

function childClose(child: ChildProcess): Promise<void> {
	if (!child.pid || child.exitCode != null || child.signalCode != null) return Promise.resolve();
	return new Promise((resolve) => {
		child.once("close", resolve);
	});
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
	return new Promise((resolve) => {
		const timeoutWindow = window;
		const timeout = timeoutWindow.setTimeout(() => resolve(null), timeoutMs);
		promise.then((value) => {
			timeoutWindow.clearTimeout(timeout);
			resolve(value);
		}, () => {
			timeoutWindow.clearTimeout(timeout);
			resolve(null);
		});
	});
}

export class PtySession {
	ptyProcess: ChildProcess | null = null;
	private backend: PtyBackend | null = null;
	private output: SynchronizedOutput | null = null;
	private windowsJobProcess: ChildProcess | null = null;
	private windowsInterruptPending = false;
	private windowsInterruptResetTimer: number | null = null;
	private windowsGracefulExitRequested = false;

	spawn(terminal: Terminal, options: PtySessionOptions): void {
		this.windowsGracefulExitRequested = false;
		if (process.platform === "win32") {
			const windowsBuild = Number(os.release().split(".")[2]);
			if (Number.isFinite(windowsBuild) && windowsBuild > 0 && windowsBuild < 18362) {
				terminal.writeln("\r\nOpenCode requires Windows 10 version 1903 (build 18362) or later for the packaged ConPTY backend.\r\n");
				return;
			}
		}

		// Resolve executable path, searching common user-local bin directories
		// that may not be in process.env.PATH (desktop-launched Electron apps
		// don't read shell init files like .bashrc / .zshrc).
		let executable = resolveOpencodeExecutable(options.opencodePath);
		let args = [...options.args];
		if (process.platform === "win32" && /\.ps1$/i.test(executable)) {
			args = ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", executable, ...args];
			executable = resolveOpencodeExecutable("powershell.exe");
		}

		const isFlatpak = process.platform !== "win32" && (fs.existsSync("/.flatpak-info") || process.env.FLATPAK_ID);
		// xterm supports RGB. Desktop and Flatpak launches may lack this hint.
		const environmentVariables = { COLORTERM: "truecolor", ...options.environmentVariables };
		// Unique per-session token embedded in the host wrapper's command line;
		// lets the proxy tear the host process down when the plugin kills the
		// PTY (no signal path exists across the flatpak portal boundary).
		const killToken = `opencode-pty-${Date.now()}-${Math.random().toString(36).slice(2)}`;
		if (isFlatpak) {
			const hostEnvironment = {
				...environmentVariables,
				TERM: "xterm-256color",
				...(options.editorPort ? { OPENCODE_EDITOR_SSE_PORT: String(options.editorPort) } : {}),
			};
			// Wrap the host command so SIGWINCH is forwarded on resize; the
			// kernel cannot deliver it across the flatpak portal boundary.
			args = ["--host", ...flatpakEnvironmentArgs(hostEnvironment), "sh", "-c", FLATPAK_HOST_RESIZE_WRAPPER.trim(), "opencode-host-wrapper", killToken, executable, ...args];
			executable = "flatpak-spawn";
		}

		// Augment PATH so the Python PTY proxy's execvp can find the binary
		const env = createChildEnvironment(process.env, isFlatpak ? {} : environmentVariables);
		env.TERM = "xterm-256color";
		if (options.editorPort) {
			env.OPENCODE_EDITOR_SSE_PORT = String(options.editorPort);
		}
		// pty.fork() starts at 0x0, which the TUI cannot use. Apply both
		// the cell grid and DOM pixel dimensions before the app starts so
		// terminal image renderers can preserve their aspect ratio.
		env.OPENCODE_PTY_INITIAL_SIZE = unixTerminalSize(terminal);
		if (isFlatpak) {
			env.OPENCODE_PTY_KILL_TOKEN = killToken;
		}

		let ptyProcess: ChildProcess;
		if (process.platform === "win32") {
			this.backend = PtyBackend.WindowsConPty;
			let windowsPtyProcess: ChildProcess | null = null;
			const nodeExecutable = resolveOpencodeExecutable("node.exe");
			let nodeArchitecture: string;
			try {
				nodeArchitecture = execFileSync(nodeExecutable, ["-p", "process.arch"], {
					encoding: "utf8",
					windowsHide: true,
				}).trim();
			} catch (error) {
				terminal.writeln(`\r\nOpenCode Windows PTY requires Node.js on PATH: ${String(error)}\r\n`);
				return;
			}
			if (nodeArchitecture !== "x64" && nodeArchitecture !== "arm64") {
				terminal.writeln(`\r\nUnsupported Windows Node.js architecture: ${nodeArchitecture}\r\n`);
				return;
			}
			try {
				ptyProcess = windowsPtyProcess = spawn(nodeExecutable, [
					"-e",
					WINDOWS_PTY_HOST_JS,
					materializeWindowsNodePty(nodeArchitecture),
					String(Math.min(32767, Math.max(1, terminal.cols))),
					String(Math.min(32767, Math.max(1, terminal.rows))),
					executable,
					...args,
				], {
					cwd: options.cwd,
					env,
					stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
					windowsHide: true,
				});
				if (!ptyProcess.pid) throw new Error("Windows PTY host did not return a process ID");
				const jobProcess = spawn(materializeWindowsPtyJobHost(), [String(process.pid), String(ptyProcess.pid)], {
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
				});
				this.windowsJobProcess = jobProcess;
				let jobReady = false;
				jobProcess.stdout?.once("data", () => {
					jobReady = true;
					const startPipe = ptyProcess.stdio?.[4] as import("stream").Writable | undefined;
					startPipe?.write("start\n");
				});
				jobProcess.stderr?.on("data", (chunk: Buffer) => {
					const message = chunk.toString();
					if (!message.includes("Unable to read the Windows PTY host exit code")) terminal.write(chunk);
				});
				jobProcess.once("error", (error) => {
					terminal.writeln(`\r\nUnable to secure the OpenCode process tree: ${error.message}\r\n`);
					ptyProcess.kill();
				});
				jobProcess.once("exit", (code) => {
					if (this.windowsJobProcess === jobProcess) this.windowsJobProcess = null;
					if (!jobReady && code !== 0) {
						terminal.writeln(`\r\nUnable to secure the OpenCode process tree (job host exited with code ${code}).\r\n`);
						ptyProcess.kill();
					}
				});
			} catch (error) {
				windowsPtyProcess?.kill();
				this.windowsJobProcess?.kill();
				this.windowsJobProcess = null;
				this.backend = null;
				const message = error instanceof Error ? error.message : String(error);
				terminal.writeln(`\r\nUnable to start the OpenCode Windows PTY: ${message}\r\n`);
				return;
			}
		} else {
			this.backend = PtyBackend.Unix;
			ptyProcess = spawn(resolveOpencodeExecutable("python3"), ["-c", UNIX_PSEUDOTERMINAL_PY, executable, ...args], {
				cwd: options.cwd,
				env,
				stdio: ["pipe", "pipe", "pipe", "pipe"],
			});
		}
		this.ptyProcess = ptyProcess;
		this.output?.dispose();
		const synchronizedOutput = new SynchronizedOutput(data => terminal.write(data), terminal.element?.ownerDocument?.defaultView ?? window);
		this.output = synchronizedOutput;

		ptyProcess.stdout?.on("data", (chunk: Buffer) => {
			const str = chunk.toString();
			if (str.includes("org.freedesktop.DBus.Error.ServiceUnknown")) {
				new Notice(`Additional sandbox permissions are required. Run '${FLATPAK_OVERRIDE_COMMAND}' on your host system to allow command execution.`, 15000);
			}
			const output = this.backend === PtyBackend.WindowsConPty ? stripWindowsConPtyProbeArtifact(str) : chunk;
			if (output.length > 0) synchronizedOutput.push(typeof output === "string" ? Buffer.from(output) : output);
			if (
				this.backend === PtyBackend.WindowsConPty &&
				this.windowsInterruptPending &&
				WINDOWS_TUI_TEARDOWN_SEQUENCES.every((sequence) => str.includes(sequence))
			) {
				this.windowsInterruptPending = false;
				if (this.windowsInterruptResetTimer !== null) {
					window.clearTimeout(this.windowsInterruptResetTimer);
					this.windowsInterruptResetTimer = null;
				}
				window.setTimeout(() => {
					if (this.ptyProcess !== ptyProcess) return;
					this.windowsGracefulExitRequested = true;
					ptyProcess.kill();
				}, 100);
			}
		});

		ptyProcess.stderr?.on("data", (chunk: Buffer) => {
			const str = chunk.toString();
			console.error("PTY stderr:", str);
			if (this.backend === PtyBackend.WindowsConPty) {
				terminal.write(chunk);
			}
			if (str.includes("org.freedesktop.DBus.Error.ServiceUnknown")) {
				new Notice(`Additional sandbox permissions are required. Run '${FLATPAK_OVERRIDE_COMMAND}' on your host system to allow command execution.`, 15000);
			}
		});

		ptyProcess.on("exit", (code, signal) => {
			synchronizedOutput.flush();
			synchronizedOutput.dispose();
			if (this.ptyProcess === ptyProcess) {
				const exitStatus = this.windowsGracefulExitRequested ? 0 : code ?? signal;
				this.clearWindowsInterrupt();
				this.windowsGracefulExitRequested = false;
				terminal.writeln(`\r\n[Process exited with code ${exitStatus}]\r\n`);
				this.ptyProcess = null;
			}
		});

		ptyProcess.on("error", (err) => {
			terminal.writeln(`\r\nError: ${err.message}\r\n`);
		});

	}

	async kill(): Promise<void> {
		this.output?.dispose();
		this.output = null;
		this.clearWindowsInterrupt();
		this.windowsGracefulExitRequested = false;
		const windowsJobProcess = this.windowsJobProcess;
		this.windowsJobProcess = null;
		if (this.ptyProcess) {
			const ptyProcess = this.ptyProcess;
			this.ptyProcess = null;
			if (this.backend === PtyBackend.WindowsConPty && ptyProcess.pid) {
				const ptyExited = childExit(ptyProcess);
				const jobExited = childExit(windowsJobProcess);
				const taskkillSucceeded = await new Promise<boolean>((resolve) => {
					const timeoutWindow = window;
					let settled = false;
					let taskkill: ChildProcess | null = null;
					const finish = (succeeded: boolean) => {
						if (settled) return;
						settled = true;
						timeoutWindow.clearTimeout(timeout);
						if (!succeeded) taskkill?.kill();
						resolve(succeeded);
					};
					const timeout = timeoutWindow.setTimeout(() => finish(false), 5000);
					try {
						taskkill = spawn("taskkill.exe", ["/pid", String(ptyProcess.pid), "/T", "/F"], {
							stdio: "ignore",
							windowsHide: true,
						});
						taskkill.once("error", () => finish(false));
						taskkill.once("exit", (code) => finish(code === 0));
					} catch {
						finish(false);
					}
				});

				if (!taskkillSucceeded) ptyProcess.kill();
				windowsJobProcess?.kill();
				const confirmed = await withTimeout(Promise.all([ptyExited, jobExited]), 5000);
				if (!confirmed) {
					ptyProcess.kill();
					windowsJobProcess?.kill();
					throw new Error(`Windows PTY process tree ${ptyProcess.pid} did not exit after forced shutdown`);
				}
				return;
			} else {
				const ptyClosed = childClose(ptyProcess);
				ptyProcess.kill();
				windowsJobProcess?.kill();
				if (!await withTimeout(ptyClosed.then(() => true), 5000)) {
					ptyProcess.kill("SIGKILL");
					await withTimeout(ptyClosed, 1000);
				}
			}
		}
		windowsJobProcess?.kill();
	}

	getStdin(): import("stream").Writable | null {
		return this.ptyProcess?.stdin ?? null;
	}

	writeStdin(data: string): void {
		if (this.ptyProcess?.stdin) {
			if (this.backend === PtyBackend.WindowsConPty && data.includes("\x03")) {
				this.windowsInterruptPending = true;
				if (this.windowsInterruptResetTimer !== null) window.clearTimeout(this.windowsInterruptResetTimer);
				this.windowsInterruptResetTimer = window.setTimeout(() => {
					this.windowsInterruptPending = false;
					this.windowsInterruptResetTimer = null;
				}, 3000);
			}
			this.ptyProcess.stdin.write(data);
		}
	}

	private clearWindowsInterrupt(): void {
		this.windowsInterruptPending = false;
		if (this.windowsInterruptResetTimer !== null) {
			window.clearTimeout(this.windowsInterruptResetTimer);
			this.windowsInterruptResetTimer = null;
		}
	}

	sendResize(terminal: Terminal): void {
		if (!this.ptyProcess) return;
		const { rows, cols } = terminal;
		if (this.backend === PtyBackend.WindowsConPty) {
			const cmdio = this.ptyProcess.stdio?.[3] as import("stream").Writable | undefined;
			cmdio?.write(`${cols}x${rows}\n`);
			return;
		}
		const cmdio = this.ptyProcess.stdio?.[3] as import("stream").Writable | undefined;
		if (cmdio && typeof cmdio.write === "function") {
			cmdio.write(`${unixTerminalSize(terminal)}\n`);
		}
	}

}
