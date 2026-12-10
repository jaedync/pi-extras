/**
 * Google AI Ultra plan helpers and local 30-day usage tracker.
 *
 * The Google AI Ultra third-party pilot uses a shared monthly allowance on
 * `interactions:createPerUserQuota`, separate from Google Antigravity's
 * 5h/weekly limits. Google does not expose a usage meter or rate-limit
 * headers for it yet, and Pi's catalog sets all token rates for the plan to 0.
 *
 * This module prices `google-ai-ultra` turns at Gemini API list rates (from
 * Pi's `google` provider when available, else built-in rates) and scans local
 * session files incrementally with a shared offset index so the footer and
 * `usage` tool can track 30-day token and list-price burn.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { acquireLock, type FileLock, type LockOptions } from "./file-lock.ts";
import { estimateUsageCost, formatMoney, type ModelCost, type UsageCounts } from "./status-plus-logic.ts";
import { formatTokens } from "./status-plus-render.ts";

export const GOOGLE_AI_ULTRA_PROVIDER = "google-ai-ultra";
export const GOOGLE_AI_ULTRA_NOTE = "monthly quota not exposed by Google";
export const GOOGLE_AI_ULTRA_WINDOW_DAYS = 30;
export const GOOGLE_AI_ULTRA_WINDOW_MS = GOOGLE_AI_ULTRA_WINDOW_DAYS * 86_400_000;
export const GOOGLE_AI_ULTRA_INDEX_FILE = "google-ai-ultra-v1.json";

/** Gemini API list rates (USD per 1M tokens) from Pi's `google` catalog for the four pilot models. */
export const GOOGLE_AI_ULTRA_LIST_RATES: Readonly<Record<string, ModelCost>> = {
	"gemini-3.5-flash-lite": { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
	"gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
	"gemini-4-neon": { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
	"gemini-4-carbon": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
};

export interface ModelLookup {
	find(provider: string, id: string): { cost?: ModelCost } | undefined;
}

function hasPositiveRate(cost: ModelCost | undefined): cost is ModelCost {
	if (!cost) return false;
	return cost.input > 0 || cost.output > 0 || cost.cacheRead > 0 || cost.cacheWrite > 0;
}

/** Gemini API list rates for a `google-ai-ultra` model: registry's `google` entry first, else built-in rates. */
export function googleAiUltraListCost(modelId: string, registry?: ModelLookup): ModelCost | undefined {
	const fromRegistry = registry?.find("google", modelId)?.cost;
	if (hasPositiveRate(fromRegistry)) return fromRegistry;
	return GOOGLE_AI_ULTRA_LIST_RATES[modelId];
}

export function estimateGoogleAiUltraCost(modelId: string, usage: UsageCounts, registry?: ModelLookup): number {
	const cost = googleAiUltraListCost(modelId, registry);
	return cost ? estimateUsageCost(usage, cost) : 0;
}

export interface GoogleAiUltraRecord {
	ts: number;
	model: string;
	id: string;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	reasoning: number;
	totalTokens: number;
	listUsd: number;
}

export interface GoogleAiUltraModelUsage {
	requests: number;
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	reasoning: number;
	totalTokens: number;
	estimatedListUsd: number;
}

export interface GoogleAiUltraUsageSummary {
	windowDays: number;
	since: string;
	requests: number;
	tokens: {
		input: number;
		cacheRead: number;
		cacheWrite: number;
		output: number;
		reasoning: number;
		total: number;
	};
	estimatedListUsd: number;
	byModel: Record<string, GoogleAiUltraModelUsage>;
}

const MARKER_TEXT = '"google-ai-ultra"';
const MARKER_BYTES = Buffer.from(MARKER_TEXT);
const CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;
const INDEX_VERSION = 1;
const TRACKER_LOCK: LockOptions = { staleMs: 30_000, settleMs: 5_000 };
const LOCK_WAIT_MS = 1_500;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const nonNeg = (value: unknown): number => (finite(value) && value > 0 ? value : 0);
const money = (value: number): number => Math.round(value * 100) / 100;

function extractUsageRecord(
	ts: number,
	model: string,
	id: string,
	usage: Record<string, unknown>,
	registry?: ModelLookup,
): GoogleAiUltraRecord {
	const input = nonNeg(usage.input);
	const output = nonNeg(usage.output);
	const cacheRead = nonNeg(usage.cacheRead);
	const cacheWrite = nonNeg(usage.cacheWrite);
	const reasoning = nonNeg(usage.reasoning);
	const rawTotal = nonNeg(usage.totalTokens);
	const totalTokens = rawTotal > 0 ? rawTotal : input + output + cacheRead + cacheWrite;
	const rawCost = typeof usage.cost === "object" && usage.cost !== null ? (usage.cost as { total?: unknown }).total : usage.cost;
	const recorded = finite(rawCost) && rawCost > 0 ? rawCost : 0;
	const listUsd = recorded > 0 ? recorded : estimateGoogleAiUltraCost(model, { input, output, cacheRead, cacheWrite }, registry);
	return { ts, model, id, input, output, cacheRead, cacheWrite, reasoning, totalTokens, listUsd };
}

/** Parse one session JSONL line for `google-ai-ultra` token usage, or undefined for all other lines. */
export function parseGoogleAiUltraLine(line: string, registry?: ModelLookup): GoogleAiUltraRecord | undefined {
	if (!line.includes(MARKER_TEXT)) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
	if (!parsed || typeof parsed !== "object") return undefined;
	const entry = parsed as Record<string, unknown>;
	const message = entry.message && typeof entry.message === "object" ? (entry.message as Record<string, unknown>) : undefined;
	if (message && message.role === "assistant" && message.provider === GOOGLE_AI_ULTRA_PROVIDER) {
		const usage = message.usage && typeof message.usage === "object" ? (message.usage as Record<string, unknown>) : undefined;
		const ts = finite(message.timestamp) ? message.timestamp : Date.parse(String(entry.timestamp ?? ""));
		if (!usage || !finite(ts)) return undefined;
		const model = typeof message.model === "string" && message.model ? message.model : "unknown";
		const responseId = typeof message.responseId === "string" && message.responseId ? message.responseId : undefined;
		const id = responseId ? `${GOOGLE_AI_ULTRA_PROVIDER}:${responseId}` : `${ts}|${model}|${String(usage.totalTokens ?? "")}`;
		return extractUsageRecord(ts, model, id, usage, registry);
	}
	if (entry.type === "usage" && entry.provider === GOOGLE_AI_ULTRA_PROVIDER) {
		const usage = entry.usage && typeof entry.usage === "object" ? (entry.usage as Record<string, unknown>) : undefined;
		const ts = Date.parse(String(entry.timestamp ?? ""));
		if (!usage || !finite(ts)) return undefined;
		const model = typeof entry.model === "string" && entry.model ? entry.model : "unknown";
		const id = typeof entry.id === "string" && entry.id ? `usage:${entry.id}` : `${ts}|usage|${model}`;
		return extractUsageRecord(ts, model, id, usage, registry);
	}
	return undefined;
}

/** Deduplicated 30-day totals and per-model breakdown from parsed records. */
export function summarizeGoogleAiUltra(
	records: Iterable<GoogleAiUltraRecord>,
	sinceMs: number,
	untilMs: number,
	windowDays = GOOGLE_AI_ULTRA_WINDOW_DAYS,
): GoogleAiUltraUsageSummary {
	const seen = new Set<string>();
	let requests = 0;
	let input = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let output = 0;
	let reasoning = 0;
	let total = 0;
	let estimatedListUsd = 0;
	const byModel: Record<string, GoogleAiUltraModelUsage> = {};
	for (const rec of records) {
		if (rec.ts < sinceMs || rec.ts > untilMs) continue;
		if (seen.has(rec.id)) continue;
		seen.add(rec.id);
		requests++;
		input += rec.input;
		cacheRead += rec.cacheRead;
		cacheWrite += rec.cacheWrite;
		output += rec.output;
		reasoning += rec.reasoning;
		total += rec.totalTokens;
		estimatedListUsd += rec.listUsd;
		const bucket = byModel[rec.model] ?? {
			requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, totalTokens: 0, estimatedListUsd: 0,
		};
		bucket.requests++;
		bucket.input += rec.input;
		bucket.cacheRead += rec.cacheRead;
		bucket.cacheWrite += rec.cacheWrite;
		bucket.output += rec.output;
		bucket.reasoning += rec.reasoning;
		bucket.totalTokens += rec.totalTokens;
		bucket.estimatedListUsd += rec.listUsd;
		byModel[rec.model] = bucket;
	}
	const roundedByModel: Record<string, GoogleAiUltraModelUsage> = {};
	for (const [model, bucket] of Object.entries(byModel)) {
		roundedByModel[model] = { ...bucket, estimatedListUsd: money(bucket.estimatedListUsd) };
	}
	return {
		windowDays,
		since: new Date(sinceMs).toISOString(),
		requests,
		tokens: { input, cacheRead, cacheWrite, output, reasoning, total },
		estimatedListUsd: money(estimatedListUsd),
		byModel: roundedByModel,
	};
}

/** Compact footer limits text: tracked 30-day tokens and list-price estimate, or the no-meter note. */
export function formatGoogleAiUltraFooterNote(summary: GoogleAiUltraUsageSummary | undefined): string {
	if (!summary || summary.requests === 0) return GOOGLE_AI_ULTRA_NOTE;
	const tok = formatTokens(summary.tokens.total);
	if (summary.estimatedListUsd > 0) return `${summary.windowDays}d ${tok} tok (~$${formatMoney(summary.estimatedListUsd)}) · no meter`;
	return `${summary.windowDays}d ${tok} tok · no meter`;
}

interface FileInfo {
	size: number;
	ino: number;
}

interface IndexedFile {
	ino: number;
	offset: number;
	seen: number;
	records: GoogleAiUltraRecord[];
}

interface SavedIndex {
	v: number;
	files: Record<string, IndexedFile>;
}

export interface TrackerStats {
	filesOpened: number;
	bytesRead: number;
	linesParsed: number;
}

export interface GoogleAiUltraTrackerOptions {
	sessionsDir: string;
	indexFile?: string;
	windowDays?: number;
	minRefreshMs?: number;
}

export interface GoogleAiUltraTracker {
	summary(now?: number): Promise<GoogleAiUltraUsageSummary>;
	stats(): TrackerStats;
}

async function listJsonlFiles(dir: string, sinceMs: number): Promise<Map<string, FileInfo>> {
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch (error) {
		const code = error instanceof Error && "code" in error ? error.code : undefined;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return new Map();
		throw error;
	}
	const nested = await Promise.all(
		entries.filter((entry) => entry.isDirectory()).map((entry) => listJsonlFiles(join(dir, entry.name), sinceMs)),
	);
	const own = await Promise.all(
		entries.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl")).map(async (entry): Promise<[string, FileInfo] | undefined> => {
			const filePath = join(dir, entry.name);
			try {
				const info = await stat(filePath);
				return info.mtimeMs >= sinceMs ? [filePath, { size: info.size, ino: info.ino }] : undefined;
			} catch (error) {
				const code = error instanceof Error && "code" in error ? error.code : undefined;
				if (code === "ENOENT" || code === "EACCES") return undefined;
				throw error;
			}
		}),
	);
	const found = new Map<string, FileInfo>();
	for (const sub of nested) for (const [path, info] of sub) found.set(path, info);
	for (const pair of own) if (pair) found.set(pair[0], pair[1]);
	return found;
}

function validRecord(raw: unknown): raw is GoogleAiUltraRecord {
	if (!raw || typeof raw !== "object") return false;
	const rec = raw as Record<string, unknown>;
	return finite(rec.ts) && typeof rec.model === "string" && typeof rec.id === "string"
		&& finite(rec.input) && finite(rec.output) && finite(rec.cacheRead)
		&& finite(rec.cacheWrite) && finite(rec.reasoning) && finite(rec.totalTokens) && finite(rec.listUsd);
}

function readIndexFile(indexFile: string): Map<string, IndexedFile> {
	let text: string;
	try {
		text = readFileSync(indexFile, "utf8");
	} catch (error) {
		const code = error instanceof Error && "code" in error ? error.code : undefined;
		if (code === "ENOENT" || code === "EACCES") return new Map();
		throw error;
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		if (error instanceof SyntaxError) return new Map();
		throw error;
	}
	if (!raw || typeof raw !== "object") return new Map();
	const doc = raw as Partial<SavedIndex>;
	if (doc.v !== INDEX_VERSION || !doc.files || typeof doc.files !== "object") return new Map();
	const files = new Map<string, IndexedFile>();
	for (const [path, entry] of Object.entries(doc.files)) {
		if (!entry || typeof entry !== "object") continue;
		if (!finite(entry.ino) || !finite(entry.offset) || !finite(entry.seen) || entry.seen < entry.offset || !Array.isArray(entry.records)) continue;
		if (!entry.records.every(validRecord)) continue;
		files.set(path, { ino: entry.ino, offset: entry.offset, seen: entry.seen, records: entry.records });
	}
	return files;
}

function writeIndexFile(indexFile: string, files: ReadonlyMap<string, IndexedFile>): void {
	const dir = dirname(indexFile);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const temp = `${indexFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	const doc: SavedIndex = { v: INDEX_VERSION, files: Object.fromEntries(files) };
	try {
		writeFileSync(temp, `${JSON.stringify(doc)}\n`, { mode: 0o600 });
		renameSync(temp, indexFile);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}

async function scanAppended(filePath: string, offset: number, size: number, stats: TrackerStats): Promise<{ records: GoogleAiUltraRecord[]; offset: number }> {
	const handle = await open(filePath, "r");
	stats.filesOpened++;
	const records: GoogleAiUltraRecord[] = [];
	let position = offset;
	let pending: Buffer[] = [];
	let pendingBytes = 0;
	const take = (line: Buffer): void => {
		if (!line.includes(MARKER_BYTES)) return;
		stats.linesParsed++;
		const parsed = parseGoogleAiUltraLine(line.toString("utf8"));
		if (parsed) records.push(parsed);
	};
	try {
		while (position < size) {
			const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size - position));
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
			if (bytesRead === 0) break;
			position += bytesRead;
			stats.bytesRead += bytesRead;
			const data = chunk.subarray(0, bytesRead);
			let start = 0;
			let end = data.indexOf(NEWLINE);
			if (end >= 0 && pendingBytes > 0) {
				take(Buffer.concat([...pending, data.subarray(0, end)]));
				pending = [];
				pendingBytes = 0;
				start = end + 1;
				end = data.indexOf(NEWLINE, start);
			}
			// Fast path: skip line-by-line splitting when the entire remainder of the chunk lacks the marker.
			if (end >= 0 && !data.subarray(start).includes(MARKER_BYTES)) {
				const last = data.lastIndexOf(NEWLINE);
				start = last + 1;
				end = -1;
			}
			for (; end >= 0; start = end + 1, end = data.indexOf(NEWLINE, start)) take(data.subarray(start, end));
			if (start < data.length) {
				pending.push(Buffer.from(data.subarray(start)));
				pendingBytes += data.length - start;
			}
		}
	} finally {
		await handle.close();
	}
	return { records, offset: position - pendingBytes };
}

const describes = (state: IndexedFile | undefined, info: FileInfo): state is IndexedFile =>
	Boolean(state && state.ino === info.ino && state.offset <= info.size);

/** Incremental 30-day session scanner for `google-ai-ultra`, sharing offsets across Pi processes. */
export function createGoogleAiUltraTracker(options: GoogleAiUltraTrackerOptions): GoogleAiUltraTracker {
	const windowDays = options.windowDays ?? GOOGLE_AI_ULTRA_WINDOW_DAYS;
	const windowMs = windowDays * 86_400_000;
	const minRefreshMs = options.minRefreshMs ?? 30_000;
	let files = new Map<string, IndexedFile>();
	let lastRefresh = -Infinity;
	let lastSummary: GoogleAiUltraUsageSummary | undefined;
	let pending: Promise<GoogleAiUltraUsageSummary> | undefined;
	const counters: TrackerStats = { filesOpened: 0, bytesRead: 0, linesParsed: 0 };

	function adopt(found: ReadonlyMap<string, FileInfo>): void {
		if (!options.indexFile) return;
		const loaded = readIndexFile(options.indexFile);
		for (const [path, theirs] of loaded) {
			const info = found.get(path);
			if (!info || !describes(theirs, info)) continue;
			const ours = files.get(path);
			if (!describes(ours, info) || theirs.seen > ours.seen) files.set(path, theirs);
		}
	}

	async function scan(now: number): Promise<GoogleAiUltraUsageSummary> {
		const cutoff = now - windowMs;
		const found = await listJsonlFiles(options.sessionsDir, cutoff);
		adopt(found);
		const todo = [...found].filter(([path, info]) => {
			const state = files.get(path);
			return !describes(state, info) || state.seen !== info.size;
		});
		let lock: FileLock | undefined;
		if (options.indexFile && todo.length > 0) {
			try {
				mkdirSync(dirname(options.indexFile), { recursive: true, mode: 0o700 });
				lock = await acquireLock(`${options.indexFile}.lock`, LOCK_WAIT_MS, TRACKER_LOCK);
				if (lock) adopt(found);
			} catch (error) {
				const code = error instanceof Error && "code" in error ? error.code : undefined;
				if (code !== "EACCES" && code !== "EROFS" && code !== "ENOSPC") throw error;
			}
		}
		let changed = false;
		let touchedAt = Date.now();
		try {
			for (const [path, info] of found) {
				if (lock && Date.now() - touchedAt >= 2_000) {
					touchedAt = Date.now();
					if (!lock.touch()) lock = undefined;
				}
				const existing = files.get(path);
				if (describes(existing, info) && existing.seen === info.size) continue;
				const base: IndexedFile = describes(existing, info) ? existing : { ino: info.ino, offset: 0, seen: 0, records: [] };
				try {
					const read = info.size > base.offset
						? await scanAppended(path, base.offset, info.size, counters)
						: { records: [], offset: base.offset };
					files.set(path, {
						ino: info.ino,
						offset: read.offset,
						seen: info.size,
						records: [...base.records, ...read.records].filter((rec) => rec.ts >= cutoff),
					});
					changed = true;
				} catch (error) {
					const code = error instanceof Error && "code" in error ? error.code : undefined;
					if (code === "ENOENT" || code === "EACCES") files.delete(path);
					else throw error;
				}
			}
			for (const [path, state] of files) {
				if (!found.has(path)) {
					files.delete(path);
					changed = true;
					continue;
				}
				const kept = state.records.filter((rec) => rec.ts >= cutoff);
				if (kept.length !== state.records.length) {
					files.set(path, { ...state, records: kept });
					changed = true;
				}
			}
			if (lock && options.indexFile && changed) {
				try {
					writeIndexFile(options.indexFile, files);
				} catch (error) {
					const code = error instanceof Error && "code" in error ? error.code : undefined;
					if (code !== "EACCES" && code !== "EROFS" && code !== "ENOSPC") throw error;
				}
			}
		} finally {
			if (lock) lock.release();
		}
		const allRecords: GoogleAiUltraRecord[] = [];
		for (const state of files.values()) for (const rec of state.records) allRecords.push(rec);
		lastRefresh = now;
		lastSummary = summarizeGoogleAiUltra(allRecords, cutoff, now, windowDays);
		return lastSummary;
	}

	return {
		async summary(now = Date.now()) {
			if (lastSummary && now - lastRefresh < minRefreshMs) return lastSummary;
			pending ??= scan(now).finally(() => { pending = undefined; });
			return pending;
		},
		stats: () => ({ ...counters }),
	};
}
