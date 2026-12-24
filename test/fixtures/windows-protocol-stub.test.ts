import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, expect, it } from "vitest";

const peers = new Set<ChildProcessWithoutNullStreams>();
afterEach(async () => {
	await Promise.all([...peers].map(peer => new Promise<void>(resolve => {
		if (peer.exitCode !== null || peer.signalCode !== null) return resolve();
		peer.once("exit", () => resolve());
		peer.kill();
	})));
	peers.clear();
});

function startPeer() {
	// Supply raw-mode setup for a pipe-driven protocol contract. This does not
	// exercise a PTY, ConPTY, xterm, or browser pointer delivery.
	const peer = spawn(process.execPath, ["-e",
		"process.stdin.setRawMode = () => {}; require('./test/fixtures/windows-protocol-stub.cjs')"],
	{ stdio: "pipe" });
	peers.add(peer);
	let output = "";
	peer.stdout.on("data", data => { output += data.toString(); });
	return {
		write: (input: string) => peer.stdin.write(input),
		output: () => output,
		wait: async (text: string) => {
			await expect.poll(() => output, { timeout: 3000 }).toContain(text);
		},
	};
}

it("requires SIXEL, window pixels and cell pixels before reporting successful negotiation", async () => {
	const peer = startPeer();
	await peer.wait("\x1b[c");
	peer.write("\x1b[?62;4;9;22c");
	await peer.wait("\x1b[14t");
	await peer.wait("\x1b[16t");
	peer.write("\x1b[4;462;826t\x1b[6;14;14t");
	await peer.wait("PROTOCOL_READY");
	await peer.wait('NEGOTIATED:{"sixel":true,"window":[462,826],"cell":[14,14]}');
});

it("requires matching press and release coordinates and accepts fragmented mouse input", async () => {
	const peer = startPeer();
	await peer.wait("\x1b[c");
	peer.write("\x1b[?62;4;9;22c\x1b[4;462;826t\x1b[6;14;14t");
	await peer.wait("PROTOCOL_READY");
	peer.write("\x1b[<0;5;5mn");
	await peer.wait("Select model");
	expect(peer.output()).not.toContain("CLICKED:");
	peer.write("\x1b[<0;4;5M\x1b[<0;5;5mn");
	await peer.wait("Sessions");
	expect(peer.output()).not.toContain("CLICKED:");
	peer.write("\x1b[<0;5;");
	peer.write("5M\x1b[<0;");
	peer.write("5;5m");
	await peer.wait("CLICKED:Sessions:beta");
});

it("does not emit an image when the terminal never returns pixel dimensions", async () => {
	const peer = startPeer();
	await peer.wait("\x1b[c");
	peer.write("\x1b[?62;4;9;22c");
	await peer.wait("PROTOCOL_READY");
	expect(peer.output()).toContain('NEGOTIATED:{"sixel":true,"window":null,"cell":null}');
	expect(peer.output()).not.toContain("\x1bP0;1;0q");
});

it("does not emit an image when device attributes omit SIXEL", async () => {
	const peer = startPeer();
	await peer.wait("\x1b[c");
	peer.write("\x1b[?1;0c\x1b[4;462;826t\x1b[6;14;14t");
	await peer.wait("PROTOCOL_READY");
	expect(peer.output()).toContain('NEGOTIATED:{"sixel":false,"window":[462,826],"cell":[14,14]}');
	expect(peer.output()).not.toContain("\x1bP0;1;0q");
});
