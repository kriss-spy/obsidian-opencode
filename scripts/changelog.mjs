// Keep the Markdown intact and stop each release at the next level-two heading,
// including headings for releases we do not publish.
export function parseReleases(changelog) {
	const releases = [];
	let version;
	let lines = [];
	let fence;

	function flush() {
		if (!version) return;
		const markdown = lines.join("\n").trim();
		if (markdown && !markdown.includes("<!-- skip-popup -->")) {
			releases.push({ version, markdown });
		}
	}

	for (const line of changelog.split(/\r?\n/)) {
		if (fence) {
			if (fence.test(line)) fence = undefined;
		} else if (/^##\s/.test(line)) {
			flush();
			lines = [];
			version = /^##\s+\[(\d+\.\d+\.\d+)\]\s+-\s+\d{4}-\d{2}-\d{2}\s*$/.exec(line)?.[1];
			continue;
		} else if (/^\[[^\]]+\]:\s/.test(line)) {
			continue;
		} else {
			const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
			if (marker) fence = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`);
		}
		if (version) lines.push(line);
	}
	flush();
	return releases;
}
