/** The quiet theme's colors as a theme object, for tests that check real escapes. */
import type { PopupTheme } from "../../lib/band/popup.ts";

const hex = (value: string) => [1, 3, 5].map((index) => parseInt(value.slice(index, index + 2), 16));
const fgOf = (value: string) => { const [r, g, b] = hex(value); return `\x1b[38;2;${r};${g};${b}m`; };
const bgOf = (value: string) => { const [r, g, b] = hex(value); return `\x1b[48;2;${r};${g};${b}m`; };

export const FG: Record<string, string> = { accent: "#7cc0ff", success: "#74d4a8", error: "#f28383", warning: "#f5c25b", muted: "#9aa4b2", dim: "#838d9c", text: "#e7ebf0", toolTitle: "#7cc0ff", toolOutput: "#c4cbd4", mdHeading: "#f2d894", border: "#323842", customMessageLabel: "#c5a8f7", customMessageText: "#e7ebf0" };
export const BG: Record<string, string> = { toolPendingBg: "#1b1e24", toolSuccessBg: "#172521", toolErrorBg: "#2c1b1f", selectedBg: "#2c3340", customMessageBg: "#221f2e" };

export { bgOf, fgOf };

export function quiet(mode: "truecolor" | "256color" = "truecolor"): PopupTheme {
	return {
		getFgAnsi: (key) => (FG[key] ? fgOf(FG[key]!) : "\x1b[39m"),
		getBgAnsi: (key) => (BG[key] ? bgOf(BG[key]!) : "\x1b[49m"),
		getColorMode: () => mode,
		fg: (key, text) => (FG[key] ? `${fgOf(FG[key]!)}${text}\x1b[39m` : text),
		bg: (key, text) => (BG[key] ? `${bgOf(BG[key]!)}${text}\x1b[49m` : text),
		bold: (text) => `\x1b[1m${text}\x1b[22m`,
	};
}
