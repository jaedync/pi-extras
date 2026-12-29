/**
 * OpenCode Go allowances from the public model list (no credentials). Each
 * paid model has `go.monthly_usage.<plan>`: the list-price dollars the plan
 * covers in a month if only that model is used. The plan has one shared
 * allowance, so one usage percent applies to every model, each with its own
 * dollar size (docs: https://opencode.ai/docs/console/go/).
 *
 * The list is read at most once a day and kept in a file that the Pi
 * processes of this agent directory share. A failed or empty fetch keeps the
 * last good list, marked stale; with no good list the caller uses the built-in
 * table. Nothing here invents a limit.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { readJson, ResponseTooLarge } from "../bounded-response.ts";
import type { FetchLike } from "./sources.ts";

export const OPENCODE_GO_MODELS_URL = "https://opencode.ai/inference/go/v1/models";
export const CATALOG_TTL_MS = 24 * 3_600_000;
const FETCH_TIMEOUT_MS = 3_000;
/** After a failed fetch, this process waits this long before it asks again, so a list outage does not slow every report. */
export const FAILED_FETCH_BACKOFF_MS = 15 * 60_000;
const FUTURE_SLACK_MS = 5 * 60_000;
const MODEL_ID = /^[A-Za-z0-9._:-]{1,96}$/;
const PLAN_KEY = /^[a-z0-9-]{1,32}$/;

export interface GoCatalogModel {
	/** USD per month by plan key ("go", "go-plus", "go-teams"). */
	monthly: Record<string, number>;
	/** The list's `cost.multipliers`, kept raw; activeMultiplier() reads them. */
	multipliers?: unknown[];
}

export interface GoCatalog {
	readAtMs: number;
	models: Record<string, GoCatalogModel>;
}

export interface GoCatalogResult {
	catalog?: GoCatalog;
	/** True when the list is older than a day because the last fetch failed. */
	stale: boolean;
	/** Why the last fetch failed, when it did. */
	error?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

function parseModel(row: unknown): [string, GoCatalogModel] | undefined {
	if (!isRecord(row) || typeof row.id !== "string" || !MODEL_ID.test(row.id)) return undefined;
	const usage = isRecord(row.go) && isRecord(row.go.monthly_usage) ? row.go.monthly_usage : undefined;
	if (!usage) return undefined;
	const monthly = Object.fromEntries(Object.entries(usage).filter(([plan, usd]) => PLAN_KEY.test(plan) && positive(usd))) as Record<string, number>;
	if (Object.keys(monthly).length === 0) return undefined;
	const multipliers = isRecord(row.cost) && Array.isArray(row.cost.multipliers) ? row.cost.multipliers : undefined;
	return [row.id, { monthly, ...(multipliers ? { multipliers } : {}) }];
}

/** The paid models of one list response, or undefined when it has none. */
export function parseGoCatalog(body: unknown, readAtMs: number): GoCatalog | undefined {
	if (!isRecord(body) || !Array.isArray(body.data)) return undefined;
	const models = Object.fromEntries(body.data.map(parseModel).filter((pair) => pair !== undefined));
	return Object.keys(models).length ? { readAtMs, models } : undefined;
}

function isCatalog(value: unknown): value is GoCatalog {
	if (!isRecord(value) || !positive(value.readAtMs) || !isRecord(value.models)) return false;
	return Object.values(value.models).every((model) => isRecord(model) && isRecord(model.monthly)
		&& Object.values(model.monthly).every(positive) && (model.multipliers === undefined || Array.isArray(model.multipliers)));
}

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function minutesOf(text: unknown): number | undefined {
	if (typeof text !== "string") return undefined;
	const match = /^(\d{2}):(\d{2})$/.exec(text);
	if (!match || Number(match[1]) > 24 || Number(match[2]) > 59) return undefined;
	const minutes = Number(match[1]) * 60 + Number(match[2]);
	return minutes <= 24 * 60 ? minutes : undefined;
}

function dayIn(value: unknown, day: string): boolean | undefined {
	// Only `in` with lowercase day names is known; another key or form could invert the meaning.
	if (!isRecord(value) || Object.keys(value).length !== 1 || !Array.isArray(value.in)) return undefined;
	if (!value.in.every((name) => typeof name === "string" && DAYS.includes(name))) return undefined;
	return value.in.includes(day);
}

/** Compare against `gte` and `lt`; undefined when a bound is unreadable. */
function inRange(value: number | string, range: unknown, parse: (text: unknown) => number | string | undefined): boolean | undefined {
	if (!isRecord(range) || Object.keys(range).length === 0) return undefined;
	const low = range.gte === undefined ? undefined : parse(range.gte);
	const high = range.lt === undefined ? undefined : parse(range.lt);
	// A range that wraps past midnight (gte 22:00, lt 02:00) is a form we do not read.
	if (low !== undefined && high !== undefined && low >= high) return undefined;
	for (const [op, bound] of Object.entries(range)) {
		const limit = parse(bound);
		if (limit === undefined || (op !== "gte" && op !== "lt")) return undefined;
		if (op === "gte" ? value < limit : value >= limit) return false;
	}
	return true;
}

/** One condition of the list's grammar; undefined for a key we do not know. */
function holds(condition: unknown, at: Date): boolean | undefined {
	if (!isRecord(condition)) return undefined;
	let result = true;
	for (const [key, value] of Object.entries(condition)) {
		let part: boolean | undefined;
		if (key === "utc_days") part = dayIn(value, DAYS[at.getUTCDay()] ?? "");
		else if (key === "utc_hours") part = inRange(at.getUTCHours() * 60 + at.getUTCMinutes(), value, minutesOf);
		else if (key === "date") part = inRange(at.toISOString().slice(0, 10), value, (text) => typeof text === "string" && /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : undefined);
		else if (key === "all" || key === "any") part = combine(key, value, at);
		if (part === undefined) return undefined;
		result &&= part;
	}
	return result;
}

function combine(kind: "all" | "any", list: unknown, at: Date): boolean | undefined {
	if (!Array.isArray(list)) return undefined;
	const parts = list.map((item) => holds(item, at));
	if (parts.includes(undefined)) return undefined;
	return kind === "all" ? parts.every(Boolean) : parts.some(Boolean);
}

/** The price factor at `nowMs` (1 when none applies), or undefined when a rule cannot be read. */
export function activeMultiplier(multipliers: unknown[] | undefined, nowMs: number): number | undefined {
	let factor = 1;
	for (const rule of multipliers ?? []) {
		if (!isRecord(rule) || !positive(rule.factor)) return undefined;
		const applies = holds(rule.when, new Date(nowMs));
		if (applies === undefined) return undefined;
		if (applies) factor *= rule.factor;
	}
	return factor;
}

function readFile(file: string): GoCatalog | undefined {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
	let stored: unknown;
	try {
		stored = JSON.parse(text);
	} catch (error) {
		// Another process's write is atomic, so a bad file was cut by a crash; the next good fetch replaces it.
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
	const catalog = isRecord(stored) ? stored.catalog : undefined;
	return isCatalog(catalog) ? catalog : undefined;
}

/** False when the file could not be saved; the list still serves this call. */
function writeFile(file: string, catalog: GoCatalog): boolean {
	const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		writeFileSync(temp, JSON.stringify({ catalog }), { mode: 0o600 });
		renameSync(temp, file);
		return true;
	} catch (error) {
		rmSync(temp, { force: true });
		if (error instanceof Error) return false;
		throw error;
	}
}

type Fetched = { catalog: GoCatalog } | { error: string };

async function fetchCatalog(fetchImpl: FetchLike, nowMs: number): Promise<Fetched> {
	let response: Response;
	try {
		response = await fetchImpl(OPENCODE_GO_MODELS_URL, { redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
	} catch (error) {
		return { error: `request failed (${error instanceof Error ? error.name : "error"})` };
	}
	if (!response.ok) return { error: `HTTP ${response.status}` };
	const body = await readJson(response).catch((error: unknown) => ({ unreadable: error }));
	if (isRecord(body) && body.unreadable instanceof ResponseTooLarge) return { error: body.unreadable.message };
	const catalog = parseGoCatalog(body, nowMs);
	return catalog ? { catalog } : { error: "no paid models in the answer" };
}

export function createGoCatalogSource(options: { file: string; fetch: FetchLike }) {
	let inflight: Promise<GoCatalogResult> | undefined;
	let failed: { atMs: number; error: string } | undefined;
	/** `refresh: true` does not skip the day: the list changes rarely and the docs ask for few reads. */
	async function load(nowMs: number): Promise<GoCatalogResult> {
		const stored = readFile(options.file);
		const age = stored ? nowMs - stored.readAtMs : Infinity;
		// A stamp from the future (a wrong clock) counts as old, so the list is read again.
		if (stored && age >= -FUTURE_SLACK_MS && age < CATALOG_TTL_MS) return { catalog: stored, stale: false };
		if (failed && nowMs - failed.atMs >= 0 && nowMs - failed.atMs < FAILED_FETCH_BACKOFF_MS) {
			return { ...(stored ? { catalog: stored } : {}), stale: !!stored, error: failed.error };
		}
		const fetched = await fetchCatalog(options.fetch, nowMs);
		failed = "catalog" in fetched ? undefined : { atMs: nowMs, error: fetched.error };
		if ("catalog" in fetched) {
			// An unsaved file only costs the next process a fetch.
			writeFile(options.file, fetched.catalog);
			return { catalog: fetched.catalog, stale: false };
		}
		const stale = !!stored && !(age >= -FUTURE_SLACK_MS && age < CATALOG_TTL_MS);
		return { ...(stored ? { catalog: stored } : {}), stale, error: fetched.error };
	}
	return {
		/** Calls that overlap share one fetch. */
		load(nowMs: number): Promise<GoCatalogResult> {
			inflight ??= load(nowMs).finally(() => { inflight = undefined; });
			return inflight;
		},
	};
}
