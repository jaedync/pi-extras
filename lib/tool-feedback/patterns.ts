/**
 * Local Patterns clusterer: joins explicit `tool-feedback.jsonl` reports with
 * automatic `tool-traces.jsonl` failure/slow/retry traces, normalizes dynamic
 * tokens into stable signatures, ranks recurring friction clusters by impact,
 * and formats a safe ASD-STE100 Markdown or JSON report.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { feedbackPath, type FeedbackRecord, type Severity } from "./core.ts";
import { tracePath, type TraceRecord } from "./trace.ts";

const SEVERITY_RANK: Readonly<Record<Severity, number>> = { low: 1, medium: 2, high: 3 };
const SEVERITY_WEIGHT: Readonly<Record<Severity, number>> = { low: 1, medium: 2, high: 4 };
const MAX_SAMPLES = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const STRIP_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export interface PatternsOptions {
	feedbackFile?: string;
	traceFile?: string;
	days?: number;
	tool?: string;
	limit?: number;
	now?: Date;
}

export interface PatternCluster {
	id: string;
	tool: string;
	category: string;
	signature: string;
	score: number;
	sessions: number;
	feedbackCount: number;
	traceCount: number;
	maxSeverity: Severity;
	firstSeen: string;
	lastSeen: string;
	kinds: string[];
	models: string[];
	sampleIntents: string[];
	sampleReports: string[];
	sampleWorkarounds: string[];
	sampleErrors: string[];
}

export interface PatternsReport {
	generatedAt: string;
	feedbackFile: string;
	traceFile: string;
	days?: number;
	toolFilter?: string;
	feedbackCount: number;
	traceCount: number;
	uniqueSessions: number;
	skippedLines: number;
	clusters: PatternCluster[];
}

interface MutableCluster {
	id: string;
	tool: string;
	category: string;
	signature: string;
	sessions: Set<string>;
	feedbackCount: number;
	traceCount: number;
	maxSeverity: Severity;
	firstSeen: string;
	firstSeenMs: number;
	lastSeen: string;
	lastSeenMs: number;
	kinds: Set<string>;
	models: Set<string>;
	sampleIntents: string[];
	sampleReports: string[];
	sampleWorkarounds: string[];
	sampleErrors: string[];
}

/** Replace volatile paths, IDs, URLs, timestamps, and agent rosters while preserving HTTP and exit codes. */
export function normalizeErrorSignature(text: string): string {
	return text
		.replace(STRIP_CONTROL, "")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/\bAgents:\s*[^\n]+?(?:\.\s+(?=[A-Z])|\.?$)/gi, "Agents: <list>.")
		.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
		.replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?\b/g, "<timestamp>")
		.replace(/https?:\/\/[^\s"'<>]+/gi, (url) => {
			const tail = /[),.;:]+$/.exec(url);
			return tail ? `<url>${tail[0]}` : "<url>";
		})
		.replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, "<path>")
		.replace(/\b[0-9a-f]{12,}\b/gi, "<hex>")
		.replace(/\b(http\s+\d{3}|exit(?:\s+code)?\s+\d+)\b|\b\d+(?:\.\d+)?(?:ms|s|m|kb|mb|gb|gib|b)?\b/gi, (_match, preserved: string | undefined) =>
			preserved ? preserved.toLowerCase() : "<n>",
		)
		.toLowerCase()
		.replace(/[\s.!?;:,]+$/g, "")
		.slice(0, 140);
}

function parseJsonLines<T>(file: string): { rows: T[]; skipped: number } {
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return { rows: [], skipped: 0 };
		throw error;
	}
	const rows: T[] = [];
	let skipped = 0;
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				rows.push(parsed as T);
			} else {
				skipped++;
			}
		} catch (error) {
			if (error instanceof SyntaxError) skipped++;
			else throw error;
		}
	}
	return { rows, skipped };
}

function addUniqueSample(list: string[], value: string | undefined): void {
	if (!value) return;
	const clean = value.replace(STRIP_CONTROL, "").replace(/\s+/g, " ").trim();
	if (!clean || list.includes(clean) || list.length >= MAX_SAMPLES) return;
	list.push(clean);
}

function maxSeverity(a: Severity, b: Severity): Severity {
	return SEVERITY_RANK[b] > SEVERITY_RANK[a] ? b : a;
}

function matchesTool(recordTool: string, filter: string | undefined): boolean {
	if (!filter) return true;
	const lower = filter.toLowerCase();
	const actual = recordTool.toLowerCase();
	return actual === lower || actual.startsWith(`${lower}:`);
}

function clusterKey(tool: string, category: string, signature: string): { key: string; id: string } {
	const key = `${tool.toLowerCase()}\n${category}\n${signature}`;
	const id = createHash("sha256").update(key).digest("hex").slice(0, 10);
	return { key, id };
}

function getOrCreateCluster(
	map: Map<string, MutableCluster>,
	tool: string,
	category: string,
	signature: string,
	timeIso: string,
	timeMs: number,
): MutableCluster {
	const { key, id } = clusterKey(tool, category, signature);
	let cluster = map.get(key);
	if (!cluster) {
		cluster = {
			id,
			tool,
			category,
			signature,
			sessions: new Set<string>(),
			feedbackCount: 0,
			traceCount: 0,
			maxSeverity: "low",
			firstSeen: timeIso,
			firstSeenMs: timeMs,
			lastSeen: timeIso,
			lastSeenMs: timeMs,
			kinds: new Set<string>(),
			models: new Set<string>(),
			sampleIntents: [],
			sampleReports: [],
			sampleWorkarounds: [],
			sampleErrors: [],
		};
		map.set(key, cluster);
	}
	if (timeMs < cluster.firstSeenMs) {
		cluster.firstSeenMs = timeMs;
		cluster.firstSeen = timeIso;
	}
	if (timeMs > cluster.lastSeenMs) {
		cluster.lastSeenMs = timeMs;
		cluster.lastSeen = timeIso;
	}
	return cluster;
}

function scoreCluster(cluster: MutableCluster, nowMs: number): number {
	const sessionScore = cluster.sessions.size * 4;
	const volumeScore = cluster.feedbackCount * 3 + cluster.traceCount;
	const severityScore = SEVERITY_WEIGHT[cluster.maxSeverity];
	const ageMs = nowMs - cluster.lastSeenMs;
	const recencyScore = ageMs >= 0 && ageMs <= DAY_MS ? 3 : ageMs >= 0 && ageMs <= 7 * DAY_MS ? 2 : 0;
	return sessionScore + volumeScore + severityScore + recencyScore;
}

function validateOptions(options: PatternsOptions): { nowMs: number; days?: number; toolFilter?: string; limit: number } {
	const nowDate = options.now ?? new Date();
	const nowMs = nowDate.getTime();
	if (!Number.isFinite(nowMs)) throw new Error("now must be a valid Date");
	if (options.days !== undefined && (!Number.isFinite(options.days) || options.days <= 0)) {
		throw new Error("days must be a positive number");
	}
	const limit = options.limit ?? 20;
	if (!Number.isInteger(limit) || limit < 1) throw new Error("limit must be a positive integer");
	const toolFilter = options.tool !== undefined ? options.tool.trim() : undefined;
	if (options.tool !== undefined && !toolFilter) throw new Error("tool filter must not be empty");
	return { nowMs, ...(options.days !== undefined ? { days: options.days } : {}), ...(toolFilter ? { toolFilter } : {}), limit };
}

/** Read local feedback and trace logs, cluster recurring issues, and return ranked patterns. */
export function analyzePatterns(options: PatternsOptions = {}): PatternsReport {
	const { nowMs, days, toolFilter, limit } = validateOptions(options);
	const feedbackFile = options.feedbackFile ?? feedbackPath();
	const traceFile = options.traceFile ?? tracePath();
	const cutoffMs = days !== undefined ? nowMs - days * DAY_MS : undefined;

	const feedbackParsed = parseJsonLines<Partial<FeedbackRecord>>(feedbackFile);
	const traceParsed = parseJsonLines<Partial<TraceRecord>>(traceFile);
	let skippedLines = feedbackParsed.skipped + traceParsed.skipped;

	const clusters = new Map<string, MutableCluster>();
	const allSessions = new Set<string>();
	let feedbackCount = 0;
	let traceCount = 0;

	for (const row of feedbackParsed.rows) {
		if (typeof row.tool !== "string" || typeof row.what_happened !== "string" || typeof row.time !== "string") {
			skippedLines++;
			continue;
		}
		const timeMs = Date.parse(row.time);
		if (!Number.isFinite(timeMs)) {
			skippedLines++;
			continue;
		}
		if ((cutoffMs !== undefined && timeMs < cutoffMs) || !matchesTool(row.tool, toolFilter)) continue;
		feedbackCount++;
		const session = typeof row.session === "string" ? row.session : "unknown";
		allSessions.add(session);

		const hasError = typeof row.last_error === "string" && row.last_error.trim().length > 0;
		const category = hasError ? "error" : (typeof row.kind === "string" ? row.kind : "feedback");
		const signature = normalizeErrorSignature(hasError ? (row.last_error ?? "") : row.what_happened);
		const cluster = getOrCreateCluster(clusters, row.tool, category, signature || "unspecified", new Date(timeMs).toISOString(), timeMs);
		cluster.feedbackCount++;
		cluster.sessions.add(session);
		if (row.severity === "low" || row.severity === "medium" || row.severity === "high") {
			cluster.maxSeverity = maxSeverity(cluster.maxSeverity, row.severity);
		}
		if (typeof row.kind === "string") cluster.kinds.add(row.kind);
		if (typeof row.model === "string") cluster.models.add(row.model);
		addUniqueSample(cluster.sampleReports, row.what_happened);
		addUniqueSample(cluster.sampleWorkarounds, row.workaround);
		addUniqueSample(cluster.sampleErrors, row.last_error);
	}

	for (const row of traceParsed.rows) {
		if (typeof row.tool !== "string" || typeof row.time !== "string" || !Array.isArray(row.reasons)) {
			skippedLines++;
			continue;
		}
		const timeMs = Date.parse(row.time);
		if (!Number.isFinite(timeMs)) {
			skippedLines++;
			continue;
		}
		if ((cutoffMs !== undefined && timeMs < cutoffMs) || !matchesTool(row.tool, toolFilter)) continue;
		traceCount++;
		const session = typeof row.session === "string" ? row.session : "unknown";
		allSessions.add(session);

		const isError = row.is_error === true;
		const category = isError ? "error" : (row.reasons.includes("retry") ? "retry" : "slow");
		const rawSig = isError && typeof row.error_text === "string" && row.error_text.trim().length > 0
			? row.error_text
			: `${category}:${typeof row.args_summary === "string" ? row.args_summary : row.tool}`;
		const signature = normalizeErrorSignature(rawSig);
		const cluster = getOrCreateCluster(clusters, row.tool, category, signature || category, new Date(timeMs).toISOString(), timeMs);
		cluster.traceCount++;
		cluster.sessions.add(session);
		if (isError) cluster.maxSeverity = maxSeverity(cluster.maxSeverity, "medium");
		for (const reason of row.reasons) {
			if (typeof reason === "string") cluster.kinds.add(`trace:${reason}`);
		}
		if (typeof row.model === "string") cluster.models.add(row.model);
		addUniqueSample(cluster.sampleIntents, row.intent);
		addUniqueSample(cluster.sampleErrors, row.error_text);
	}

	const ranked: PatternCluster[] = [...clusters.values()]
		.map((cluster) => ({
			id: cluster.id,
			tool: cluster.tool,
			category: cluster.category,
			signature: cluster.signature,
			score: scoreCluster(cluster, nowMs),
			sessions: cluster.sessions.size,
			feedbackCount: cluster.feedbackCount,
			traceCount: cluster.traceCount,
			maxSeverity: cluster.maxSeverity,
			firstSeen: cluster.firstSeen,
			lastSeen: cluster.lastSeen,
			kinds: [...cluster.kinds].sort(),
			models: [...cluster.models].sort(),
			sampleIntents: cluster.sampleIntents,
			sampleReports: cluster.sampleReports,
			sampleWorkarounds: cluster.sampleWorkarounds,
			sampleErrors: cluster.sampleErrors,
		}))
		.sort((a, b) => b.score - a.score || b.sessions - a.sessions || Date.parse(b.lastSeen) - Date.parse(a.lastSeen) || a.tool.localeCompare(b.tool) || a.id.localeCompare(b.id))
		.slice(0, limit);

	return {
		generatedAt: new Date(nowMs).toISOString(),
		feedbackFile,
		traceFile,
		...(days !== undefined ? { days } : {}),
		...(toolFilter !== undefined ? { toolFilter } : {}),
		feedbackCount,
		traceCount,
		uniqueSessions: allSessions.size,
		skippedLines,
		clusters: ranked,
	};
}

/** Escape raw HTML, pipes, and line breaks for safe Markdown prose and table cells. */
export function escapeMarkdownText(value: string): string {
	return value
		.replace(STRIP_CONTROL, "")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/\|/g, "\\|");
}

/** Wrap text in a CommonMark inline code span using a backtick fence longer than any internal run. */
export function inlineCode(value: string, forTableCell = false): string {
	const flat = value.replace(STRIP_CONTROL, "").replace(/\s+/g, " ").trim();
	const body = forTableCell ? flat.replace(/\|/g, "\\|") : flat;
	let longest = 0;
	for (const match of body.matchAll(/`+/g)) {
		if (match[0].length > longest) longest = match[0].length;
	}
	const fence = "`".repeat(longest + 1);
	const needsSpace = body.startsWith("`") || body.endsWith("`");
	return needsSpace ? `${fence} ${body} ${fence}` : `${fence}${body}${fence}`;
}

/** Format a PatternsReport as concise, HTML-safe Markdown ready for terminal reading or Postbox publishing. */
export function formatPatternsMarkdown(report: PatternsReport): string {
	const out: string[] = [];
	out.push("# Tool Patterns Report");
	out.push("");
	const windowText = report.days !== undefined ? `Last ${report.days} day(s).` : "All recorded history.";
	const filterText = report.toolFilter ? ` Tool filter: ${inlineCode(report.toolFilter)}.` : "";
	const skippedText = report.skippedLines > 0 ? ` Skipped ${report.skippedLines} malformed line(s).` : "";
	out.push(`Generated ${escapeMarkdownText(report.generatedAt)}. ${windowText}${filterText} Read ${report.feedbackCount} feedback record(s) and ${report.traceCount} trace record(s) across ${report.uniqueSessions} session(s).${skippedText}`);
	out.push("");

	if (report.clusters.length === 0) {
		out.push("Zero matching clusters found in the selected range.");
		return out.join("\n");
	}

	out.push("## Ranked Clusters");
	out.push("");
	out.push("| Rank | Score | Tool | Category | Sessions | Feedback | Traces | Severity | Last Seen | Pattern |");
	out.push("| ---: | ---: | :--- | :--- | ---: | ---: | ---: | :--- | :--- | :--- |");
	for (const [index, cluster] of report.clusters.entries()) {
		const dateOnly = escapeMarkdownText(cluster.lastSeen.slice(0, 10));
		out.push(`| ${index + 1} | ${cluster.score} | ${inlineCode(cluster.tool, true)} | ${escapeMarkdownText(cluster.category)} | ${cluster.sessions} | ${cluster.feedbackCount} | ${cluster.traceCount} | ${escapeMarkdownText(cluster.maxSeverity)} | ${dateOnly} | ${inlineCode(cluster.signature.slice(0, 80), true)} |`);
	}
	out.push("");
	out.push("## Cluster Details");
	for (const [index, cluster] of report.clusters.entries()) {
		out.push("");
		out.push(`### ${index + 1}. ${inlineCode(cluster.tool)} (${escapeMarkdownText(cluster.category)}, score ${cluster.score}, ${cluster.sessions} session(s))`);
		out.push(`- Signature: ${inlineCode(cluster.signature)}`);
		const kindsText = cluster.kinds.length > 0 ? cluster.kinds.map(escapeMarkdownText).join(", ") : "none";
		out.push(`- Volume: ${cluster.feedbackCount} feedback, ${cluster.traceCount} trace(s), max severity ${inlineCode(cluster.maxSeverity)}, kinds: ${kindsText}`);
		if (cluster.models.length > 0) out.push(`- Models: ${cluster.models.map(escapeMarkdownText).join(", ")}`);
		if (cluster.sampleIntents.length > 0) {
			out.push("- Sample intents:");
			for (const intent of cluster.sampleIntents) out.push(`  - ${escapeMarkdownText(intent)}`);
		}
		if (cluster.sampleReports.length > 0) {
			out.push("- Sample reports:");
			for (const sample of cluster.sampleReports) out.push(`  - ${escapeMarkdownText(sample)}`);
		}
		if (cluster.sampleErrors.length > 0) {
			out.push("- Sample errors:");
			for (const err of cluster.sampleErrors) out.push(`  - ${inlineCode(err.slice(0, 200))}`);
		}
		if (cluster.sampleWorkarounds.length > 0) {
			out.push("- Workarounds:");
			for (const workaround of cluster.sampleWorkarounds) out.push(`  - ${escapeMarkdownText(workaround)}`);
		}
	}
	return out.join("\n");
}
