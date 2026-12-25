/**
 * Session statistics recovered from the transcript branch.
 *
 * Everything durable (counts, spend, airtime, last API end) is recomputed
 * from the branch on every update, so /undo, branch switches, resume, and
 * /reload stay consistent. Subagent children run in their own sessions, so
 * their usage is recovered from linked native sessions, artifact transcripts,
 * and inline/metadata totals; a swarm's workers, from their run. Parent
 * context/cache state stays parent-only.
 */
import { ChildEvidenceCollector } from "./status-plus-children.ts";
import { withPinnedEvidence } from "./status-plus-evidence.ts";
import { ChildMerge } from "./status-plus-merge.ts";
import type { ProviderStats } from "./status-plus-render.ts";
import { ScanMemory } from "./status-plus-scan.ts";
import { addSwarms, type SwarmRunSpend } from "./status-plus-swarm.ts";
import { EntryTotals } from "./status-plus-totals.ts";
import type { StepUnit } from "./tool-count.ts";

export const BILLING_SOURCE_ENTRY = "status-plus-billing-source";

export interface BillingSourceEntry {
	messageTimestampMs: number;
	provider: "opencode";
}

export interface AssistantLike {
	role: "assistant";
	provider: string;
	model: string;
	timestamp: number;
	usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number; cost: { total: number } };
	content: Array<{ type: string }>;
	stopReason?: string;
}

/** The subset of a Pi session entry this module reads. */
export interface BranchEntry {
	id?: string;
	details?: unknown;
	type: string;
	timestamp: string;
	customType?: string;
	content?: unknown;
	data?: unknown;
	message?: { role: string; toolName?: unknown; details?: unknown } | AssistantLike;
	/** model_change and usage entries name the model; summaries only carry usage. */
	provider?: unknown;
	modelId?: unknown;
	model?: unknown;
	kind?: unknown;
	usage?: unknown;
}

export interface TranscriptSource {
	getBranch(): BranchEntry[];
	getSessionDir(): string;
	getSessionFile?(): string | undefined;
	/** The subagents team index (`index.json`), which links the children a codemode script started. */
	getChildIndex?(): string | undefined;
	/** Every session entry in append order, on all branches; bounds a script call whose result is off the branch. */
	getEntries?(): BranchEntry[];
	/** The swarm runs in this process (tool-row.ts swarmSource). */
	getSwarmRuns?(): readonly SwarmRunSpend[];
	/** The session this one was forked from. */
	getParentSession?(): string | undefined;
	/** Cost of an assistant message, recovering catalog pricing when zero was persisted. */
	costOf(message: AssistantLike): number;
	/** The rates `costOf` prices a model's zero-cost messages with, as text; a later walk counts again when they changed. */
	rateOf?(provider: string, model: string): string;
}

export interface TokenTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface SessionStats {
	prompts: number;
	toolCalls: number;
	/** Compactions on this branch; a branch summary is not one. Children's are not added (addChild): this is main's context. */
	compactions: number;
	/** Steps each chained bash call ran, by tool call id, from Tool Display's saved chains. */
	chains: Map<string, number>;
	/**
	 * The parts of each counted call that is more than one step, by tool call id:
	 * a chained shell call, or a script with the calls it made. Subagents and
	 * scripts save no chains, so this is what their steps are counted from.
	 */
	plans: Map<string, readonly StepUnit[]>;
	turns: number;
	providers: Map<string, ProviderStats>;
	tokens: TokenTotals;
	/** Cache read share of the newest prompt a provider reported reading, in percent. */
	cacheHitPct?: number;
	lastApiEndMs?: number;
	/** End of the newest request that reported reading its prompt, which is what keeps the cache warm. */
	lastCacheMs?: number;
	/** Whether the newest cache write used one-hour retention; undefined when no write reported it either way. */
	cacheLongRetention?: boolean;
	/** Newest compaction/branch summary; the old prompt-prefix cache is unreachable after it. */
	lastContextResetMs?: number;
	/** Some child evidence waited for a later walk's reads, so the totals are still catching up. */
	partial?: boolean;
}

/**
 * Walks the transcript, and keeps what it learned for the next walk of the same
 * session. The totals are those of `collect`, which starts from nothing; the
 * work follows what is new since the last walk.
 */
export class TranscriptCollector {
	private readonly totals = new EntryTotals();
	private readonly scans = new ScanMemory();
	private readonly merge = new ChildMerge();
	private activeChildren = false;

	hasActiveChildren(): boolean {
		return this.activeChildren;
	}

	collect(source: TranscriptSource): SessionStats {
		return withPinnedEvidence(() => {
			const branch = source.getBranch();
			const stats = this.totals.of(branch, source);
			const children = new ChildEvidenceCollector(source.getSessionDir(), source.getSessionFile?.(), () => source.getChildIndex?.(), () => source.getEntries?.(), this.scans);
			children.scanBranch(branch, source.getSessionFile?.() ?? "parent");
			const resolved = children.resolve();
			this.scans.sweep();
			this.activeChildren = children.hasActiveChildren;
			if (children.partial) stats.partial = true;
			if (resolved.length > 0) this.merge.add(stats, branch, resolved, source);
			addSwarms(stats, branch, source);
			return stats;
		});
	}
}

export function collect(source: TranscriptSource): SessionStats {
	return new TranscriptCollector().collect(source);
}
