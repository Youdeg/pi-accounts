/** Pure string helpers for the footer label (kept free of Pi imports so they are unit-testable). */

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export function plainWidth(text: string): number {
	let width = 0;
	for (const ch of text.replace(ANSI, "")) {
		const cp = ch.codePointAt(0)!;
		// Rough East Asian wide / emoji detection; footer text is almost always ASCII.
		width += cp >= 0x1100 && (cp <= 0x115f || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || cp >= 0x1f300) ? 2 : 1;
	}
	return width;
}

/**
 * Insert the account label into Pi's footer stats line, keeping its visible width:
 * "(anthropic) claude-opus" -> "(anthropic, seat-a) claude-opus", or "claude-opus" -> "(seat-a) claude-opus"
 * when Pi does not show the provider. Returns the line unchanged if there is no room.
 */
export function decorateLine(line: string, provider: string, modelId: string | undefined, label: string): string {
	let out: string;
	let at: number;
	const withProvider = `(${provider}) `;
	const idx = line.lastIndexOf(withProvider);
	if (idx >= 0) {
		out = `${line.slice(0, idx)}(${provider}, ${label}) ${line.slice(idx + withProvider.length)}`;
		at = idx;
	} else if (modelId && line.lastIndexOf(modelId) > 0) {
		at = line.lastIndexOf(modelId);
		// With a routed virtual model the id may appear twice; the first one after the padding is the real start.
		const first = line.indexOf(modelId);
		if (first > 0 && /\s{2,}(\x1b\[[0-9;]*m)*$/.test(line.slice(0, first))) at = first;
		out = `${line.slice(0, at)}(${label}) ${line.slice(at)}`;
	} else {
		return line;
	}
	const extra = plainWidth(out) - plainWidth(line);
	if (extra <= 0) return out;
	// Take the room from the padding run right before the right-hand side (keep >= 2 spaces).
	const before = out.slice(0, at);
	const m = before.match(/( +)((?:\x1b\[[0-9;]*m)*)$/);
	if (!m || m[1]!.length < extra + 2) return line;
	const padStart = before.length - m[0].length;
	return out.slice(0, padStart) + m[1]!.slice(extra) + out.slice(padStart + m[1]!.length);
}
