/**
 * Which entries of a transcript say something about subagents, and when main's
 * scripts ran. Few entries do, so a walk replays those few, and reads only the
 * entries that came after the last walk to find them.
 */
import { continues } from "./status-plus-totals.ts";
import type { BranchEntry } from "./status-plus-transcript.ts";

type RecordValue = Readonly<Record<string, unknown>>;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const UUID_ANYWHERE = new RegExp(UUID, "gi");
const object = (value: unknown): RecordValue | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
/** The objects of a list; anything else in it, or no list, gives none. */
const objects = (value: unknown): RecordValue[] => Array.isArray(value) ? value.map(object).filter((item) => item !== undefined) : [];

/** Tool results and notices the subagent extension writes; other tools' text may name runs this branch never started. */
export function subagentProtocol(entry: BranchEntry): unknown[] | undefined {
	const message = object(entry.message);
	if (entry.type === "message" && message?.role === "toolResult" && String(message.toolName ?? "").startsWith("subagent")) {
		return [message.content, message.details];
	}
	if ((entry.type === "custom_message" || entry.type === "custom") && String(entry.customType ?? "").startsWith("subagent")) {
		return [entry.content, entry.details, entry.data];
	}
	return undefined;
}

/**
 * Children a main `message` result resumed: a direct call that says so, or a script's call, whose
 * result is not kept. Undefined for a script's call whose arguments Pi left out as too long.
 */
export function resumedBy(value: unknown): Array<string | undefined> {
	const message = object(value);
	if (message?.role !== "toolResult") return [];
	const details = object(message.details);
	if (message.toolName === "message") return details?.delivered === "resumed" && typeof details.to === "string" ? [details.to] : [];
	return objects(object(message.nestedCalls)?.calls).flatMap((call) => {
		if (call.name !== "message" || call.status !== "ok") return [];
		if (call.arguments === undefined) return [undefined];
		const to = object(call.arguments)?.to;
		return typeof to === "string" ? [to] : [];
	});
}

/** An entry the subagent evidence is read from, and the run ids its text names. */
export interface Notice { readonly entry: BranchEntry; readonly index: number; readonly mentions: readonly string[] }
export interface Span { readonly from: number; readonly to: number }
/** When a script call's batch ended, by the session file (`ChildEvidenceCollector.batchEnd`). */
export type BatchEnd = (call: BranchEntry, ids: ReadonlySet<unknown>) => number | undefined;

export class EntryScan {
	readonly notices: Notice[] = [];
	/** The ids of all entries, to tell whether one is on this branch. */
	readonly ids = new Set<unknown>();
	seen: readonly BranchEntry[] = [];
	/**
	 * Main's tool batches whose scripts called or may call `subagent`. A script's result keeps
	 * no child session file, so the team index links the children main started between the
	 * batch's reply and its results: a batch that `/undo` removed links nothing.
	 */
	private readonly scripts: Span[] = [];
	private replied: BranchEntry | undefined;
	/** Codemode calls without a result: a script still running, or one a crash cut off. */
	private pending: Set<unknown> = new Set();
	/** Scripts are tracked on main's branch only. A child's scripts (`subagents.codemode`) can start children only with `maxDepth` above 1, and those are not tracked here. */
	readonly main: boolean;

	constructor(main: boolean) {
		this.main = main;
	}

	/** The script batches so far. At the branch tip a script still runs: its children so far count. */
	batches(batchEnd: BatchEnd): Span[] {
		const open = this.open(Date.now(), batchEnd);
		return open ? [...this.scripts, open] : [...this.scripts];
	}

	/** Whether a codemode tool call at the branch tip has no toolResult yet. */
	hasOpenScript(): boolean {
		return this.replied !== undefined && this.pending.size > 0;
	}

	read(entries: readonly BranchEntry[], batchEnd: BatchEnd): void {
		const from = this.seen.length;
		if (entries.length === from) return;
		for (let index = from; index < entries.length; index++) {
			const entry = entries[index];
			const protocol = subagentProtocol(entry);
			const mentions = protocol ? [...JSON.stringify(protocol).matchAll(UUID_ANYWHERE)].map((match) => match[0].toLowerCase()) : [];
			if (protocol || this.main && entry.type === "message" && resumedBy(entry.message).length > 0) this.notices.push({ entry, index, mentions });
			if (this.main) this.track(entry, batchEnd);
		}
		this.seen = entries.slice();
	}

	private open(to: number, batchEnd: BatchEnd): Span | undefined {
		return this.replied && this.pending.size > 0 ? { from: Date.parse(this.replied.timestamp), to: batchEnd(this.replied, this.pending) ?? to } : undefined;
	}

	private track(entry: BranchEntry, batchEnd: BatchEnd): void {
		this.ids.add(entry.id ?? entry);
		if (entry.type !== "message") return;
		const message = object(entry.message);
		if (message?.role === "user" || message?.role === "assistant") {
			const closed = this.open(Date.parse(entry.timestamp), batchEnd);
			if (closed) this.scripts.push(closed);
			this.pending = new Set();
		}
		if (message?.role === "assistant") {
			this.replied = entry;
			// No tool runs for a reply that stopped early; for "length", Pi writes the error results itself.
			const ran = !["aborted", "error", "length"].includes(String(message.stopReason));
			if (ran) this.pending = new Set(objects(message.content).filter((block) => block.type === "toolCall" && block.name === "codemode").map((block) => block.id));
		}
		if (message?.role !== "toolResult") return;
		this.pending.delete(message.toolCallId);
		// Pi stamps a batch's results when the whole batch ends, so the batch spans from its reply.
		const nested = object(message.nestedCalls);
		if (nested && this.replied && (nested.complete === false || objects(nested.calls).some((call) => call.name === "subagent"))) {
			this.scripts.push({ from: Date.parse(this.replied.timestamp), to: Date.parse(entry.timestamp) });
		}
	}
}

/** A `message` call that resumed a child, and the reply that made it. */
export interface Resume extends Span { readonly name: string | undefined; readonly reply: BranchEntry }

/** Every `message` call that resumed a child in a list of entries, on any branch. */
export class ResumeLog {
	readonly resumes: Resume[] = [];
	private readonly replies = new Map<unknown, BranchEntry>();
	seen: readonly BranchEntry[] = [];

	read(entries: readonly BranchEntry[]): void {
		const from = this.seen.length;
		if (entries.length === from) return;
		for (const entry of entries.slice(from)) {
			const message = object(entry.message);
			if (entry.type !== "message") continue;
			if (message?.role === "assistant") for (const block of objects(message.content)) if (block.type === "toolCall") this.replies.set(block.id, entry);
			const reply = message?.role === "toolResult" ? this.replies.get(message.toolCallId) : undefined;
			if (reply) for (const name of resumedBy(message)) this.resumes.push({ name, from: Date.parse(reply.timestamp), to: Date.parse(entry.timestamp), reply });
		}
		this.seen = entries.slice();
	}
}

/** What the walks of one session keep of each transcript they scanned. */
export class ScanMemory {
	private scans = new Map<string, EntryScan>();
	private used = new Map<string, EntryScan>();
	private log = new ResumeLog();
	private readonly derived = new WeakMap<object, Map<string, unknown>>();

	/** The scan of a transcript, which goes on from the last walk's when the transcript only grew. */
	scan(origin: string, entries: readonly BranchEntry[], main: boolean, batchEnd: BatchEnd): EntryScan {
		const last = this.scans.get(origin);
		// Taken out until it is whole again: a throw must not leave a half-read one.
		this.scans.delete(origin);
		const scan = last && last.main === main && continues(last.seen, entries) ? last : new EntryScan(main);
		scan.read(entries, batchEnd);
		this.scans.set(origin, scan);
		this.used.set(origin, scan);
		return scan;
	}

	resumes(entries: readonly BranchEntry[]): readonly Resume[] {
		const last = this.log;
		this.log = new ResumeLog();
		const log = continues(last.seen, entries) ? last : this.log;
		log.read(entries);
		this.log = log;
		return log.resumes;
	}

	/** Something computed from an object that never changes, once for each name. */
	once<T>(from: object, name: string, compute: () => T): T {
		const known = this.derived.get(from) ?? new Map<string, unknown>();
		this.derived.set(from, known);
		if (!known.has(name)) known.set(name, compute());
		return known.get(name) as T;
	}

	/** After a walk: forgets the transcripts it did not scan. */
	sweep(): void {
		this.scans = this.used;
		this.used = new Map();
	}
}
