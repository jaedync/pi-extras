/**
 * Human-readable codemode output extraction, shape detection, terminal-safe
 * formatting (Markdown, pretty JSON, colored diffs, script errors, plain text,
 * raw model payload), image anchor placement, and nested call detail / drill-down
 * target resolution.
 */
import { basename } from "node:path";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Markdown, stripTerminalSequences, truncateToWidth, wrapTextWithAnsi, type MarkdownTheme } from "@earendil-works/pi-tui";
import { scriptResult, shortName, stripOutputDelimiters, type ScriptError } from "./codemode-view.ts";
import { sanitize } from "./format.ts";
import { plural, shownPath, type Kit, type Paint, type PaintKey, type ThemeLike } from "./kit.ts";
import { OMITTED_OUTPUT, type NestedCall } from "./nested.ts";

export type PayloadShape = "empty" | "markdown" | "json" | "diff" | "error" | "plain";
export interface CodemodeResultLike { readonly content?: unknown; readonly details?: unknown; readonly isError?: boolean }
export interface ExtractedImage { readonly index: number; readonly data: string; readonly mimeType: string; readonly savedPath?: string; readonly label: string }
export interface ExtractedCodemodeResult {
	readonly rawModelText: string; readonly cleanOutput: string; readonly images: readonly ExtractedImage[]; readonly fullOutputPath?: string;
	readonly isError: boolean; readonly scriptError?: ScriptError; readonly scriptAfter?: string;
	/** What a failed script had returned before its error. */
	readonly scriptBefore?: string; readonly shape: PayloadShape;
}
export interface FormatCodemodeOptions { readonly theme: ThemeLike; readonly paint: Paint; readonly kit: Pick<Kit, "highlight" | "diff">; readonly width: number; readonly mode: "formatted" | "raw"; readonly markdownTheme?: MarkdownTheme; readonly sourceSnippet?: readonly string[] }
export interface ImageAnchor { readonly line: number; readonly imageIndex: number }
export interface FormattedCodemodeOutput { readonly lines: string[]; readonly imageAnchors: readonly ImageAnchor[] }
export interface JsonFormatOptions { readonly paint: Paint; readonly kit: Pick<Kit, "highlight">; readonly width: number; readonly maxLines?: number; readonly maxStringChars?: number; readonly fullOutputPath?: string }
export type NestedDrillTarget = { readonly kind: "subagent"; readonly name: string } | { readonly kind: "swarm"; readonly id: string };

const JSON_DETECT_MAX = 200 * 1024, SHAPE_SCAN_MAX = 64 * 1024, SHAPE_SCAN_LINES = 1_000;
const MD_MAX_CHARS = 32 * 1024, MD_MAX_QUOTES = 8, MD_MAX_PREFIX = 64, MD_MAX_MARKERS = 80, MD_MIN_WIDTH = 8;
const MAX_RENDER_LINES = 2_000, MAX_RENDER_CHARS = 64 * 1024;
const PI_THEME_SYMBOL = Symbol.for("@earendil-works/pi-coding-agent:theme");
const ENVELOPE = /^Script (completed|failed)\r?\nWall time [^\r\n]*\r?\n(?:Output:\r?\n?)?/;
const ESC_STRING = /\x1b[P\]X^_](?:[^\x07\x1b]|\x1b(?!\\))*(?:\x07|\x1b\\)?/g;
const C1_SEQUENCE = /\u009b[0-?]*[ -/]*[@-~]|[\u0090\u0098\u009d-\u009f][^\u0007\u009c]*(?:\u0007|\u009c)?/g;
const OSC8_LINK = /\x1b\]8;;[^\x1b\x07]*(?:\x1b\\|\x07)/g;
const IMAGE_HINT = /\[Image saved to ([^\]\n]+)\]/g;
const MD_LINK = /(`[^`\n]*`)|!?\[([^\[\]\n]+)\]\(([^()\n]+)\)/g;
const NON_SUBAGENT = new Set(["all", "main", "user"]);
const INLINE_MARKERS = new Set(["*", "_", "`", "[", "]", "~", "<", "\\", "!"]);

/** Strips all 7-bit ESC/OSC/DCS/APC, 8-bit C1 sequences, controls, and bidi overrides. */
export const sanitizeTerminalText = (text: string): string =>
	sanitize(stripTerminalSequences(text.replace(ESC_STRING, "").replace(C1_SEQUENCE, "")));

const cleanOneLine = (text: string): string => sanitizeTerminalText(text).replace(/\n/g, " ").trim();
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const safeWidth = (w: number): number => Math.max(1, Math.floor(w));

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_JSON_DEPTH = 64;

function sanitizeBase64(data: string): string | undefined {
	const compact = data.replace(/[ \t\r\n]+/g, "");
	if (compact.length === 0 || compact.length % 4 !== 0 || !BASE64_PATTERN.test(compact)) return undefined;
	return compact;
}

function parseJsonSafe(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
	try { return { ok: true, value: JSON.parse(text) as unknown }; }
	catch (error) { if (error instanceof SyntaxError || error instanceof RangeError) return { ok: false }; throw error; }
}

function extractImages(blocks: readonly unknown[], rawText: string): ExtractedImage[] {
	const imgBlocks = blocks.filter((b): b is Record<string, unknown> => isRecord(b) && b.type === "image" && typeof b.data === "string");
	if (imgBlocks.length === 0) return [];
	const hints = [...sanitizeTerminalText(rawText).matchAll(IMAGE_HINT)].map((m) => {
		const t = (m[1] ?? "").trim(), open = t.endsWith(")") ? t.lastIndexOf(" (") : -1;
		return open > 0 ? t.slice(0, open).trim() : t;
	}).filter(Boolean);
	const out: ExtractedImage[] = [];
	for (let index = 0; index < imgBlocks.length; index++) {
		const block = imgBlocks[index];
		if (!block) continue;
		const validData = sanitizeBase64(block.data as string);
		if (!validData) continue;
		const mimeType = (typeof block.mimeType === "string" ? cleanOneLine(block.mimeType) : "") || "image";
		const savedPath = hints[index] ? cleanOneLine(hints[index]) : undefined;
		const label = (savedPath ? basename(savedPath) : "") || `image ${out.length + 1} (${mimeType})`;
		out.push({ index: out.length, data: validData, mimeType, ...(savedPath ? { savedPath } : {}), label });
	}
	return out;
}

/** Extracts verbatim model text, envelope-stripped output, images, errors, and payload shape. */
export function extractCodemodeResult(result: CodemodeResultLike | undefined): ExtractedCodemodeResult {
	const blocks = result && Array.isArray(result.content) ? result.content : [];
	const rawModelText = blocks.filter((b): b is { type: "text"; text: string } => isRecord(b) && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
	const images = extractImages(blocks, rawModelText);
	const fullOutputPath = isRecord(result?.details) && typeof result.details.fullOutputPath === "string" && result.details.fullOutputPath.trim() !== "" ? result.details.fullOutputPath : undefined;
	const envMatch = ENVELOPE.exec(rawModelText);
	const rawBody = envMatch ? rawModelText.slice(envMatch[0].length) : rawModelText;
	const failed = envMatch?.[1] === "failed";
	const cleanOutput = failed ? rawBody : stripOutputDelimiters(rawBody);
	const parsedErr = failed ? (scriptResult(rawModelText.replace(/\r\n?/g, "\n")) ?? scriptResult(`Script failed\nWall time 0s\nOutput:\n${cleanOutput.replace(/\r\n?/g, "\n")}`)) : undefined;
	const isError = result?.isError === true || failed;
	const shape: PayloadShape = parsedErr?.error ? "error" : cleanOutput.trim() === "" ? "empty" : isError ? "error" : detectPayloadShape(cleanOutput);
	return {
		rawModelText, cleanOutput, images, isError, shape,
		...(fullOutputPath !== undefined ? { fullOutputPath } : {}),
		...(parsedErr?.error !== undefined ? { scriptError: parsedErr.error } : {}),
		...(parsedErr?.after !== undefined ? { scriptAfter: parsedErr.after } : {}),
		...(parsedErr?.error && parsedErr.output ? { scriptBefore: parsedErr.output } : {}),
	};
}

function hasInlineFormatting(line: string): boolean {
	const b = line.indexOf("**"), c = line.indexOf("`");
	if ((b >= 0 && line.indexOf("**", b + 3) > b + 2) || (c >= 0 && line.indexOf("`", c + 2) > c + 1)) return true;
	for (let mid = line.indexOf("]("); mid > 0; mid = line.indexOf("](", mid + 2)) {
		const open = line.lastIndexOf("[", mid - 1);
		if (open >= 0 && line.indexOf(")", mid + 2) > mid + 2 && line.indexOf("]", open + 1) === mid) return true;
	}
	return false;
}

const isTableSep = (s: string): boolean => s.startsWith("|") && s.endsWith("|") && s.length >= 3 && s.includes("-") && /^\|[\s:|-]+\|$/.test(s);

/** Linear-time, deterministic payload shape classifier (zero ReDoS). */
export function detectPayloadShape(text: string): Exclude<PayloadShape, "error"> {
	const trimmed = text.trim();
	if (trimmed === "") return "empty";
	if (trimmed.length <= JSON_DETECT_MAX && (trimmed[0] === "{" || trimmed[0] === "[") && parseJsonSafe(trimmed).ok) return "json";
	if (trimmed.startsWith("diff --git ")) return "diff";
	const scan = trimmed.length > SHAPE_SCAN_MAX ? trimmed.slice(0, SHAPE_SCAN_MAX) : trimmed;
	let hasMinus = false, hasPlus = false, hasHunk = false, hasMd = false, prevPipe = false;
	for (let start = 0, lines = 0; start <= scan.length && lines < SHAPE_SCAN_LINES; lines++) {
		const nl = scan.indexOf("\n", start), line = scan.slice(start, nl < 0 ? scan.length : nl).replace(/\r$/, "");
		start = nl < 0 ? scan.length + 1 : nl + 1;
		if (line.startsWith("--- ")) hasMinus = true;
		else if (line.startsWith("+++ ")) hasPlus = true;
		else if (line.startsWith("@@ ") && line.indexOf(" @@", 3) > 0) hasHunk = true;
		if (hasMinus && hasPlus && hasHunk) return "diff";
		if (!hasMd) {
			const s = line.trim();
			if (/^#{1,4} \S/.test(line) || line.startsWith("```") || (prevPipe && isTableSep(s)) || (/^ {0,6}(?:[-*+]|\d{1,4}\.) \S/.test(line) && hasInlineFormatting(line))) hasMd = true;
			prevPipe = s.startsWith("|") && s.endsWith("|") && s.length >= 3;
		}
	}
	return hasMd ? "markdown" : "plain";
}

/** Checks DoS safety limits before passing untrusted text to pi-tui's Markdown parser. */
export function markdownIsSafe(text: string, width = 80): boolean {
	if (width < MD_MIN_WIDTH || text.length > MD_MAX_CHARS) return false;
	let markers = 0;
	for (let start = 0; start <= text.length;) {
		const nl = text.indexOf("\n", start), end = nl < 0 ? text.length : nl;
		let pos = start, quotes = 0;
		for (; pos < end; pos++) { const c = text.charCodeAt(pos); if (c === 62) quotes++; else if (c !== 32 && c !== 9) break; }
		if (quotes > MD_MAX_QUOTES || pos - start > MD_MAX_PREFIX) return false;
		if (pos === end) markers = 0;
		else for (let i = pos; i < end; i++) if (INLINE_MARKERS.has(text[i] ?? "") && ++markers > MD_MAX_MARKERS) return false;
		start = nl < 0 ? text.length + 1 : nl + 1;
	}
	return true;
}

/** Rewrites `[label](url)` outside code spans into `label (url)` so URLs stay visible without OSC 8. */
function flattenMarkdownLinks(text: string): string {
	let inFence = false;
	return text.split("\n").map((line) => {
		if (line.startsWith("```")) { inFence = !inFence; return line; }
		if (inFence || !line.includes("](")) return line;
		return line.replace(MD_LINK, (_m, code: string | undefined, label: string, href: string) => code ?? (label === href.trim() ? href.trim() : `${label} (${href.trim()})`));
	}).join("\n");
}

function resolveMarkdownTheme(paint: Paint, kit: Pick<Kit, "highlight">, custom?: MarkdownTheme): MarkdownTheme {
	if (custom) return custom;
	if ((globalThis as Record<symbol, unknown>)[PI_THEME_SYMBOL] !== undefined) return getMarkdownTheme();
	const id = (t: string) => t;
	return {
		heading: (t) => paint.bold(paint.fg("accent", t)), link: (t) => paint.fg("accent", t), linkUrl: (t) => paint.fg("muted", t),
		code: (t) => paint.fg("accent", t), codeBlock: (t) => paint.fg("toolOutput", t), codeBlockBorder: (t) => paint.fg("dim", t),
		quote: (t) => paint.fg("muted", t), quoteBorder: (t) => paint.fg("border", t), hr: (t) => paint.fg("border", t),
		listBullet: (t) => paint.fg("accent", t), bold: (t) => paint.bold(t), italic: id, strikethrough: id, underline: id,
		highlightCode: (code, lang) => (lang ? kit.highlight(code, lang) : code.split("\n")),
	};
}

function wrapCapped(lines: readonly string[], width: number, maxLines: number, colorOf?: (line: string) => PaintKey, paint?: Paint): { readonly lines: string[]; readonly overflowed: boolean } {
	const w = safeWidth(width), out: string[] = [];
	for (const line of lines) {
		const parts = wrapTextWithAnsi(line, w), color = colorOf ? colorOf(line) : undefined;
		for (const part of parts.length > 0 ? parts : [""]) {
			if (out.length >= maxLines) return { lines: out, overflowed: true };
			out.push(paint && color ? paint.fg(color, part) : part);
		}
	}
	return { lines: out, overflowed: false };
}

const wrapStyled = (lines: readonly string[], width: number, paint: Paint, color: PaintKey): string[] =>
	wrapCapped(lines, width, MAX_RENDER_LINES, () => color, paint).lines;
const footerLines = (paint: Paint, width: number, path?: string): string[] =>
	path && cleanOneLine(path) ? wrapStyled([`Full output: ${shownPath(cleanOneLine(path))}`], width, paint, "dim") : [];
const truncationNotice = (paint: Paint, width: number, detail: string, path?: string): string[] =>
	wrapStyled([`… output truncated (${detail})${path ? ` · full output: ${shownPath(cleanOneLine(path))}` : ""}`], width, paint, "dim");

function clampStrings(value: unknown, maxChars: number, depth = 0): unknown {
	if (depth > MAX_JSON_DEPTH) throw new RangeError("JSON nesting depth exceeds limit");
	if (typeof value === "string") return value.length <= maxChars ? value : `${value.slice(0, maxChars)}… (${value.length - maxChars} more chars)`;
	if (Array.isArray(value)) return value.map((item) => clampStrings(item, maxChars, depth + 1));
	return isRecord(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clampStrings(v, maxChars, depth + 1)])) : value;
}

/** Pretty-prints, highlights, wraps losslessly, and caps a JSON value cleanly. */
export function formatJsonValue(value: unknown, options: JsonFormatOptions): string[] {
	const w = safeWidth(options.width), maxLines = options.maxLines ?? MAX_RENDER_LINES;
	let serialized: string;
	try {
		const target = options.maxStringChars !== undefined ? clampStrings(value, options.maxStringChars) : value;
		serialized = JSON.stringify(target, null, 2) ?? String(target);
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
		return wrapStyled(["(JSON value too deeply nested to pretty-print)"], w, options.paint, "dim");
	}
	const allLines = sanitizeTerminalText(serialized).split("\n");
	const clipped = allLines.length > maxLines, kept = clipped ? allLines.slice(0, maxLines) : allLines;
	let colored: string[];
	try {
		const hi = options.kit.highlight(kept.join("\n"), "json");
		colored = hi.length === kept.length ? hi.map((l) => l.replace(OSC8_LINK, "")) : kept.map((l) => options.paint.fg("toolOutput", l));
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		colored = kept.map((l) => options.paint.fg("toolOutput", l));
	}
	const wrapped = wrapCapped(colored, w, maxLines);
	if (!clipped && !wrapped.overflowed) {
		return options.fullOutputPath ? [...wrapped.lines, "", ...footerLines(options.paint, w, options.fullOutputPath)] : wrapped.lines;
	}
	const detail = clipped ? `${plural(Math.max(1, allLines.length - kept.length), "line")} omitted after ${maxLines}` : `capped at ${maxLines} lines`;
	return [...wrapped.lines, ...truncationNotice(options.paint, w, detail, options.fullOutputPath)];
}

/** Formats a parsed codemode script error with location, optional failing source line + caret, details, and prior-calls warning. */
export function formatScriptError(error: ScriptError, after: string | undefined, paint: Paint, width: number, sourceSnippet?: readonly string[]): string[] {
	const w = safeWidth(width);
	const lines = wrapStyled([sanitizeTerminalText(error.message)], w, paint, "error");
	if (error.line !== undefined) lines.push(...wrapStyled([`at codemode.js:${error.line}${error.column !== undefined ? `:${error.column}` : ""}`], w, paint, "muted"));
	if (sourceSnippet && sourceSnippet.length > 0) lines.push("", ...sourceSnippet);
	for (const detail of error.detail) lines.push(...wrapStyled([sanitizeTerminalText(detail)], w, paint, "error"));
	if (after) lines.push("", ...wrapStyled([sanitizeTerminalText(after)], w, paint, "warning"));
	return lines;
}

const diffColor = (l: string): PaintKey =>
	l.startsWith("@@ ") ? "accent" : l.startsWith("diff --git ") || l.startsWith("--- ") || l.startsWith("+++ ") || l.startsWith("index ") ? "muted"
		: l.startsWith("+") ? "success" : l.startsWith("-") ? "error" : "toolOutput";

function formatBoundedLines(text: string, paint: Paint, width: number, colorOf: (line: string) => PaintKey, trimEdges: boolean, fullOutputPath?: string): string[] {
	const w = safeWidth(width), limit = Math.min(MAX_RENDER_CHARS, Math.max(4_096, w * (MAX_RENDER_LINES + 2)));
	const dropped = Math.max(0, text.length - limit);
	const rawLines = sanitizeTerminalText(dropped > 0 ? text.slice(0, limit) : text).split("\n");
	if (trimEdges) {
		while (rawLines.length > 0 && rawLines[0]?.trim() === "") rawLines.shift();
		while (rawLines.length > 0 && rawLines.at(-1)?.trim() === "") rawLines.pop();
	}
	const wrapped = wrapCapped(rawLines, w, MAX_RENDER_LINES, colorOf, paint);
	if (dropped > 0 || wrapped.overflowed) return [...wrapped.lines, ...truncationNotice(paint, w, dropped > 0 ? plural(dropped, "more char") : `capped at ${MAX_RENDER_LINES} lines`, fullOutputPath)];
	return fullOutputPath ? [...wrapped.lines, ...(wrapped.lines.length > 0 ? [""] : []), ...footerLines(paint, w, fullOutputPath)] : wrapped.lines;
}

function attachImageAnchors(lines: string[], images: readonly ExtractedImage[], paint: Paint, width: number): FormattedCodemodeOutput {
	if (images.length === 0) return { lines, imageAnchors: [] };
	const w = safeWidth(width), plainLines = lines.map((l) => stripTerminalSequences(l)), anchors: ImageAnchor[] = [];
	let searchFrom = 0;
	for (const img of images) {
		let found = -1;
		if (img.savedPath) {
			for (let i = searchFrom; i < plainLines.length; i++) {
				const cur = plainLines[i] ?? "", next = plainLines[i + 1] ?? "";
				if (cur.includes(img.savedPath) || cur.includes(img.label) || (!next.includes(img.savedPath) && (cur + next).includes(img.savedPath))) { found = i; break; }
			}
		}
		if (found >= 0) { anchors.push({ line: found, imageIndex: img.index }); searchFrom = found + 1; }
		else { lines.push(truncateToWidth(paint.fg("muted", `[image ${img.index + 1}: ${img.label}]`), w, "…")); anchors.push({ line: lines.length - 1, imageIndex: img.index }); }
	}
	return { lines, imageAnchors: anchors };
}

/** Renders extracted codemode output for Sheet in either formatted or raw model-payload mode. */
/** What a failed script had returned by then, under its error. */
function beforeLines(before: string | undefined, paint: Paint, width: number): string[] {
	if (!before) return [];
	return ["", truncateToWidth(paint.fg("dim", "Returned before the error"), width, "…"), ...formatBoundedLines(before, paint, width, () => "toolOutput", true)];
}

export function formatCodemodeOutput(extracted: ExtractedCodemodeResult, options: FormatCodemodeOptions): FormattedCodemodeOutput {
	const { paint, kit, mode, markdownTheme } = options, w = safeWidth(options.width), fp = extracted.fullOutputPath;
	if (mode === "raw") {
		const header = `Raw model payload · ${plural(extracted.rawModelText.length, "char")} · ${plural(extracted.images.length, "image")} · press r for formatted`;
		return attachImageAnchors([truncateToWidth(paint.fg("dim", header), w, "…"), ...formatBoundedLines(extracted.rawModelText, paint, w, () => "toolOutput", false, fp)], extracted.images, paint, w);
	}
	let lines: string[];
	if (extracted.shape === "empty") lines = extracted.images.length > 0 ? [] : [truncateToWidth(paint.fg("dim", "(no output)"), w, "…"), ...footerLines(paint, w, fp)];
	else if (extracted.shape === "error") lines = extracted.scriptError ? [...formatScriptError(extracted.scriptError, extracted.scriptAfter, paint, w, options.sourceSnippet), ...beforeLines(extracted.scriptBefore, paint, w), ...footerLines(paint, w, fp)] : formatBoundedLines(extracted.cleanOutput, paint, w, () => "error", true, fp);
	else if (extracted.shape === "json") {
		const parsed = parseJsonSafe(extracted.cleanOutput.trim());
		if (parsed.ok) {
			try {
				const jsonStr = JSON.stringify(parsed.value, null, 2);
				lines = jsonStr !== undefined
					? formatJsonValue(parsed.value, { paint, kit, width: w, fullOutputPath: fp })
					: formatBoundedLines(extracted.cleanOutput, paint, w, () => "toolOutput", true, fp);
			} catch (error) {
				if (!(error instanceof RangeError)) throw error;
				lines = formatBoundedLines(extracted.cleanOutput, paint, w, () => "toolOutput", true, fp);
			}
		} else {
			lines = formatBoundedLines(extracted.cleanOutput, paint, w, () => "toolOutput", true, fp);
		}
	} else if (extracted.shape === "diff") lines = formatBoundedLines(extracted.cleanOutput, paint, w, diffColor, false, fp);
	else if (extracted.shape === "markdown") {
		const safe = sanitizeTerminalText(extracted.cleanOutput);
		lines = markdownIsSafe(safe, w)
			? [...new Markdown(flattenMarkdownLinks(safe), 0, 0, resolveMarkdownTheme(paint, kit, markdownTheme), { color: (l) => paint.fg("toolOutput", l) }).render(w).map((l) => l.replace(OSC8_LINK, "").trimEnd()), ...(fp ? ["", ...footerLines(paint, w, fp)] : [])]
			: formatBoundedLines(safe, paint, w, () => "toolOutput", true, fp);
	} else lines = formatBoundedLines(extracted.cleanOutput, paint, w, () => "toolOutput", true, fp);
	return attachImageAnchors(lines, extracted.images, paint, w);
}

function formatCallArgs(args: string, width: number, paint: Paint, kit: Pick<Kit, "highlight">): string[] {
	const clean = sanitizeTerminalText(args);
	if (clean === "[arguments omitted from live cache]" || clean === "[arguments unavailable]") return wrapStyled([clean], width, paint, "dim");
	const parsed = parseJsonSafe(clean.trim());
	if (!parsed.ok) return formatBoundedLines(clean, paint, width, () => "toolOutput", true);
	if (!isRecord(parsed.value)) return formatJsonValue(parsed.value, { paint, kit, width });
	const entries = Object.entries(parsed.value);
	if (entries.length === 0) return wrapStyled(["{}"], width, paint, "dim");
	return entries.flatMap(([key, val]) => {
		const k = sanitizeTerminalText(key);
		if (typeof val === "string") {
			const v = sanitizeTerminalText(val);
			return v.includes("\n") ? [truncateToWidth(paint.fg("accent", `${k}:`), width, "…"), ...v.split("\n").flatMap((p) => wrapStyled([`  ${p}`], width, paint, "toolOutput"))] : wrapStyled([`${k}: ${v}`], width, paint, "toolOutput");
		}
		if (typeof val === "number" || typeof val === "boolean" || val === null) return wrapStyled([`${k}: ${String(val)}`], width, paint, "toolOutput");
		return [truncateToWidth(paint.fg("accent", `${k}:`), width, "…"), ...formatJsonValue(val, { paint, kit, width: Math.max(1, width - 2) }).map((l) => truncateToWidth(`  ${l}`, width, "…"))];
	});
}

/** Formats a nested call's header, single non-duplicated args block, and output or reload note. */
export function formatNestedCallDetail(call: NestedCall, width: number, paint: Paint, kit: Pick<Kit, "highlight">): string[] {
	const w = safeWidth(width), name = cleanOneLine(call.name).replace(/\s+/g, " ") || "tool";
	const color: PaintKey = call.status === "error" ? "error" : call.status === "ok" ? "success" : "muted";
	const timing = call.durationMs !== undefined ? `  ${call.durationMs < 1_000 ? `${Math.round(call.durationMs)}ms` : `${(call.durationMs / 1_000).toFixed(1)}s`}` : "";
	const lines = [truncateToWidth(`${paint.bold(paint.fg("text", name))}  ${paint.fg(color, call.status)}${paint.fg("dim", timing)}`, w, "…")];
	if (call.args !== undefined && call.args.trim() !== "") lines.push("", truncateToWidth(paint.fg("dim", "Arguments"), w, "…"), ...formatCallArgs(call.args, w, paint, kit));
	lines.push("", truncateToWidth(paint.fg("dim", call.status === "error" ? "Error" : "Output"), w, "…"));
	if (call.output === OMITTED_OUTPUT) lines.push(...wrapStyled(["(nested output omitted from live cache; see script result)"], w, paint, "dim"));
	else if (call.output !== undefined || call.error !== undefined) {
		if (call.output) {
			const shape = detectPayloadShape(call.output), parsed = shape === "json" ? parseJsonSafe(call.output.trim()) : { ok: false as const };
			lines.push(...(parsed.ok ? formatJsonValue(parsed.value, { paint, kit, width: w }) : shape === "diff" ? formatBoundedLines(call.output, paint, w, diffColor, false)
				: formatBoundedLines(call.output, paint, w, () => (call.status === "error" && !call.error ? "error" : "toolOutput"), true)));
		}
		if (call.error && call.error !== call.output) lines.push(...formatBoundedLines(call.error, paint, w, () => "error", true));
	} else lines.push(...wrapStyled([call.status === "running" ? "(no output yet)" : "(nested result not retained after reload; see script result)"], w, paint, "dim"));
	return lines;
}

const cleanTargetId = (v: unknown): string | undefined => typeof v === "string" ? cleanOneLine(v).replace(/\.+$/, "").trim() || undefined : undefined;
const SWARM_ID = "([a-zA-Z0-9_-]+(?:\\.[a-zA-Z0-9_-]+)*)";
const SWARM_OUT = [new RegExp(`Started swarm [^\\n()]+ \\(${SWARM_ID}\\)`), new RegExp(`(?:Started|Stopped) swarm ${SWARM_ID}`), new RegExp(`Swarm ${SWARM_ID} has already ended`), new RegExp(`No swarm run ${SWARM_ID}`)];
const SUBAGENT_OUT = [/this agent is ([a-zA-Z0-9._-]+)\./, /^Started ([a-zA-Z0-9._-]+) on /m, /Talk to it with message\(\{\s*to:\s*"([a-zA-Z0-9._-]+)"/, /^Stopped ([a-zA-Z0-9._-]+)\./m, /^([a-zA-Z0-9._-]+) \([^)\n]+\) (?:finished|failed|was stopped|was cancelled|reached)/m];

/** Detects whether a nested call targets a drillable subagent or swarm run. */
export function detectNestedDrillTarget(call: Pick<NestedCall, "name"> & Partial<NestedCall>): NestedDrillTarget | undefined {
	const rawName = shortName(call.name).toLowerCase(), tool = rawName.startsWith("tools.") ? rawName.slice("tools.".length) : rawName;
	const parsed = call.args ? parseJsonSafe(call.args.trim()) : { ok: false as const }, argsObj = parsed.ok && isRecord(parsed.value) ? parsed.value : undefined;
	const out = call.output ? sanitizeTerminalText(call.output) : "";
	if (tool === "subagent" || tool === "stop_subagent") {
		const name = cleanTargetId(SUBAGENT_OUT.map((re) => re.exec(out)?.[1]).find(Boolean) ?? argsObj?.name ?? argsObj?.id);
		return name && !NON_SUBAGENT.has(name.toLowerCase()) ? { kind: "subagent", name } : undefined;
	}
	if (tool === "message") {
		const to = cleanTargetId(argsObj?.to ?? (call.args ? /"to"\s*:\s*"([a-zA-Z0-9._-]+)"/.exec(call.args)?.[1] : undefined));
		return to && !NON_SUBAGENT.has(to.toLowerCase()) ? { kind: "subagent", name: to } : undefined;
	}
	if (tool === "swarm") {
		const id = cleanTargetId(argsObj?.id ?? SWARM_OUT.map((re) => re.exec(out)?.[1]).find(Boolean));
		return id ? { kind: "swarm", id } : undefined;
	}
	return undefined;
}

export type CodemodeDrillHandler = (target: NestedDrillTarget) => boolean;

const DRILL_HANDLER_SYMBOL = Symbol.for("pi-extras.codemode-drill.v1");

/**
 * Registers (or clears, when undefined) the process-wide drill-down handler
 * for nested subagent/swarm calls in the codemode popup. Returns a disposer
 * that clears the handler only if it is still the active registration.
 */
export function shareDrillHandler(handler: CodemodeDrillHandler | undefined): () => void {
	const store = globalThis as Record<symbol, unknown>;
	if (handler === undefined) {
		delete store[DRILL_HANDLER_SYMBOL];
		return () => {};
	}
	store[DRILL_HANDLER_SYMBOL] = handler;
	return () => {
		if (store[DRILL_HANDLER_SYMBOL] === handler) delete store[DRILL_HANDLER_SYMBOL];
	};
}

/** Invokes the registered drill-down handler for a nested subagent or swarm target. */
export function invokeDrillTarget(target: NestedDrillTarget): boolean {
	const handler = (globalThis as Record<symbol, unknown>)[DRILL_HANDLER_SYMBOL];
	if (typeof handler !== "function") return false;
	return (handler as CodemodeDrillHandler)(target) === true;
}
