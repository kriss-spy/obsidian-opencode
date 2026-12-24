import { getGuestWebContents, WebGuestContents, WebGuestElement, WebGuestInputEvent } from "./webGuest";

// Serialized into the sandboxed guest on dom-ready. Records whether Rune's a11y DOM
// had a visible overlay at the start of an Escape keydown (before Rune dismisses it).
// Rune's bridge.js unconditionally calls preventDefault() on Escape, so bubble-phase
// defaultPrevented checks cannot distinguish handled vs. unhandled Escape.
export function installGuestEscapeOverlaySpy(): void {
	const scope = window as Window & {
		__opencodeEscapeSpyInstalled?: boolean;
		__opencodeLastEscapeHadOverlay?: boolean;
	};
	if (scope.__opencodeEscapeSpyInstalled) return;
	scope.__opencodeEscapeSpyInstalled = true;
	const hasVisibleOverlay = (): boolean => {
		const selector = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-popup-open]';
		const nodes = Array.from(window.document.querySelectorAll(selector));
		return nodes.some((node) => {
			if (node.closest('[data-closed], [data-state="closed"], [aria-hidden="true"]')) return false;
			return node.getClientRects().length > 0;
		});
	};
	window.addEventListener("keydown", (event: KeyboardEvent) => {
		if (event.key !== "Escape") return;
		scope.__opencodeLastEscapeHadOverlay = hasVisibleOverlay();
	}, true);
}

export function isPlainEscapeKeyDown(input: WebGuestInputEvent): boolean {
	return input.type === "keyDown"
		&& input.key === "Escape"
		&& !input.control
		&& !input.meta
		&& !input.alt
		&& !input.shift
		&& !input.isAutoRepeat;
}

export interface AttachWebEscapeFocusOptions {
	guest: WebGuestElement;
	container: HTMLElement;
	isCurrent: () => boolean;
	getWebContents?: (guest: WebGuestElement) => WebGuestContents | null;
	releaseDelayMs?: number;
}

export function attachWebEscapeFocus(options: AttachWebEscapeFocusOptions): () => void {
	const { guest, container, isCurrent } = options;
	const resolveContents = options.getWebContents ?? getGuestWebContents;
	const releaseDelayMs = options.releaseDelayMs ?? 15;
	let disposed = false;
	let webContents: WebGuestContents | null = null;
	let pendingTimer: number | null = null;

	const clearPendingTimer = () => {
		if (pendingTimer !== null) {
			window.clearTimeout(pendingTimer);
			pendingTimer = null;
		}
	};

	const onBeforeInput = (_event: { preventDefault(): void }, input: WebGuestInputEvent) => {
		if (disposed || !isCurrent() || !isPlainEscapeKeyDown(input)) return;
		clearPendingTimer();
		pendingTimer = window.setTimeout(() => {
			pendingTimer = null;
			if (disposed || !isCurrent()) return;
			void guest.executeJavaScript("Boolean(window.__opencodeLastEscapeHadOverlay)")
				.then((hadOverlay) => {
					if (disposed || !isCurrent() || hadOverlay === true) return;
					if (container.ownerDocument.activeElement === guest) {
						guest.blur();
						container.tabIndex = -1;
						container.focus({ preventScroll: true });
					}
				})
				.catch(() => {
					// If guest evaluation fails while focused, still allow focus escape.
					if (disposed || !isCurrent()) return;
					if (container.ownerDocument.activeElement === guest) {
						guest.blur();
						container.tabIndex = -1;
						container.focus({ preventScroll: true });
					}
				});
		}, releaseDelayMs);
	};

	const bindDomReady = () => {
		if (disposed || !isCurrent()) return;
		void guest.executeJavaScript(`(${installGuestEscapeOverlaySpy.toString()})()`).catch(() => {});
		if (!webContents) {
			const resolved = resolveContents(guest);
			if (resolved) {
				webContents = resolved;
				webContents.on("before-input-event", onBeforeInput);
			}
		}
	};

	guest.addEventListener("dom-ready", bindDomReady);

	return () => {
		disposed = true;
		clearPendingTimer();
		guest.removeEventListener("dom-ready", bindDomReady);
		if (webContents) {
			try {
				webContents.removeListener("before-input-event", onBeforeInput);
			} catch {
				// Guest webContents may already be destroyed during leaf close.
			}
			webContents = null;
		}
	};
}
