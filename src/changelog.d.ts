declare module "*CHANGELOG.md" {
	const releases: { version: string; markdown: string }[];
	export default releases;
}
