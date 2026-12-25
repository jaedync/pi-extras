/**
 * Adds the children's totals to main's, and counts a message that several
 * transcripts hold once.
 *
 * Most children share no message with main or with each other. An index of who
 * holds which message shows that as entries arrive, and the totals of such a
 * child depend on its own entries only. The others are compared in order, again
 * whenever one of them gained an entry.
 */
import type { ChildEvidence } from "./status-plus-children.ts";
import type { SourceStamp } from "./status-plus-evidence.ts";
import { CONTENT_HASH } from "./status-plus-slim.ts";
import { continues, EntryTotals } from "./status-plus-totals.ts";
import type { AssistantLike, BranchEntry, SessionStats, TranscriptSource } from "./status-plus-transcript.ts";
import { addChild, messageIdentity, supplementChild } from "./status-plus-usage.ts";

/**
 * Messages by their two identities: with the row id, and the id-free fingerprint.
 * One child can surface under two run ids (a native session and another run's
 * artifact copy of it), and those copies share no row ids, so only the
 * fingerprints can tell them apart.
 */
class Messages {
	readonly ids = new Set<string>();
	readonly copies = new Set<string>();
}

/** One child's entries, and the ones of them that count. */
class Part {
	seen: readonly BranchEntry[] = [];
	sources?: readonly SourceStamp[];
	kept: BranchEntry[] = [];
	/** Whether it holds messages that main or an earlier child has counted. */
	copied = false;
	readonly own = new Messages();
	readonly totals = new EntryTotals();
}

/** Whether per-source (path, ino, offset) lists prove append-only continuity across cache eviction. */
function sourcesContinue(prev: readonly SourceStamp[] | undefined, next: readonly SourceStamp[] | undefined): boolean {
	if (!prev?.length || !next || prev.length !== next.length) return false;
	for (let i = 0; i < prev.length; i++) {
		const a = prev[i], b = next[i];
		if (!a || !b || a.path !== b.path || a.ino !== b.ino) return false;
		if (a.offset === 0 || a.hasFragment) return false;
		if (i < prev.length - 1 ? a.offset !== b.offset : a.offset > b.offset) return false;
		if (a.offset === b.offset && !a.seam.equals(b.seam)) return false;
		const len = Math.min(a.start.length, b.start.length);
		if (len > 0 && !a.start.subarray(0, len).equals(b.start.subarray(0, len))) return false;
	}
	return true;
}

function sameJsonValue(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (a === undefined || b === undefined) return false;
	return JSON.stringify(a) === JSON.stringify(b);
}

/** Fast structural check confirming an evicted-and-reread prefix still matches the prior entries. */
function sameEntryShallow(a: BranchEntry, b: BranchEntry): boolean {
	if (a === b) return true;
	if (a.type !== b.type || a.id !== b.id || a.timestamp !== b.timestamp || a.customType !== b.customType) return false;
	if (a.provider !== b.provider || a.modelId !== b.modelId || a.model !== b.model || a.kind !== b.kind) return false;
	if (!sameJsonValue(a.usage, b.usage) || !sameJsonValue(a.data, b.data)) return false;
	const ma = a.message as Partial<AssistantLike> & { toolCallId?: unknown; toolName?: unknown; responseId?: unknown; [CONTENT_HASH]?: unknown } | undefined;
	const mb = b.message as Partial<AssistantLike> & { toolCallId?: unknown; toolName?: unknown; responseId?: unknown; [CONTENT_HASH]?: unknown } | undefined;
	if (!ma || !mb) return ma === mb;
	return ma.role === mb.role && ma.timestamp === mb.timestamp && ma.provider === mb.provider && ma.model === mb.model
		&& ma.stopReason === mb.stopReason && ma.toolCallId === mb.toolCallId && ma.toolName === mb.toolName
		&& ma.responseId === mb.responseId && ma[CONTENT_HASH] === mb[CONTENT_HASH]
		&& ma.usage?.cost?.total === mb.usage?.cost?.total
		&& ma.usage?.input === mb.usage?.input && ma.usage?.output === mb.usage?.output
		&& ma.usage?.cacheRead === mb.usage?.cacheRead && ma.usage?.cacheWrite === mb.usage?.cacheWrite
		&& ma.usage?.cacheWrite1h === mb.usage?.cacheWrite1h;
}

function samePrefix(seen: readonly BranchEntry[], entries: readonly BranchEntry[]): boolean {
	if (seen.length > entries.length) return false;
	for (let i = 0; i < seen.length; i++) {
		const a = seen[i], b = entries[i];
		if (!a || !b || !sameEntryShallow(a, b)) return false;
	}
	return true;
}

/** Whether an entry counts within its own transcript: an artifact's copy of a row, or the row twice, does not. */
function isNew(own: Messages, entry: BranchEntry, id: string, copy: string): boolean {
	if (own.ids.has(id) || !entry.id && own.copies.has(copy)) return false;
	own.ids.add(id);
	own.copies.add(copy);
	return true;
}

/** Whether an earlier child already gave one of this child's files. */
function inheritsPath(child: ChildEvidence, paths: Set<string>): boolean {
	const evidence = [...child.sessionFiles, ...child.transcriptPaths];
	const known = evidence.some((path) => paths.has(path));
	evidence.forEach((path) => paths.add(path));
	return known;
}

export class ChildMerge {
	private branch: readonly BranchEntry[] = [];
	private main = new Messages();
	private parts = new Map<string, Part>();
	/** The first child that holds each message, by identity and by fingerprint. */
	private holders = { ids: new Map<string, string>(), copies: new Map<string, string>() };
	/** Children that share a message with main or with another child. */
	private tangled = new Set<string>();

	add(stats: SessionStats, branch: readonly BranchEntry[], children: readonly ChildEvidence[], source: TranscriptSource): void {
		if (!this.follows(branch, children)) this.reset();
		const changed = [this.growMain(branch), ...children.map((child) => this.growChild(child))].some(Boolean);
		if (changed) this.compare(children);
		const paths = new Set<string>();
		for (const child of children) {
			const part = this.part(child.key);
			const inherited = inheritsPath(child, paths) || part.copied;
			const usage = part.totals.of(part.kept, source);
			supplementChild(usage, child, inherited);
			addChild(stats, usage);
		}
	}

	private reset(): void {
		this.branch = [];
		this.main = new Messages();
		this.parts = new Map();
		this.holders = { ids: new Map(), copies: new Map() };
		this.tangled = new Set();
	}

	/** Whether every transcript only gained entries since the last walk, and none is gone. */
	private follows(branch: readonly BranchEntry[], children: readonly ChildEvidence[]): boolean {
		if (!continues(this.branch, branch)) return false;
		const now = new Map(children.map((child) => [child.key, child]));
		return [...this.parts].every(([key, part]) => {
			const child = now.get(key);
			if (!child) return false;
			if (continues(part.seen, child.entries)) return true;
			return sourcesContinue(part.sources, child.sources) && samePrefix(part.seen, child.entries);
		});
	}

	private part(key: string): Part {
		let part = this.parts.get(key);
		if (!part) this.parts.set(key, part = new Part());
		return part;
	}

	/** Takes in main's new entries. True when a child holds one of them too. */
	private growMain(branch: readonly BranchEntry[]): boolean {
		const from = this.branch.length;
		if (branch.length === from) return false;
		this.branch = branch.slice();
		let shared = false;
		for (const entry of this.branch.slice(from)) {
			const id = messageIdentity(entry);
			const copy = messageIdentity(entry, false);
			if (id === undefined || copy === undefined) continue;
			this.main.ids.add(id);
			this.main.copies.add(copy);
			for (const holder of [this.holders.ids.get(id), this.holders.copies.get(copy)]) {
				if (holder === undefined) continue;
				this.tangled.add(holder);
				shared = true;
			}
		}
		return shared;
	}

	/** Takes in a child's new entries. True when a comparison may come out differently now. */
	private growChild(child: ChildEvidence): boolean {
		const part = this.part(child.key);
		part.sources = child.sources;
		const from = part.seen.length;
		if (child.entries.length === from) return false;
		const added = child.entries.slice(from);
		// Keep prior prefix object references so EntryTotals and messageIdentity stay incremental across cache evictions.
		part.seen = from === 0 ? added : [...part.seen, ...added];
		for (const entry of added) {
			const id = messageIdentity(entry, true, child.key);
			const copy = messageIdentity(entry, false);
			if (id === undefined || copy === undefined) { part.kept.push(entry); continue; }
			if (this.main.ids.has(id) || this.main.copies.has(copy)) this.tangled.add(child.key);
			this.hold(this.holders.ids, id, child.key);
			this.hold(this.holders.copies, copy, child.key);
			if (isNew(part.own, entry, id, copy)) part.kept.push(entry);
		}
		return this.tangled.has(child.key);
	}

	private hold(holders: Map<string, string>, identity: string, key: string): void {
		const holder = holders.get(identity);
		if (holder === undefined) holders.set(identity, key);
		else if (holder !== key) this.tangled.add(holder).add(key);
	}

	/** Finds what counts of each child that shares messages, in order: the first transcript that holds a message counts it. */
	private compare(children: readonly ChildEvidence[]): void {
		const earlier = new Messages();
		const counted = (copy: string | undefined): boolean => copy !== undefined && (this.main.copies.has(copy) || earlier.copies.has(copy));
		for (const child of children) {
			if (!this.tangled.has(child.key)) continue;
			const part = this.part(child.key);
			const entries = part.seen;
			// Independent parallel children never share a response, so only a child that
			// repeats an already-counted reply is a copy whose prompts may be repeats too.
			const alias = entries.some((entry) => entry.message?.role === "assistant" && counted(messageIdentity(entry, false)));
			const own = new Messages();
			part.copied = alias;
			part.kept = entries.filter((entry) => {
				const id = messageIdentity(entry, true, child.key);
				const copy = messageIdentity(entry, false);
				if (id === undefined || copy === undefined) return true;
				if (!isNew(own, entry, id, copy)) return false;
				if (this.main.ids.has(id) || earlier.ids.has(id) || alias && counted(copy)) { part.copied = true; return false; }
				earlier.ids.add(id);
				return true;
			});
			for (const entry of part.kept) { const copy = messageIdentity(entry, false); if (copy !== undefined) earlier.copies.add(copy); }
		}
	}
}
