const START = Buffer.from("\x1b[?2026h");
const END = Buffer.from("\x1b[?2026l");
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_FRAME_WAIT_MS = 1000;

/** xterm 5.5 does not implement synchronized output. Keep PTY frame chunks together. */
export class SynchronizedOutput {
	private frame: Buffer[] = [];
	private bytes = 0;
	private tail = Buffer.alloc(0);
	private synchronized = false;
	private timer: number | null = null;
	private disposed = false;

	constructor(private write: (data: Uint8Array) => void, private window: Pick<Window, "setTimeout" | "clearTimeout">) {}

	push(data: Uint8Array): void {
		if (this.disposed) return;
		const input = this.tail.length ? Buffer.concat([this.tail, data]) : Buffer.from(data);
		this.tail = Buffer.alloc(0);
		let offset = 0;
		while (offset < input.length) {
			const start = input.indexOf(START, offset);
			const end = input.indexOf(END, offset);
			const index = start < 0 ? end : end < 0 ? start : Math.min(start, end);
			if (index < 0) {
				let suffix = Math.min(START.length - 1, input.length - offset);
				while (suffix > 0 && !START.subarray(0, suffix).equals(input.subarray(input.length - suffix)) &&
					!END.subarray(0, suffix).equals(input.subarray(input.length - suffix))) suffix--;
				this.append(input.subarray(offset, input.length - suffix));
				this.tail = input.subarray(input.length - suffix);
				break;
			}
			this.append(input.subarray(offset, index));
			if (index === start) this.synchronized = true;
			this.append(input.subarray(index, index + START.length));
			offset = index + START.length;
			if (index === end) this.flush();
		}
		if (this.bytes >= MAX_FRAME_BYTES) this.flush();
		if ((this.bytes || this.tail.length) && this.timer === null) {
			this.timer = this.window.setTimeout(() => this.flush(), MAX_FRAME_WAIT_MS);
		}
	}

	private append(data: Buffer): void {
		if (!data.length) return;
		if (this.synchronized) {
			this.frame.push(data);
			this.bytes += data.length;
		} else {
			this.write(data);
		}
	}

	/** Preserve incomplete output on timeout or process exit instead of hiding it. */
	flush(): void {
		if (this.timer !== null) this.window.clearTimeout(this.timer);
		this.timer = null;
		if (this.bytes || this.tail.length) this.write(Buffer.concat([...this.frame, this.tail]));
		this.frame = [];
		this.bytes = 0;
		this.tail = Buffer.alloc(0);
		this.synchronized = false;
	}

	dispose(): void {
		if (this.timer !== null) this.window.clearTimeout(this.timer);
		this.timer = null;
		this.frame = [];
		this.bytes = 0;
		this.tail = Buffer.alloc(0);
		this.synchronized = false;
		this.disposed = true;
	}
}
