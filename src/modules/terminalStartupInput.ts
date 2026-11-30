/** Terminal replies must reach capability detection before the first UI frame. */
function isTerminalResponse(data: string): boolean {
	// eslint-disable-next-line no-control-regex -- Capability replies contain ESC and BEL by definition.
	return /^(?:\x1b\[[?>=]?[\d;]*(?:[cRnt]|\$y)|\x1b\][^\x07]*?(?:\x07|\x1b\\)|\x1bP[^\x07]*?\x1b\\)+$/.test(data);
}

/** Keep early user input out of the cooked PTY and the unmounted composer. */
export class TerminalStartupInput {
	private pending = "";
	private ready = false;
	private synchronized = false;
	private disposed = false;
	private started = false;

	constructor(private write: (data: string) => void) {}

	beginSession(): void {
		if (this.started) this.pending = "";
		this.started = true;
		this.ready = false;
		this.synchronized = false;
	}

	send(data: string): void {
		if (this.disposed) return;
		if (data.includes("\x03")) {
			this.pending = "";
			this.write(data);
		} else if (this.ready || isTerminalResponse(data)) {
			this.write(data);
		} else {
			this.pending += data;
		}
	}

	frameStarted(): void {
		this.synchronized = true;
	}

	get waitingForVisibleOutput(): boolean {
		return !this.disposed && !this.ready && !this.synchronized;
	}

	visibleOutput(): void {
		// Legacy clients and deterministic peers need not use synchronized output.
		if (!this.synchronized) this.release();
	}

	frameCompleted(): void {
		// A terminal-mode reset alone is not a completed UI frame.
		if (this.synchronized) this.release();
	}

	private release(): void {
		if (this.disposed || this.ready) return;
		this.ready = true;
		const pending = this.pending;
		this.pending = "";
		if (pending) this.write(pending);
	}

	dispose(): void {
		this.disposed = true;
		this.pending = "";
	}
}
