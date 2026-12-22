/**
 * Transcript: your messages carry a `❯` in the column where a reply has its
 * `●`, and so does the editor; scrolled up, the message you are reading under
 * stays on the top row, and a click on it goes there; a mouse selection
 * copies the text without the line breaks and margins the screen adds; and
 * the terminal draws its own cursor, in the style it is set to.
 * PI_TRANSCRIPT=off leaves all of it to Pi.
 */
import { getAgentDir, SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { EditorSlot } from "../editor-wrapper.ts";
import { redrawLateMessages } from "../late-rows.ts";
import { captureTui, type Screen } from "../pi-screen.ts";
import { editorMark } from "./editor-mark.ts";
import { installScreen } from "./screen.ts";
import { installPromptGlyph } from "./user-message.ts";

const DISABLED = new Set(["0", "off", "false", "no"]);
const PROBE = "pi-extras.transcript-probe";
/** How often, and how long, a reload is watched for the end that sets Pi's own cursor again. */
const RELOAD_CHECK_MS = 100;
const RELOAD_LIMIT_MS = 30_000;

export function transcriptEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
	return !DISABLED.has((env.PI_TRANSCRIPT ?? "").trim().toLowerCase());
}

export interface TranscriptDeps {
	readonly env: Readonly<Record<string, string | undefined>>;
	/** Pi's `showHardwareCursor` setting; undefined when nobody set it. */
	readonly cursorSetting: (ctx: ExtensionContext) => boolean | undefined;
	readonly now: () => number;
}

function cursorSettingOf(ctx: ExtensionContext): boolean | undefined {
	const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
	return settings.getProjectSettings().showHardwareCursor ?? settings.getGlobalSettings().showHardwareCursor;
}

export const productionDeps = (): TranscriptDeps => ({ env: process.env, cursorSetting: cursorSettingOf, now: () => performance.now() });

/**
 * Pi draws its cursor as a cell in reverse video and hides the terminal's, so
 * the terminal's cursor style never shows, and a terminal that extends the
 * first column's color into its margin shows a cursor two cells wide on an
 * empty line. Where Pi's setting and its variable say nothing, the terminal
 * draws the cursor.
 */
export function useTerminalCursor(screen: Screen | undefined, setting: boolean | undefined, env: TranscriptDeps["env"]): boolean {
	if (setting !== undefined || env.PI_HARDWARE_CURSOR !== undefined) return false;
	const show = (screen as { setShowHardwareCursor?: unknown } | undefined)?.setShowHardwareCursor;
	if (typeof show !== "function") return false;
	show.call(screen, true);
	return true;
}

/**
 * Pi sets the cursor from its own setting once more when a /reload ends, after
 * session_start and with no event. Calls `apply` then, once; the returned
 * undo ends the watch.
 */
function onCursorReset(screen: Screen | undefined, apply: () => void): () => void {
	const shown = (screen as { getShowHardwareCursor?: () => unknown } | undefined)?.getShowHardwareCursor;
	if (typeof shown !== "function") return () => undefined;
	let checks = 0;
	const timer = setInterval(() => {
		// Pi does not catch an error in a timer, and one ends it.
		try {
			if (shown.call(screen) !== false && ++checks * RELOAD_CHECK_MS < RELOAD_LIMIT_MS) return;
			clearInterval(timer);
			if (shown.call(screen) === false) apply();
		} catch {
			clearInterval(timer);
		}
	}, RELOAD_CHECK_MS);
	timer.unref();
	return () => clearInterval(timer);
}

export default function transcript(pi: Pick<ExtensionAPI, "on">, deps: TranscriptDeps = productionDeps()): void {
	if (!transcriptEnabled(deps.env)) return;
	const editor = new EditorSlot();
	let undo: Array<() => void> = [];
	const stop = () => {
		for (const each of undo) each();
		undo = [];
	};

	pi.on("session_start", (event, ctx) => {
		stop();
		if (ctx.mode !== "tui") return;
		const { ui } = ctx;
		const screen = installScreen({
			paint: (line, hovered) => (hovered ? ui.theme.underline(line) : line),
			now: deps.now,
		});
		undo = [
			installPromptGlyph({ glyph: (text) => ui.theme.bg("userMessageBg", ui.theme.fg("accent", text)) }),
			...(screen ? [screen] : []),
		];
		editor.install(ctx, editorMark);
		undo = [...undo, () => editor.restore(ctx)];
		const tui = captureTui(ui, PROBE);
		const useCursor = () => useTerminalCursor(tui, deps.cursorSetting(ctx), deps.env);
		if (useCursor() && event.reason === "reload") undo = [...undo, onCursorReset(tui, useCursor)];
		// Messages a reload built before now are drawn again, with their glyph.
		redrawLateMessages();
	});

	pi.on("session_shutdown", stop);
}
