import { App, Component, MarkdownRenderer, Modal, Setting } from "obsidian";
import releases from "../CHANGELOG.md";

const welcome = `Open the command palette and run **OpenCode: New session** to start a conversation in your vault.

If Obsidian can’t find the OpenCode CLI, enter its executable path in **Settings → OpenCode**.`;

// Obsidian plugin releases use numeric major.minor.patch versions.
const versions = new Intl.Collator("en", { numeric: true });

export function releaseMessage(current: string, previous: string | null, freshInstall: boolean) {
	if (previous && versions.compare(current, previous) <= 0) return null;
	if (freshInstall) return { title: "Welcome to OpenCode", markdown: welcome };

	const notes = releases.filter(({ version }) =>
		previous ? versions.compare(version, current) <= 0 && versions.compare(version, previous) > 0 : version === current
	);
	if (!notes.length) return null;
	return {
		title: `What’s new in OpenCode ${current}`,
		markdown: notes.map(({ version, markdown }) =>
			notes.length > 1 || version !== current ? `## ${version}\n\n${markdown}` : markdown
		).join("\n\n"),
	};
}

export class ReleaseNotesModal extends Modal {
	private readonly renderer = new Component();

	constructor(app: App, private message: { title: string; markdown: string }, private dismiss: () => void) {
		super(app);
	}

	onOpen() {
		this.modalEl.addClass("opencode-release-notes");
		this.titleEl.setText(this.message.title);
		this.renderer.load();
		const body = this.contentEl.createDiv({ cls: "markdown-rendered" });
		void MarkdownRenderer.render(this.app, this.message.markdown, body, "", this.renderer);
		new Setting(this.contentEl)
			.addButton(button => button.setButtonText("Got it").setCta().onClick(() => this.close()))
			.nameEl.createEl("a", {
				text: "View full changelog",
				href: "https://github.com/kriss-spy/obsidian-opencode/releases",
				cls: "external-link",
			});
	}

	onClose() {
		this.renderer.unload();
		this.contentEl.empty();
		this.dismiss();
	}
}
