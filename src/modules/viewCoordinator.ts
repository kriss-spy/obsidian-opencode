import { WorkspaceLeaf, Workspace, View } from "obsidian";
import type { DefaultViewSetting } from "../settings";

export type OpencodeSurface = "terminal" | "web";

export interface ViewCoordinatorConfig {
	terminalViewType: string;
	conversationViewType: string;
	webViewType?: string;
	noteSessionsViewType?: string;
}

interface TerminalFocusView {
	focusTerminal(): void;
}

interface WebTargetView {
	focusWebView?(): void;
	openSession?(sessionId: string | null, directory?: string | null): Promise<void>;
}

export class ViewCoordinator {
	private lastFocusedSurface: OpencodeSurface | null = null;

	constructor(
		private workspace: Workspace,
		private config: ViewCoordinatorConfig
	) {}

	noteSurfaceFocused(surface: OpencodeSurface): void {
		this.lastFocusedSurface = surface;
	}

	getLastFocusedSurface(): OpencodeSurface | null {
		return this.lastFocusedSurface;
	}

	getPreferredSurface(defaultView: DefaultViewSetting): OpencodeSurface {
		if (defaultView === "web") return "web";
		if (defaultView === "last-used" && this.lastFocusedSurface) {
			return this.lastFocusedSurface;
		}
		return "terminal";
	}

	async activateTerminalView(): Promise<WorkspaceLeaf | null> {
		let leaf = this.workspace.getLeavesOfType(this.config.terminalViewType)[0];
		if (!leaf) {
			const rightLeaf = this.workspace.getRightLeaf(false);
			if (rightLeaf) {
				leaf = rightLeaf;
				await leaf.setViewState({ type: this.config.terminalViewType, active: true });
			}
		}
		if (leaf) {
			this.noteSurfaceFocused("terminal");
			await this.revealTerminal(leaf);
		}
		return leaf;
	}

	async activateWebView(options: {
		sessionId?: string | null;
		directory?: string | null;
	} = {}): Promise<WorkspaceLeaf | null> {
		const webViewType = this.config.webViewType;
		if (!webViewType) return null;
		let leaf = this.workspace.getLeavesOfType(webViewType)[0] ?? null;
		if (leaf) {
			this.noteSurfaceFocused("web");
			await this.revealWeb(leaf);
			if (options.sessionId !== undefined) {
				const view = leaf.view as unknown as Partial<WebTargetView>;
				await view.openSession?.(options.sessionId, options.directory ?? null);
			}
			return leaf;
		}
		const tabLeaf = this.workspace.getLeaf("tab");
		if (!tabLeaf) return null;
		leaf = tabLeaf;
		await leaf.setViewState({
			type: webViewType,
			active: true,
			state: {
				sessionId: options.sessionId ?? null,
				directory: options.directory ?? null,
			},
		});
		this.noteSurfaceFocused("web");
		await this.revealWeb(leaf);
		return leaf;
	}

	async activateConversationView(): Promise<WorkspaceLeaf | null> {
		let leaf = this.workspace.getLeavesOfType(this.config.conversationViewType)[0];
		if (!leaf) {
			const rightLeaf = this.workspace.getRightLeaf(false);
			if (rightLeaf) {
				leaf = rightLeaf;
				await leaf.setViewState({ type: this.config.conversationViewType, active: true });
			}
		}
		if (leaf) await this.workspace.revealLeaf(leaf);
		return leaf;
	}

	async activateNoteSessionsView(): Promise<WorkspaceLeaf | null> {
		const viewType = this.config.noteSessionsViewType;
		if (!viewType) return null;
		let leaf = this.workspace.getLeavesOfType(viewType)[0];
		if (!leaf) {
			const rightLeaf = this.workspace.getRightLeaf(false);
			if (rightLeaf) {
				leaf = rightLeaf;
				await leaf.setViewState({ type: viewType, active: true });
			}
		}
		if (leaf) await this.workspace.revealLeaf(leaf);
		return leaf;
	}

	async toggleTerminalSidebar(preferredSurface?: OpencodeSurface): Promise<WorkspaceLeaf | null> {
		const rightSplit = this.workspace.rightSplit;
		const isCollapsed = rightSplit?.collapsed ?? true;

		if (!isCollapsed) {
			// Right sidebar is visible — collapse it (leaf stays alive)
			rightSplit?.toggle();
			return null;
		}

		// Right sidebar is collapsed — prefer an existing OpenCode leaf already hosted
		// in the right sidebar before falling back to creating one for the preferred surface.
		const inRightSidebar = (leaf: WorkspaceLeaf): boolean => {
			if (!rightSplit || typeof leaf.getRoot !== "function") return false;
			return leaf.getRoot() === rightSplit;
		};
		const webViewType = this.config.webViewType;
		const sidebarWebLeaf = webViewType
			? this.workspace.getLeavesOfType(webViewType).find(inRightSidebar) ?? null
			: null;
		const sidebarTerminalLeaf = this.workspace.getLeavesOfType(this.config.terminalViewType).find(inRightSidebar) ?? null;

		if (sidebarWebLeaf && (!sidebarTerminalLeaf || preferredSurface === "web" || this.lastFocusedSurface === "web")) {
			this.noteSurfaceFocused("web");
			await this.revealWeb(sidebarWebLeaf);
			return sidebarWebLeaf;
		}
		if (sidebarTerminalLeaf) {
			this.noteSurfaceFocused("terminal");
			await this.revealTerminal(sidebarTerminalLeaf);
			return sidebarTerminalLeaf;
		}

		if (preferredSurface === "web" && webViewType) {
			const newLeaf = this.workspace.getRightLeaf(false);
			if (newLeaf) {
				await newLeaf.setViewState({ type: webViewType, active: true });
				this.noteSurfaceFocused("web");
				await this.revealWeb(newLeaf);
				return newLeaf;
			}
			return null;
		}

		let leaf = this.workspace.getLeavesOfType(this.config.terminalViewType)[0];
		if (!leaf) {
			const newLeaf = this.workspace.getRightLeaf(false);
			if (newLeaf) {
				leaf = newLeaf;
				await leaf.setViewState({ type: this.config.terminalViewType, active: true });
			}
		}
		if (leaf) {
			this.noteSurfaceFocused("terminal");
			await this.revealTerminal(leaf);
		}
		return leaf;
	}

	async closeTerminal(): Promise<void> {
		const leaves = [...this.workspace.getLeavesOfType(this.config.terminalViewType)];
		leaves.forEach((leaf) => leaf.detach());
	}

	async closeWebView(): Promise<void> {
		const webViewType = this.config.webViewType;
		if (!webViewType) return;
		const leaves = [...this.workspace.getLeavesOfType(webViewType)];
		leaves.forEach((leaf) => leaf.detach());
	}

	async openOrRestartTerminal(restartFn: () => void | Promise<void>): Promise<WorkspaceLeaf | null> {
		let leaf = this.workspace.getLeavesOfType(this.config.terminalViewType)[0];
		if (leaf) {
			// Reveal and focus before the asynchronous restart. Finishing a slow
			// process replacement must not pull the user back from another note.
			this.noteSurfaceFocused("terminal");
			await this.revealTerminal(leaf);
			await restartFn();
			return leaf;
		} else {
			const rightLeaf = this.workspace.getRightLeaf(false);
			if (rightLeaf) {
				await rightLeaf.setViewState({ type: this.config.terminalViewType, active: true });
				this.noteSurfaceFocused("terminal");
				await this.revealTerminal(rightLeaf);
				return rightLeaf;
			}
		}
		return null;
	}

	private async revealTerminal(leaf: WorkspaceLeaf): Promise<void> {
		const activeLeaf = this.workspace.getActiveViewOfType(View)?.leaf;
		const document = this.workspace.containerEl.ownerDocument;
		const activeElement = document.activeElement;
		await this.workspace.revealLeaf(leaf);
		// Revealing an already-selected sidebar tab does not activate its leaf.
		// Do so explicitly, unless focus moved elsewhere while a deferred view
		// was loading, or the terminal was closed during that wait.
		if (!this.workspace.getLeavesOfType(this.config.terminalViewType).includes(leaf)) return;
		const container = leaf.view.containerEl;
		if (!container.isConnected || container.clientWidth === 0 || container.clientHeight === 0) return;
		const currentLeaf = this.workspace.getActiveViewOfType(View)?.leaf;
		if (currentLeaf !== activeLeaf && currentLeaf !== leaf) return;
		if (document.activeElement !== activeElement && !container.contains(document.activeElement)) return;
		this.workspace.setActiveLeaf(leaf, { focus: true });
		const view = leaf.view as unknown as Partial<TerminalFocusView>;
		view.focusTerminal?.();
	}

	private async revealWeb(leaf: WorkspaceLeaf): Promise<void> {
		const webViewType = this.config.webViewType;
		if (!webViewType) return;
		const activeLeaf = this.workspace.getActiveViewOfType(View)?.leaf;
		const document = this.workspace.containerEl.ownerDocument;
		const activeElement = document.activeElement;
		await this.workspace.revealLeaf(leaf);
		if (!this.workspace.getLeavesOfType(webViewType).includes(leaf)) return;
		const container = leaf.view.containerEl;
		if (!container.isConnected || container.clientWidth === 0 || container.clientHeight === 0) return;
		const currentLeaf = this.workspace.getActiveViewOfType(View)?.leaf;
		if (currentLeaf !== activeLeaf && currentLeaf !== leaf) return;
		if (document.activeElement !== activeElement && !container.contains(document.activeElement)) return;
		this.workspace.setActiveLeaf(leaf, { focus: true });
		const view = leaf.view as unknown as Partial<WebTargetView>;
		view.focusWebView?.();
	}
}
