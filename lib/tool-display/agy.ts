/**
 * First-class tool renderers for Antigravity thin-client tools (`agy_read`,
 * `agy_edit`, `agy_bash`, `agy_search`, `agy_subagent`, `agy_tool`). These
 * account for ~65% of top-level calls in Antigravity-backed Pi sessions; giving
 * them native formatting replaces raw `{}` edit payloads and shell exit-code
 * boilerplate with diffs, line ranges, and concise command output.
 */
import { SEP } from "../cc-phase.ts";
import { stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import type { Outcome, Seg } from "../band/band.ts";
import { diffStats, sanitize } from "./format.ts";
import {
	absolutePath, codeLines, errorLines, head, more, mutedSeg, pathSeg, plural,
	resultText, shownPath, stringArg, tailed, textLines, titleSeg, wrapAll, type Kit,
} from "./kit.ts";
import { foreignSpec, type ForeignTool } from "./foreign.ts";
import { toolRenderers, type ToolSpec, type View } from "./tool.ts";

const AGY_TOOLS = new Set(["agy_read", "agy_edit", "agy_bash", "agy_search", "agy_subagent", "agy_tool"]);
const BASH_PREVIEW_LINES = 4;
const DIFF_PREVIEW_LINES = 16;

export function isAgyTool(name: string): boolean {
	return AGY_TOOLS.has(name);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function detailsOf(view: View): Record<string, unknown> {
	return isRecord(view.result?.details) ? view.result.details : {};
}

function detailString(view: View, ...keys: string[]): string | undefined {
	const det = detailsOf(view);
	for (const key of keys) {
		const val = det[key];
		if (typeof val === "string" && val.trim() !== "") return val.trim();
	}
	return stringArg(view.context.args, ...keys);
}

const failed = (view: View): boolean => !view.context.isPartial && view.context.isError;

function cleanOneLine(text: string): string {
	return sanitize(stripTerminalSequences(text)).replace(/\s+/g, " ").trim();
}

// ── agy_read ──

const READ_HEADER_RE = /^Showing lines (\d+-\d+ of \d+)\r?\n?/;

function agyReadSpec(): ToolSpec {
	return {
		name: "agy_read",
		label: () => "read",
		title(view) {
			const path = detailString(view, "path", "Path", "file_path");
			const raw = view.result ? resultText(view.result) : "";
			const range = READ_HEADER_RE.exec(raw)?.[1];
			return [
				titleSeg("read"),
				pathSeg(view.kit, path, view.context.cwd),
				...(range ? [mutedSeg(`${SEP}${range} lines`)] : []),
			];
		},
		body(view, width) {
			if (failed(view)) return wrapAll(errorLines(view.paint, resultText(view.result)), width);
			if (!view.context.expanded || !view.result) return [];
			const raw = resultText(view.result).replace(READ_HEADER_RE, "");
			const path = detailString(view, "path", "Path", "file_path");
			return wrapAll(codeLines(view.paint, view.kit, textLines(raw), path ? view.kit.language(path) : undefined), width);
		},
		details(view) {
			const path = detailString(view, "path", "Path", "file_path");
			return path ? shownPath(absolutePath(path, view.context.cwd)) : "(no path)";
		},
		output(view, width) {
			if (failed(view)) return wrapAll(errorLines(view.paint, resultText(view.result)), width);
			const raw = resultText(view.result).replace(READ_HEADER_RE, "");
			const path = detailString(view, "path", "Path", "file_path");
			return wrapAll(codeLines(view.paint, view.kit, textLines(raw), path ? view.kit.language(path) : undefined), width);
		},
	};
}

// ── agy_edit ──

function extractAgyDiff(view: View): string | undefined {
	const det = detailsOf(view);
	const diffs = det.diffs;
	if (Array.isArray(diffs)) {
		const parts = diffs.map((each: unknown) => (isRecord(each) ? each.diff : each)).filter((d): d is string => typeof d === "string" && d.trim() !== "");
		if (parts.length > 0) return parts.join("\n");
	}
	if (typeof det.diff === "string" && det.diff.trim() !== "") return det.diff;
	return undefined;
}

const UNIFIED_DIFF_RE = /^(?:@@ |--- |\+\+\+ )/m;

function agyDiffStats(diff: string): { readonly added: number; readonly removed: number } {
	if (!UNIFIED_DIFF_RE.test(diff)) {
		const pi = diffStats(diff);
		if (pi.added > 0 || pi.removed > 0) return pi;
	}
	let added = 0;
	let removed = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+") && !line.startsWith("+++")) added++;
		else if (line.startsWith("-") && !line.startsWith("---")) removed++;
	}
	return { added, removed };
}

function agyEditSpec(): ToolSpec {
	return {
		name: "agy_edit",
		label: () => "edit",
		title(view) {
			const path = detailString(view, "path", "Path", "file_path");
			const diff = extractAgyDiff(view);
			const stats = diff ? agyDiffStats(diff) : undefined;
			return [
				titleSeg("edit"),
				pathSeg(view.kit, path, view.context.cwd),
				...(stats ? [
					mutedSeg(SEP),
					{ text: `+${stats.added}`, color: "success" },
					{ text: " ", color: "dim" },
					{ text: `-${stats.removed}`, color: "error" },
				] : []),
			];
		},
		body(view, width) {
			if (failed(view)) return wrapAll(errorLines(view.paint, resultText(view.result)), width);
			const diff = extractAgyDiff(view);
			if (!diff) return [];
			const colored = wrapAll(view.kit.diff(sanitize(stripTerminalSequences(diff))).split("\n"), width);
			if (view.context.expanded) return colored;
			return head(colored, DIFF_PREVIEW_LINES, (hidden) =>
				truncateToWidth(more(view.paint, view.kit, plural(hidden, "more line")), width, "…"),
			);
		},
		details(view) {
			const path = detailString(view, "path", "Path", "file_path");
			return path ? shownPath(absolutePath(path, view.context.cwd)) : "(no path)";
		},
		output(view, width) {
			if (failed(view)) return wrapAll(errorLines(view.paint, resultText(view.result)), width);
			const diff = extractAgyDiff(view);
			if (diff) return wrapAll(view.kit.diff(sanitize(stripTerminalSequences(diff))).split("\n"), width);
			const text = resultText(view.result).trim();
			return text && text !== "{}" ? wrapAll(textLines(text).map((l) => view.paint.fg("toolOutput", l)), width) : [view.paint.fg("dim", "(edited)")];
		},
	};
}

// ── agy_bash ──

const AGY_EXIT_RE = /^Command exited with code (-?\d+)\.\s*(?:(?:\r?\n)+|$)(?:Command output:\s*(?:\r?\n)?)?/;

function parseAgyBash(raw: string): { readonly exitCode?: number; readonly body: string } {
	const match = AGY_EXIT_RE.exec(raw);
	if (!match) {
		const cleaned = raw.replace(/^No output from the command\.?\s*$/i, "");
		return { body: cleaned };
	}
	const parsed = Number.parseInt(match[1] ?? "", 10);
	const rest = raw.slice(match[0].length).replace(/^No output from the command\.?\s*$/i, "");
	return { ...(Number.isFinite(parsed) ? { exitCode: parsed } : {}), body: rest };
}

function agyBashSpec(): ToolSpec {
	return {
		name: "agy_bash",
		label: () => "bash",
		title(view) {
			const cmd = detailString(view, "command", "CommandLine", "title");
			return [
				{ text: "$ ", color: "accent", bold: true },
				{ text: cmd ? cleanOneLine(cmd) : "bash", color: "text", bold: true },
			];
		},
		outcome(view): Outcome | undefined {
			if (view.context.isPartial || !view.result) return undefined;
			const parsed = parseAgyBash(resultText(view.result));
			if (view.context.isError || (parsed.exitCode !== undefined && parsed.exitCode !== 0)) return "fail";
			return "ok";
		},
		failure(view): Seg[] | undefined {
			if (view.context.isPartial || !view.result) return undefined;
			const parsed = parseAgyBash(resultText(view.result));
			if (parsed.exitCode !== undefined && parsed.exitCode !== 0) {
				return [{ text: `exit ${parsed.exitCode}`, color: "error" }];
			}
			return undefined;
		},
		body(view, width) {
			if (!view.result) return [];
			const parsed = parseAgyBash(resultText(view.result));
			const lines = textLines(parsed.body).filter((l, i, all) => !(i === all.length - 1 && l === ""));
			if (lines.length === 0) return [];
			const color = failed(view) || (parsed.exitCode !== undefined && parsed.exitCode !== 0) ? "error" : "toolOutput";
			const styled = lines.map((l) => view.paint.fg(color, l));
			if (view.context.expanded) return wrapAll(styled, width);
			return tailed(styled, BASH_PREVIEW_LINES, width, (hidden) => more(view.paint, view.kit, plural(hidden, "earlier line")));
		},
		details(view) {
			const cmd = detailString(view, "command", "CommandLine", "title");
			return cmd ? cleanOneLine(cmd) : "bash";
		},
		output(view, width) {
			if (!view.result) return [view.paint.fg("dim", "(running…)")];
			const parsed = parseAgyBash(resultText(view.result));
			const lines = textLines(parsed.body);
			if (lines.length === 0 || (lines.length === 1 && lines[0] === "")) return [view.paint.fg("dim", "(no output)")];
			const color = failed(view) || (parsed.exitCode !== undefined && parsed.exitCode !== 0) ? "error" : "toolOutput";
			return wrapAll(lines.map((l) => view.paint.fg(color, l)), width);
		},
	};
}

// ── agy_search / agy_subagent / agy_tool ──

function agyGenericSpec(tool: ForeignTool): ToolSpec {
	const base = foreignSpec(tool);
	const shortLabel = tool.name.replace(/^agy_/, "");
	return {
		...base,
		label: () => shortLabel,
		title(view) {
			const det = detailsOf(view);
			const role = typeof det.agentRole === "string" && det.agentRole.trim() ? cleanOneLine(det.agentRole) : undefined;
			const detail = detailString(view, "query", "title", "path", "command");
			const headLabel = role ? `${shortLabel} ${role}` : shortLabel;
			return [titleSeg(headLabel), ...(detail ? [{ text: ` ${cleanOneLine(detail)}`, color: "toolOutput" } satisfies Seg] : [])];
		},
	};
}

export function agySpec(tool: ForeignTool): ToolSpec {
	if (tool.name === "agy_read") return agyReadSpec();
	if (tool.name === "agy_edit") return agyEditSpec();
	if (tool.name === "agy_bash") return agyBashSpec();
	return agyGenericSpec(tool);
}

export function agyRenderers(kit: Kit, tool: ForeignTool) {
	return toolRenderers(kit, agySpec(tool));
}
