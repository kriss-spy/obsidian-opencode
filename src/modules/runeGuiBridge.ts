import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import { clearTimeout as nodeClearTimeout, setTimeout as nodeSetTimeout } from "node:timers";
import { isLoopbackHttpUrl } from "./opencodeService";

export type RuneGuiBridgeStatus = "stopped" | "waiting" | "connected";

export interface RuneOpenLinkEvent {
	href: string;
	base?: string;
	sessionId?: string | null;
	directory?: string | null;
	background?: boolean;
}

export interface RuneEditDraftRequestEvent {
	sessionId: string | null;
	directory: string | null;
	text: string;
}

export interface RuneThemeChangedEvent {
	themeId: string | null;
	scheme: string | null;
}

export interface RuneGuiBridgeCallbacks {
	onStatusChanged?: (status: RuneGuiBridgeStatus) => void;
	onOpenLink?: (event: RuneOpenLinkEvent) => void | Promise<void>;
	onEditDraftRequested?: (event: RuneEditDraftRequestEvent) => void | Promise<void>;
	onThemeChanged?: (event: RuneThemeChangedEvent) => void;
}

export interface RuneDraftSnapshot {
	text: string;
	sessionId: string | null;
	directory: string | null;
	isEmpty: boolean;
}

export interface RuneSetDraftResult {
	text: string;
	matched: boolean;
	sessionId: string | null;
}

export interface RuneAttachFilePayload {
	path: string;
	startLine?: number;
	stopLine?: number;
	comment?: string;
	preview?: string;
	origin?: "file" | "review";
	focus?: boolean;
}

export interface RuneAttachQuotePayload {
	text: string;
	label?: string;
	source?: string;
	focus?: boolean;
}

interface QueuedCommand {
	id: string;
	type: string;
	payload: Record<string, unknown>;
}

interface PendingCommand {
	resolve: (data: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof nodeSetTimeout>;
}

interface PollWaiter {
	res: http.ServerResponse;
	timer: ReturnType<typeof nodeSetTimeout>;
	origin: string | null;
}

const MAX_BODY_BYTES = 5 * 1024 * 1024;
const LONG_POLL_MS = 15_000;
const CONNECTION_STALE_MS = 45_000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeTokenEquals(actual: string, expected: string): boolean {
	if (!actual || !expected) return false;
	const left = Buffer.from(actual, "utf8");
	const right = Buffer.from(expected, "utf8");
	if (left.length !== right.length) return false;
	return timingSafeEqual(left, right);
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		let tooLarge = false;
		req.on("data", (chunk: Buffer | string) => {
			if (tooLarge) return;
			const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			total += buf.length;
			if (total > MAX_BODY_BYTES) {
				tooLarge = true;
				reject(new Error("Request body too large."));
				return;
			}
			chunks.push(buf);
		});
		req.on("end", () => {
			if (!tooLarge) {
				resolve(Buffer.concat(chunks).toString("utf8"));
			}
		});
		req.on("error", reject);
	});
}

export class RuneGuiBridge {
	private server: http.Server | null = null;
	private port = 0;
	private token = "";
	private allowedOrigin: string | null = null;
	private status: RuneGuiBridgeStatus = "stopped";
	private lastContactAt = 0;
	private pluginVersion: string | null = null;
	private commandQueue: QueuedCommand[] = [];
	private pendingCommands = new Map<string, PendingCommand>();
	private pollWaiters: PollWaiter[] = [];
	private readonly callbacks: RuneGuiBridgeCallbacks;

	constructor(callbacks: RuneGuiBridgeCallbacks = {}) {
		this.callbacks = callbacks;
	}

	getPort(): number {
		return this.port;
	}

	getToken(): string {
		return this.token;
	}

	getPluginVersion(): string | null {
		return this.pluginVersion;
	}

	setAllowedOrigin(origin: string | null): void {
		if (!origin) {
			this.allowedOrigin = null;
			return;
		}
		try {
			const parsed = new URL(origin);
			this.allowedOrigin = isLoopbackHttpUrl(parsed.origin) ? parsed.origin : null;
		} catch {
			this.allowedOrigin = null;
		}
	}

	getStatus(): RuneGuiBridgeStatus {
		if (this.status === "connected" && this.lastContactAt > 0 && Date.now() - this.lastContactAt > CONNECTION_STALE_MS) {
			this.updateStatus("waiting");
		}
		return this.status;
	}

	isConnected(): boolean {
		return this.getStatus() === "connected";
	}

	async start(): Promise<{ port: number; token: string }> {
		if (this.server && this.port > 0) {
			return { port: this.port, token: this.token };
		}
		this.token = randomBytes(32).toString("hex");
		const server = http.createServer((req, res) => {
			void this.handleRequest(req, res);
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				server.removeListener("error", reject);
				resolve();
			});
		});
		const address = server.address();
		if (!address || typeof address === "string") {
			server.close();
			throw new Error("Could not bind Rune GUI bridge to loopback port.");
		}
		this.server = server;
		this.port = address.port;
		this.updateStatus("waiting");
		return { port: this.port, token: this.token };
	}

	async stop(): Promise<void> {
		const server = this.server;
		this.server = null;
		this.port = 0;
		this.token = "";
		this.lastContactAt = 0;
		this.pluginVersion = null;

		for (const waiter of this.pollWaiters.splice(0)) {
			nodeClearTimeout(waiter.timer);
			try {
				waiter.res.writeHead(200, this.corsHeaders(waiter.origin));
				waiter.res.end(JSON.stringify({ commands: [] }));
			} catch {
				// Ignore write errors on shutdown.
			}
		}

		for (const [id, pending] of this.pendingCommands.entries()) {
			nodeClearTimeout(pending.timer);
			pending.reject(new Error("Rune GUI bridge stopped."));
			this.pendingCommands.delete(id);
		}
		this.commandQueue = [];
		this.updateStatus("stopped");

		if (server) {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
			});
		}
	}

	async sendCommand<T>(type: string, payload: Record<string, unknown> = {}, timeoutMs = 4_000): Promise<T> {
		if (!this.server || !this.isConnected()) {
			throw new Error("Rune GUI plugin is not connected.");
		}
		const id = randomUUID();
		return new Promise<T>((resolve, reject) => {
			const timer = nodeSetTimeout(() => {
				this.pendingCommands.delete(id);
				reject(new Error(`Timed out waiting for Rune GUI plugin (${type}).`));
			}, timeoutMs);
			this.pendingCommands.set(id, {
				resolve: (data) => resolve(data as T),
				reject,
				timer,
			});
			this.commandQueue.push({ id, type, payload });
			this.flushPollWaiters();
		});
	}

	async getDraft(): Promise<RuneDraftSnapshot> {
		return this.sendCommand<RuneDraftSnapshot>("get-draft", {});
	}

	async setDraft(text: string, options: { expectedSessionId?: string | null; focus?: boolean } = {}): Promise<RuneSetDraftResult> {
		return this.sendCommand<RuneSetDraftResult>("set-draft", {
			text,
			expectedSessionId: options.expectedSessionId ?? undefined,
			focus: options.focus !== false,
		});
	}

	async insertText(text: string, focus = true): Promise<boolean> {
		const res = await this.sendCommand<{ inserted?: boolean }>("insert-text", { text, focus });
		return Boolean(res?.inserted);
	}

	async attachFile(spec: RuneAttachFilePayload): Promise<string | null> {
		const res = await this.sendCommand<{ attachmentId?: string }>("attach-file", { ...spec });
		return typeof res?.attachmentId === "string" && res.attachmentId ? res.attachmentId : null;
	}

	async attachQuote(spec: RuneAttachQuotePayload): Promise<boolean> {
		const res = await this.sendCommand<{ attached?: boolean }>("attach-quote", { ...spec });
		return Boolean(res?.attached);
	}

	private updateStatus(next: RuneGuiBridgeStatus): void {
		if (this.status === next) return;
		this.status = next;
		this.callbacks.onStatusChanged?.(next);
	}

	private resolveValidOrigin(rawOrigin: string | undefined): string | null {
		if (!rawOrigin) return null;
		let origin: string;
		try {
			origin = new URL(rawOrigin).origin;
		} catch {
			return null;
		}
		if (!isLoopbackHttpUrl(origin)) return null;
		if (this.allowedOrigin && origin !== this.allowedOrigin) return null;
		return origin;
	}

	private corsHeaders(origin: string | null): Record<string, string> {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
			Vary: "Origin",
		};
		if (origin) {
			headers["Access-Control-Allow-Origin"] = origin;
			headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
			headers["Access-Control-Allow-Headers"] = "Content-Type, X-Obsidian-Token";
			headers["Access-Control-Max-Age"] = "600";
		}
		return headers;
	}

	private sendJson(res: http.ServerResponse, statusCode: number, body: unknown, origin: string | null): void {
		res.writeHead(statusCode, this.corsHeaders(origin));
		res.end(JSON.stringify(body));
	}

	private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const rawOrigin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
		const validOrigin = this.resolveValidOrigin(rawOrigin);
		if (rawOrigin && !validOrigin) {
			this.sendJson(res, 403, { error: "Origin not allowed." }, null);
			return;
		}

		if (req.method === "OPTIONS") {
			res.writeHead(204, this.corsHeaders(validOrigin));
			res.end();
			return;
		}

		const headerToken = typeof req.headers["x-obsidian-token"] === "string"
			? req.headers["x-obsidian-token"]
			: "";
		if (!safeTokenEquals(headerToken, this.token)) {
			this.sendJson(res, 401, { error: "Unauthorized." }, validOrigin);
			return;
		}

		const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
		this.lastContactAt = Date.now();
		this.updateStatus("connected");

		if (req.method === "GET" && pathname === "/poll") {
			this.handlePoll(req, res, validOrigin);
			return;
		}

		if (req.method === "POST" && pathname === "/event") {
			await this.handleEvent(req, res, validOrigin);
			return;
		}

		if (req.method === "POST" && pathname === "/result") {
			await this.handleResult(req, res, validOrigin);
			return;
		}

		this.sendJson(res, 404, { error: "Not found." }, validOrigin);
	}

	private handlePoll(req: http.IncomingMessage, res: http.ServerResponse, origin: string | null): void {
		if (this.commandQueue.length > 0) {
			const commands = this.commandQueue.splice(0, 8);
			this.sendJson(res, 200, { commands }, origin);
			return;
		}
		const waiter: PollWaiter = {
			res,
			origin,
			timer: nodeSetTimeout(() => {
				this.removeWaiter(waiter);
				this.sendJson(res, 200, { commands: [] }, origin);
			}, LONG_POLL_MS),
		};
		req.on("close", () => {
			this.removeWaiter(waiter);
		});
		this.pollWaiters.push(waiter);
	}

	private removeWaiter(target: PollWaiter): void {
		const idx = this.pollWaiters.indexOf(target);
		if (idx >= 0) {
			nodeClearTimeout(target.timer);
			this.pollWaiters.splice(idx, 1);
		}
	}

	private flushPollWaiters(): void {
		while (this.commandQueue.length > 0 && this.pollWaiters.length > 0) {
			const waiter = this.pollWaiters.shift()!;
			nodeClearTimeout(waiter.timer);
			const commands = this.commandQueue.splice(0, 8);
			try {
				this.sendJson(waiter.res, 200, { commands }, waiter.origin);
			} catch {
				// Re-queue if client disconnected before receiving commands.
				this.commandQueue.unshift(...commands);
			}
		}
	}

	private async handleEvent(req: http.IncomingMessage, res: http.ServerResponse, origin: string | null): Promise<void> {
		let parsed: unknown;
		try {
			const raw = await readRequestBody(req);
			parsed = raw ? JSON.parse(raw) : {};
		} catch (error) {
			this.sendJson(res, 400, { error: error instanceof Error ? error.message : "Invalid JSON." }, origin);
			return;
		}
		if (!isRecord(parsed) || typeof parsed.type !== "string") {
			this.sendJson(res, 400, { error: "Missing event type." }, origin);
			return;
		}

		if (parsed.type === "ready") {
			if (typeof parsed.pluginVersion === "string") {
				this.pluginVersion = parsed.pluginVersion;
			}
			this.sendJson(res, 200, { ok: true }, origin);
			return;
		}

		if (parsed.type === "open-link" && typeof parsed.href === "string") {
			const event: RuneOpenLinkEvent = {
				href: parsed.href,
				base: typeof parsed.base === "string" ? parsed.base : undefined,
				sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : null,
				directory: typeof parsed.directory === "string" ? parsed.directory : null,
				background: Boolean(parsed.background),
			};
			this.sendJson(res, 200, { ok: true }, origin);
			void this.callbacks.onOpenLink?.(event);
			return;
		}

		if (parsed.type === "edit-draft-requested" && typeof parsed.text === "string") {
			const event: RuneEditDraftRequestEvent = {
				sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : null,
				directory: typeof parsed.directory === "string" ? parsed.directory : null,
				text: parsed.text,
			};
			this.sendJson(res, 200, { ok: true }, origin);
			void this.callbacks.onEditDraftRequested?.(event);
			return;
		}

		if (parsed.type === "theme-changed") {
			this.sendJson(res, 200, { ok: true }, origin);
			this.callbacks.onThemeChanged?.({
				themeId: typeof parsed.themeId === "string" ? parsed.themeId : null,
				scheme: typeof parsed.scheme === "string" ? parsed.scheme : null,
			});
			return;
		}

		this.sendJson(res, 200, { ok: true }, origin);
	}

	private async handleResult(req: http.IncomingMessage, res: http.ServerResponse, origin: string | null): Promise<void> {
		let parsed: unknown;
		try {
			const raw = await readRequestBody(req);
			parsed = raw ? JSON.parse(raw) : {};
		} catch (error) {
			this.sendJson(res, 400, { error: error instanceof Error ? error.message : "Invalid JSON." }, origin);
			return;
		}
		if (!isRecord(parsed) || typeof parsed.id !== "string") {
			this.sendJson(res, 400, { error: "Missing command id." }, origin);
			return;
		}
		const pending = this.pendingCommands.get(parsed.id);
		if (pending) {
			this.pendingCommands.delete(parsed.id);
			nodeClearTimeout(pending.timer);
			if (parsed.ok === true) {
				pending.resolve(parsed.data);
			} else {
				pending.reject(new Error(typeof parsed.error === "string" ? parsed.error : "Rune GUI plugin command failed."));
			}
		}
		this.sendJson(res, 200, { ok: true }, origin);
	}
}
