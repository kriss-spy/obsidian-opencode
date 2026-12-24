function oscChannels(color: string): [number, number, number] | null {
	const value = color.trim();
	const shortHex = /^#([\da-f])([\da-f])([\da-f])$/i.exec(value);
	if (shortHex) return shortHex.slice(1).map((channel) => Number.parseInt(channel.repeat(2), 16)) as [number, number, number];
	const hex = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(value);
	if (hex) return hex.slice(1).map((channel) => Number.parseInt(channel, 16)) as [number, number, number];
	const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,[^)]*)?\)$/i.exec(value);
	if (!rgb) return null;
	const channels = rgb.slice(1, 4).map(Number) as [number, number, number];
	return channels.every((channel) => channel >= 0 && channel <= 255) ? channels : null;
}

export function terminalColorQueryResponse(osc: 10 | 11, color: string): string | null {
	const channels = oscChannels(color);
	if (!channels) return null;
	const encoded = channels.map((channel) => channel.toString(16).padStart(2, "0").repeat(2));
	return `\x1b]${osc};rgb:${encoded.join("/")}\x1b\\`;
}
