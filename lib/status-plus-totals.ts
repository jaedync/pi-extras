/**
 * Session totals over a list of entries that mostly grows at its end.
 *
 * A walk's state is kept with the entries it covers, and the next walk goes on
 * from there when the list still starts with those same objects; saved entries
 * never change. Any other list, a new price, or a Zen marker for a reply that is
 * already in the state starts from the first entry again.
 */
import { CHAIN_ENTRY, savedRan } from "./chain/run.ts";
import { cacheWarmUsage } from "./cache-warm-entry.ts";
import { toEpochMs } from "./status-plus-logic.ts";
import { EMPTY_PROVIDER, type ProviderStats } from "./status-plus-render.ts";
import { BILLING_SOURCE_ENTRY, type AssistantLike, type BillingSourceEntry, type BranchEntry, type SessionStats, type TokenTotals, type TranscriptSource } from "./status-plus-transcript.ts";
import { commandsIn, isShell, type StepUnit } from "./tool-count.ts";

/** Whether `entries` starts with everything in `seen`: the same objects in the same order. */
export function continues(seen: readonly unknown[], entries: readonly unknown[]): boolean {
	if (seen.length > entries.length) return false;
	for (let i = 0; i < seen.length; i++) if (seen[i] !== entries[i]) return false;
	return true;
}

type Prices = Pick<TranscriptSource, "costOf" | "rateOf">;
interface Unpriced { readonly provider: string; readonly model: string; readonly rate: string | undefined }
/** What a walk needs to go on from where it is. */
interface Walk {
	readonly stats: SessionStats;
	/** Pi summarizes with the session's current model, which this tracks. */
	active: { provider: string; id: string };
	/** Cache lifetime evidence only describes the provider that wrote it. */
	retentionProvider: string | undefined;
	/** Tool calls this walk counted, so a script's result can add the calls it made. */
	readonly counted: Set<string>;
	/** The ones counted by the walk this one goes on from. */
	readonly before?: ReadonlySet<string>;
	/** Starts of the replies billed to Go, which a later marker can move to Zen. */
	readonly go: Set<number>;
	/** Models whose cost was estimated, with the rates of that time: a catalog can load late. */
	readonly unpriced: Map<string, Unpriced>;
}

const emptyWalk = (): Walk => ({
	stats: {
		prompts: 0, toolCalls: 0, compactions: 0, chains: new Map(), plans: new Map(), turns: 0, providers: new Map(),
		tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	},
	active: { provider: "unknown", id: "" }, retentionProvider: undefined, counted: new Set(), go: new Set(), unpriced: new Map(),
});
const copyStats = (stats: SessionStats): SessionStats => ({
	...stats, chains: new Map(stats.chains), plans: new Map(stats.plans), tokens: { ...stats.tokens },
	providers: new Map([...stats.providers].map(([id, provider]) => [id, { ...provider }])),
});

/** A reply's cost. A recorded one never changes; an estimate holds as long as its model's rates do. */
function priced(walk: Walk, source: Prices, message: AssistantLike): number {
	if (!(message.usage.cost.total > 0)) {
		const key = JSON.stringify([message.provider, message.model]);
		if (!walk.unpriced.has(key)) walk.unpriced.set(key, { provider: message.provider, model: message.model, rate: source.rateOf?.(message.provider, message.model) });
	}
	return source.costOf(message);
}

interface ToolCallBlock {
	type: string;
	id?: unknown;
	name?: unknown;
	arguments?: unknown;
}

// Saved entries never change and Pi hands back the same objects on each walk;
// splitting every command again was most of a walk's cost after hashing.
const shellPlans = new WeakMap<object, number>();
const scriptPlans = new WeakMap<object, StepUnit[] | undefined>();

function shellPlan(block: ToolCallBlock): number {
	let planned = shellPlans.get(block);
	if (planned === undefined) shellPlans.set(block, planned = commandsIn(block.arguments));
	return planned;
}

/** The calls a script made, from the nestedCalls Pi saves on its result. */
function scriptPlan(result: { toolCallId?: unknown; nestedCalls?: unknown }): StepUnit[] | undefined {
	if (scriptPlans.has(result)) return scriptPlans.get(result);
	const calls = (result.nestedCalls as { calls?: unknown } | undefined)?.calls;
	const units = Array.isArray(calls) && calls.length > 0
		? calls.map((raw, index): StepUnit => {
			const call = (raw ?? {}) as { id?: unknown; name?: unknown; arguments?: unknown; args?: unknown };
			const id = typeof call.id === "string" ? call.id : `${String(result.toolCallId)}/${index}`;
			return { id, planned: typeof call.name === "string" && isShell(call.name) ? commandsIn(call.arguments ?? call.args) : 1 };
		})
		: undefined;
	scriptPlans.set(result, units);
	return units;
}

function providerStats(stats: SessionStats, id: string): ProviderStats {
	let provider = stats.providers.get(id);
	if (!provider) {
		provider = { ...EMPTY_PROVIDER };
		stats.providers.set(id, provider);
	}
	return provider;
}

function newest(current: number | undefined, candidate: number): number | undefined {
	if (!Number.isFinite(candidate)) return current;
	return !current || candidate > current ? candidate : current;
}

type UsageLike = AssistantLike["usage"];

function usageOf(value: unknown): UsageLike | undefined {
	if (!value || typeof value !== "object") return undefined;
	const usage = value as Partial<UsageLike>;
	return { ...usage, cost: { total: Number(usage.cost?.total) || 0 } };
}

const promptTokensOf = (usage: UsageLike): number => (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);

function addTokens(tokens: TokenTotals, usage: UsageLike): TokenTotals {
	return {
		input: tokens.input + (usage.input ?? 0),
		output: tokens.output + (usage.output ?? 0),
		cacheRead: tokens.cacheRead + (usage.cacheRead ?? 0),
		cacheWrite: tokens.cacheWrite + (usage.cacheWrite ?? 0),
	};
}

/**
 * Spend Pi records outside replies: compaction and branch summaries, and cache
 * refreshes. It is billed like any request but is neither a turn nor a sign of
 * how warm the conversation's cache is.
 */
function chargeOffTurn(walk: Walk, source: Prices, model: { provider: string; id: string }, usage: UsageLike): void {
	const { stats } = walk;
	stats.tokens = addTokens(stats.tokens, usage);
	const provider = providerStats(stats, model.provider);
	provider.cost += priced(walk, source, { role: "assistant", provider: model.provider, model: model.id, timestamp: 0, usage, content: [] });
	provider.inputTokens += promptTokensOf(usage);
	provider.outputTokens += usage.output ?? 0;
}

/** Starts of the Go replies that a marker among these entries bills to Zen. */
function zenMarks(entries: readonly BranchEntry[]): Set<number> {
	const marked = new Set<number>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== BILLING_SOURCE_ENTRY) continue;
		const data = entry.data as Partial<BillingSourceEntry> | undefined;
		if (data?.provider === "opencode" && typeof data.messageTimestampMs === "number") {
			marked.add(data.messageTimestampMs);
		}
	}
	return marked;
}

function addEntry(walk: Walk, raw: BranchEntry, zen: ReadonlySet<number>, source: Prices): void {
	const { stats } = walk;
	// A pi-extras warm counts exactly like the usage entry Pi writes for its own refreshes.
	const entry = (cacheWarmUsage(raw) ?? raw) as BranchEntry;
	if (entry.type === "model_change" && typeof entry.provider === "string") {
		walk.active = { provider: entry.provider, id: String(entry.modelId ?? "") };
		return;
	}
	if (entry.type === "compaction" || entry.type === "branch_summary") {
		if (entry.type === "compaction") stats.compactions++;
		stats.lastContextResetMs = newest(stats.lastContextResetMs, Date.parse(entry.timestamp));
		const usage = usageOf(entry.usage);
		if (usage) chargeOffTurn(walk, source, walk.active, usage);
		return;
	}
	if (entry.type === "usage") {
		const usage = usageOf(entry.usage);
		const model = typeof entry.provider === "string" ? { provider: entry.provider, id: String(entry.model ?? "") } : walk.active;
		if (usage) chargeOffTurn(walk, source, model, usage);
		// A refresh keeps the cache warm exactly as a reply would.
		if (entry.kind === "cache_warm") {
			stats.lastApiEndMs = newest(stats.lastApiEndMs, Date.parse(entry.timestamp));
			stats.lastCacheMs = newest(stats.lastCacheMs, Date.parse(entry.timestamp));
		}
		return;
	}
	if (entry.type === "custom" && entry.customType === CHAIN_ENTRY) {
		const ran = savedRan(entry.data);
		const id = (entry.data as { toolCallId?: unknown }).toolCallId;
		if (ran !== undefined && typeof id === "string") stats.chains.set(id, ran);
		return;
	}
	if (entry.type !== "message" || !entry.message) return;
	if (entry.message.role === "user") {
		stats.prompts++;
		return;
	}
	if (entry.message.role === "toolResult") {
		const result = entry.message as { toolCallId?: unknown; nestedCalls?: unknown };
		// Only for a call this walk counted: a copied or failed reply's results add nothing.
		const units = typeof result.toolCallId === "string" && (walk.counted.has(result.toolCallId) || walk.before?.has(result.toolCallId)) ? scriptPlan(result) : undefined;
		if (units) stats.plans.set(result.toolCallId as string, units);
		return;
	}
	if (entry.message.role !== "assistant") return;

	const message = entry.message as AssistantLike;
	if (typeof message.provider === "string") walk.active = { provider: message.provider, id: String(message.model ?? "") };
	stats.turns++;
	// A failed or aborted reply's tool calls are never run.
	const ran = message.stopReason !== "error" && message.stopReason !== "aborted";
	for (const block of ran && Array.isArray(message.content) ? message.content as ToolCallBlock[] : []) {
		if (block.type !== "toolCall") continue;
		stats.toolCalls++;
		if (typeof block.id !== "string") continue;
		walk.counted.add(block.id);
		const planned = typeof block.name === "string" && isShell(block.name) ? shellPlan(block) : 1;
		if (planned > 1) stats.plans.set(block.id, [{ id: block.id, planned }]);
	}
	const usage = message.usage ?? { cost: { total: 0 } };
	stats.tokens = addTokens(stats.tokens, usage);
	const promptTokens = promptTokensOf(usage);
	// A request refused before its prompt was read says nothing about the cache.
	if (promptTokens > 0) stats.cacheHitPct = ((usage.cacheRead ?? 0) / promptTokens) * 100;
	// Only Anthropic reports the one-hour split; other APIs leave it undefined, which is no evidence.
	if ((usage.cacheWrite ?? 0) > 0 && typeof usage.cacheWrite1h === "number") {
		stats.cacheLongRetention = usage.cacheWrite1h > 0;
		walk.retentionProvider = message.provider;
	} else if (promptTokens > 0 && message.provider !== walk.retentionProvider) {
		stats.cacheLongRetention = undefined;
		walk.retentionProvider = undefined;
	}

	const startedMs = toEpochMs(message.timestamp);
	// OpenCode keeps the wire provider as opencode-go when an exhausted Go
	// allowance falls through to Zen; the durable marker keeps the billing
	// category right across reloads and branch changes.
	const billingProvider = message.provider === "opencode-go" && zen.has(startedMs)
		? "opencode" : message.provider;
	if (billingProvider === "opencode-go") walk.go.add(startedMs);
	const provider = providerStats(stats, billingProvider);
	if (message.usage?.cost) provider.cost += priced(walk, source, message);
	// A provider's "in" is everything sent to it: fresh input plus both cache classes.
	provider.inputTokens += promptTokens;
	provider.outputTokens += usage.output ?? 0;

	const finishedMs = Date.parse(entry.timestamp);
	if (!Number.isFinite(startedMs) || !Number.isFinite(finishedMs)) return;
	if (finishedMs > startedMs) provider.airtimeMs += finishedMs - startedMs;
	stats.lastApiEndMs = newest(stats.lastApiEndMs, finishedMs);
	if (promptTokens > 0) stats.lastCacheMs = newest(stats.lastCacheMs, finishedMs);
}

/** Entries at the end that each walk counts again, so that a marker just after its reply does not start all over. */
const TAIL = 32;

interface Known { readonly seen: readonly BranchEntry[]; readonly zen: ReadonlySet<number>; readonly base: Walk; readonly covered: number; readonly stats: SessionStats; readonly unpriced: readonly Unpriced[] }
const nothing = (): Known => { const base = emptyWalk(); return { seen: [], zen: new Set(), base, covered: 0, stats: base.stats, unpriced: [] }; };

export class EntryTotals {
	private known: Known | undefined;

	/** The totals of all entries, in new objects that the caller may change. */
	of(entries: readonly BranchEntry[], source: Prices): SessionStats {
		const last = this.known;
		// A walk that throws leaves a half-counted state: the next one starts again.
		this.known = undefined;
		const holds = last && continues(last.seen, entries) && last.unpriced.every(({ provider, model, rate }) => rate !== undefined && source.rateOf?.(provider, model) === rate);
		const known = holds ? this.grow(last, entries, source) : this.grow(nothing(), entries, source);
		this.known = known;
		return copyStats(known.stats);
	}

	private grow(from: Known, entries: readonly BranchEntry[], source: Prices): Known {
		if (from.seen.length === entries.length) return from;
		const marks = zenMarks(entries.slice(from.seen.length));
		for (const mark of marks) if (from.base.go.has(mark)) return this.grow(nothing(), entries, source);
		const zen = marks.size > 0 ? new Set([...from.zen, ...marks]) : from.zen;
		const { base } = from;
		const covered = entries.length - from.covered > 2 * TAIL ? entries.length - TAIL : from.covered;
		for (const entry of entries.slice(from.covered, covered)) addEntry(base, entry, zen, source);
		const tail: Walk = { ...base, stats: copyStats(base.stats), counted: new Set(), before: base.counted, go: new Set(), unpriced: new Map() };
		for (const entry of entries.slice(covered)) addEntry(tail, entry, zen, source);
		return { seen: entries.slice(), zen, base, covered, stats: tail.stats, unpriced: [...base.unpriced.values(), ...tail.unpriced.values()] };
	}
}
