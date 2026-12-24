#!/usr/bin/env node
// Deterministic console peer: no OpenCode profile, network, or credentials.
if (process.argv.includes("--help")) {
	console.log("opencode [project]  start opencode tui");
	process.exit(0);
}
const sixel = Buffer.from("G1AwOzE7MHEiMTsxOzMyOzE2IzA7MjsxMDA7MDswIzE7Mjs5MzswOzcjMjsyOzg3OzA7MTMjMzsyOzgwOzA7MjAjNDsyOzczOzA7MjcjNTsyOzY3OzA7MzMjNjsyOzYwOzA7NDAjNzsyOzUzOzA7NDcjODsyOzQ3OzA7NTMjOTsyOzQwOzA7NjAjMTA7MjszMzswOzY3IzExOzI7Mjc7MDs3MyMxMjsyOzIwOzA7ODAjMTM7MjsxMzswOzg3IzE0OzI7NzswOzkzIzE1OzI7MDswOzEwMCMwITMyQCQjMSEzMkEkIzIhMzJDJCMzITMyRyQjNCEzMk8kIzUhMzJfLSM2ITMyQCQjNyEzMkEkIzghMzJDJCM5ITMyRyQjMTAhMzJPJCMxMSEzMl8tIzEyITMyQCQjMTMhMzJBJCMxNCEzMkMkIzE1ITMyRy0bXA==", "base64");
const titles = ["Skills", "Select model", "Sessions"];
let current = 0, input = "", ready = false;
let sixelSupported = null, windowPixels = null, cellPixels = null, pressed = null;
process.stdin.setRawMode(true);
process.stdin.resume();
function draw() {
	process.stdout.write(`\x1b[2;1H${titles[current]}                         esc\x1b[K\x1b[4;1H  alpha  first item\x1b[K\x1b[5;1H  beta   second item with description\x1b[K\x1b[7;1H\x1b[K`);
}
function finish() {
	if (ready) return;
	ready = true;
	process.stdout.write("\x1b[2J\x1b[H\x1b[?1000h\x1b[?1006h");
	if (sixelSupported && windowPixels && cellPixels) process.stdout.write("\x1b[10;1H" + sixel);
	draw();
	process.stdout.write("\x1b[14;1HNEGOTIATED:" + JSON.stringify({ sixel: sixelSupported, window: windowPixels, cell: cellPixels }));
	process.stdout.write("\x1b[8;1HPROTOCOL_READY");
}
function receive(sequence) {
	if (!ready) {
		const da = /^\x1b\[\?([\d;]+)c$/.exec(sequence);
		const pixels = /^\x1b\[([46]);(\d+);(\d+)t$/.exec(sequence);
		if (da) sixelSupported = da[1].split(";").includes("4");
		if (pixels && Number(pixels[2]) > 0 && Number(pixels[3]) > 0) {
			if (pixels[1] === "4") windowPixels = [Number(pixels[2]), Number(pixels[3])];
			else cellPixels = [Number(pixels[2]), Number(pixels[3])];
		}
		if (sixelSupported !== null && windowPixels && cellPixels) finish();
		return;
	}
	const mouse = /^\x1b\[<0;(\d+);(\d+)([Mm])$/.exec(sequence);
	if (mouse) {
		if (mouse[3] === "M") pressed = [mouse[1], mouse[2]];
		else {
			if (pressed && pressed[0] === mouse[1] && pressed[1] === mouse[2] && mouse[2] === "5") {
				process.stdout.write(`\x1b[7;1HCLICKED:${titles[current]}:beta\x1b[K`);
			}
			pressed = null;
		}
	} else if (sequence === "n") {
		current = (current + 1) % titles.length;
		pressed = null;
		draw();
	}
}
process.stdin.on("data", data => {
	input += data.toString();
	while (input) {
		if (input[0] === "\x1b") {
			if (input.length === 1 || input === "\x1b[") break;
			const sequence = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(input);
			if (!sequence && /^\x1b\[[0-?]*[ -/]*$/.test(input)) break;
			if (sequence) {
				receive(sequence[0]);
				input = input.slice(sequence[0].length);
				continue;
			}
		}
		receive(input[0]);
		input = input.slice(1);
	}
});
process.stdout.write("\x1b[c\x1b[14t\x1b[16t");
setTimeout(finish, 1500);
