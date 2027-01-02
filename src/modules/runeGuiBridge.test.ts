import { afterEach, describe, expect, it, vi } from "vitest";
import * as http from "node:http";
import { RuneGuiBridge } from "./runeGuiBridge";
import { RuneGuiPluginAdapter } from "./webHostAdapter";
import { buildRuneGuiPluginFiles } from "./runeGuiPluginFiles";

function httpCall(options: {
	port: number;
	path: string;
	method?: string;
	headers?: Record<string, string>;
	body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
	return new Promise((resolve, reject) => {
		const req = http.request({
			hostname: "127.0.0.1",
			port: options.port,
			path: options.path,
			method: options.method ?? "GET",
			headers: options.headers ?? {},
		}, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk: Buffer | string) => {
				chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
			});
			res.on("end", () => {
				resolve({
					status: res.statusCode ?? 0,
					headers: res.headers,
					body: Buffer.concat(chunks).toString("utf8"),
				});
			});
		});
		req.on("error", reject);
		if (options.body) req.write(options.body);
		req.end();
	});
}

describe("RuneGuiBridge", () => {
	const bridges: RuneGuiBridge[] = [];

	afterEach(async () => {
		while (bridges.length > 0) {
			await bridges.pop()!.stop();
		}
	});

	it("enforces loopback CORS origin pinning and per-launch token authentication", async () => {
		const bridge = new RuneGuiBridge();
		bridges.push(bridge);
		const { port, token } = await bridge.start();
		bridge.setAllowedOrigin("http://127.0.0.1:41000");

		// Reject external origin
		const badOrigin = await httpCall({
			port,
			path: "/poll",
			method: "OPTIONS",
			headers: { Origin: "https://evil.example" },
		});
		expect(badOrigin.status).toBe(403);

		// Reject wrong loopback port when pinned
		const wrongPort = await httpCall({
			port,
			path: "/poll",
			method: "OPTIONS",
			headers: { Origin: "http://127.0.0.1:49999" },
		});
		expect(wrongPort.status).toBe(403);

		// Allow pinned loopback origin preflight
		const preflight = await httpCall({
			port,
			path: "/event",
			method: "OPTIONS",
			headers: { Origin: "http://127.0.0.1:41000" },
		});
		expect(preflight.status).toBe(204);
		expect(preflight.headers["access-control-allow-origin"]).toBe("http://127.0.0.1:41000");

		// Reject missing or invalid token
		const unauth = await httpCall({
			port,
			path: "/event",
			method: "POST",
			headers: {
				Origin: "http://127.0.0.1:41000",
				"X-Obsidian-Token": "wrong-token",
			},
			body: JSON.stringify({ type: "ready" }),
		});
		expect(unauth.status).toBe(401);

		// Accept valid token
		const ok = await httpCall({
			port,
			path: "/event",
			method: "POST",
			headers: {
				Origin: "http://127.0.0.1:41000",
				"X-Obsidian-Token": token,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ type: "ready", pluginVersion: "1.0.0" }),
		});
		expect(ok.status).toBe(200);
		expect(bridge.isConnected()).toBe(true);
		expect(bridge.getPluginVersion()).toBe("1.0.0");
	});

	it("dispatches open-link and edit-draft events and completes long-poll RPC commands", async () => {
		const onOpenLink = vi.fn();
		const onEditDraftRequested = vi.fn();
		const bridge = new RuneGuiBridge({ onOpenLink, onEditDraftRequested });
		bridges.push(bridge);
		const { port, token } = await bridge.start();
		const authHeaders = {
			Origin: "http://127.0.0.1:42000",
			"X-Obsidian-Token": token,
			"Content-Type": "application/json",
		};

		await httpCall({
			port,
			path: "/event",
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({
				type: "open-link",
				href: "Notes/hello.md:12:3",
				sessionId: "ses_1",
			}),
		});
		expect(onOpenLink).toHaveBeenCalledWith(expect.objectContaining({
			href: "Notes/hello.md:12:3",
			sessionId: "ses_1",
		}));

		await httpCall({
			port,
			path: "/event",
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({
				type: "edit-draft-requested",
				sessionId: "ses_1",
				directory: "/vault",
				text: "Current prompt",
			}),
		});
		expect(onEditDraftRequested).toHaveBeenCalledWith({
			sessionId: "ses_1",
			directory: "/vault",
			text: "Current prompt",
		});

		// Start a long-poll request, then issue attachFile from Obsidian side.
		const pollPromise = httpCall({
			port,
			path: "/poll",
			method: "GET",
			headers: authHeaders,
		});

		const attachPromise = bridge.attachFile({
			path: "Notes/hello.md",
			startLine: 5,
			stopLine: 9,
		});

		const pollRes = await pollPromise;
		expect(pollRes.status).toBe(200);
		const payload = JSON.parse(pollRes.body) as { commands: Array<{ id: string; type: string; payload: Record<string, unknown> }> };
		expect(payload.commands).toHaveLength(1);
		expect(payload.commands[0].type).toBe("attach-file");
		expect(payload.commands[0].payload).toMatchObject({
			path: "Notes/hello.md",
			startLine: 5,
			stopLine: 9,
		});

		await httpCall({
			port,
			path: "/result",
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({
				id: payload.commands[0].id,
				ok: true,
				data: { attachmentId: "att-1" },
			}),
		});

		expect(await attachPromise).toBe("att-1");
	});

	it("routes partial-line selections through attachQuote and emits ESM Psychoscript plugin files", async () => {
		const files = buildRuneGuiPluginFiles();
		expect(files["gui/init.js"]).toContain('import { defineWindow } from "@opencode/plugin";');
		expect(files["gui/init.js"]).toContain("export default defineWindow(");
		expect(files["gui/init.js"]).toContain("ctx.AddLinkHandler(");
		expect(files["gui/init.js"]).toContain("ctx.AddFileViewer(");
		expect(files["gui/init.js"]).toContain("body: JSON.stringify(");
		expect(files["gui/init.js"]).not.toContain('require("@opencode/plugin")');

		const bridge = new RuneGuiBridge();
		bridges.push(bridge);
		const { port, token } = await bridge.start();
		const authHeaders = {
			Origin: "http://127.0.0.1:42000",
			"X-Obsidian-Token": token,
			"Content-Type": "application/json",
		};
		await httpCall({
			port,
			path: "/event",
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ type: "ready", pluginVersion: "1.0.0" }),
		});

		const adapter = new RuneGuiPluginAdapter(() => bridge);
		const pollPromise = httpCall({ port, path: "/poll", method: "GET", headers: authHeaders });
		const quotePromise = adapter.insertDraftContext({
			filePath: "community plugins/Folder notes.md",
			lineStart: 7,
			lineEnd: 7,
			text: "First half of line",
			partialLine: true,
		});
		const pollRes = await pollPromise;
		const payload = JSON.parse(pollRes.body) as { commands: Array<{ id: string; type: string; payload: Record<string, unknown> }> };
		expect(payload.commands[0].type).toBe("attach-quote");
		expect(payload.commands[0].payload).toMatchObject({
			text: "First half of line",
			label: "Folder notes.md:7",
			source: "community plugins/Folder notes.md:7",
		});
		await httpCall({
			port,
			path: "/result",
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ id: payload.commands[0].id, ok: true, data: { attached: true } }),
		});
		expect(await quotePromise).toBe(true);
	});
});
