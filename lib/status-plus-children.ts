/** Recover only children linked by subagent protocol evidence, never session-wide
 * UUID/prose searches. Results, workflow inventory and notifications are aliases
 * for the same run/index; native sessions take precedence over artifact copies. */
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { evidenceFiles, evidenceJson, evidenceLines, type EvidenceBudget } from "./status-plus-evidence.ts";
import { slimRecord, startsRun } from "./status-plus-slim.ts";
import type { BranchEntry } from "./status-plus-transcript.ts";

type RecordValue = Record<string, any>;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const validRun = (value: unknown): value is string => typeof value === "string" && new RegExp(`^${UUID}$`, "i").test(value);
const object = (value: unknown): RecordValue | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
const containers = ["results", "children", "childRuns", "childOutputs", "workflowChildren", "steps", "runs", "result", "workflow", "implementation", "reviews"];
const UUID_ANYWHERE = new RegExp(UUID, "gi");

interface TeamRecord { name: string; parent: string; createdAt: number; sessionFile: string; orphaned?: boolean; state?: string; endedAt?: number }
const LIVE = new Set(["queued", "starting", "running", "asking", "waiting"]);
type Cause = { name?: string; from: number; to: number; here: boolean };
/** A child's runs, when each later run started and its run before ended, and the call that started each. */
type Plan = { name: string; runs: BranchEntry[][]; starts: Array<{ k: number; started: number; after: number }>; by: Array<Cause | undefined> };

/** What a walk reads of a team index; the rest, tasks and reports, can be most of the file. */
const teamRecords = (dir: string) => (value: unknown): TeamRecord[] => {
	const records = object(value)?.records;
	return Array.isArray(records) ? records.flatMap(r => typeof r?.name === "string" && typeof r.parent === "string" && typeof r.createdAt === "number"
		&& typeof r.sessionFile === "string" && r.sessionFile.endsWith(".jsonl")
		// Child sessions are always in the index's folder; a moved session keeps old paths (subagents/restore.ts).
		? [{ name: r.name, parent: r.parent, createdAt: r.createdAt, sessionFile: join(dir, basename(r.sessionFile)), ...(r.orphaned === true ? { orphaned: true } : {}),
			...(typeof r.state === "string" ? { state: r.state } : {}), ...(typeof r.endedAt === "number" ? { endedAt: r.endedAt } : {}) }]
		: []) : [];
};

/** Tool results and notices the subagent extension writes; other tools' text may name runs this branch never started. */
function subagentProtocol(entry: BranchEntry): unknown[] | undefined {
	const message = entry.message as RecordValue | undefined;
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
function resumedBy(message: RecordValue | undefined): Array<string | undefined> {
	if (message?.role !== "toolResult") return [];
	const details = object(message.details);
	if (message.toolName === "message") return details?.delivered === "resumed" && typeof details.to === "string" ? [details.to] : [];
	const calls = object(message.nestedCalls)?.calls;
	return Array.isArray(calls) ? calls.flatMap((call: any) => call?.name !== "message" || call.status !== "ok" ? []
		: typeof call.arguments?.to === "string" ? [call.arguments.to] : call.arguments === undefined ? [undefined] : []) : [];
}

export interface ChildEvidence {
	key: string;
	runId?: string;
	index: number;
	workflowAlias?: string;
	inline?: RecordValue;
	meta?: RecordValue;
	metadataPaths: Set<string>;
	sessionFiles: Set<string>;
	transcriptPaths: Set<string>;
	entries: BranchEntry[];
}

/** Normalize native session and normalized artifact messages without treating
 * synthetic initial_prompt + message_end or tool_start as extra requests. */
function transcriptEntries(lines: unknown[], hasNativePrompt = false): BranchEntry[] {
	const records = lines.map(object).filter((r): r is RecordValue => !!r);
	const hasUserEnd = records.some(r => r.recordType === "message" && r.sourceEventType !== "initial_prompt" && r.message?.role === "user");
	const header = records.find(r => r.type === "session");
	// Pi forkFrom/createBranchedSession stamp a new header but retain copied row
	// timestamps. Exclude that history, including old child-discovery results.
	const forkedAt = header?.parentSession ? Date.parse(header.timestamp) : NaN;
	return records.flatMap(record => {
		if (Number.isFinite(forkedAt) && Date.parse(record.timestamp) < forkedAt) return [];
		if (record.recordType) {
			if (record.recordType !== "message" || !object(record.message)) return [];
			if (record.sourceEventType === "initial_prompt" && (hasUserEnd || hasNativePrompt)) return [];
			return [{ type: "message", timestamp: record.timestamp, message: record.message } as BranchEntry];
		}
		return record.type ? [record as BranchEntry] : [];
	});
}

export class ChildEvidenceCollector {
	private readonly children = new Map<string, ChildEvidence>();
	private readonly runs = new Set<string>();
	/**
	 * Run ids a subagent notice names in any form ("Child run: …", "- key=… run=…",
	 * supervisor requests). Notice formats drift between subagent releases, so these
	 * are trusted only where the child's native session sits under this session's own
	 * directory, never through the artifact directory every session in the project shares.
	 */
	private readonly mentioned = new Set<string>();
	private readonly rootListings = new Map<string, string[]>();
	private readonly workflowAliases = new Map<string, string>();
	private readonly roots = new Set<string>();
	private readonly artifactDirs = new Set<string>();
	private readonly asyncDirs = new Set<string>();
	private readonly visited = new Set<string>();
	private readonly expanded = new Set<string>();
	/**
	 * Main's tool batches whose scripts called or may call `subagent`. A script's result keeps
	 * no child session file, so the team index links the children main started between the
	 * batch's reply and its results: a batch that `/undo` removed links nothing.
	 */
	private readonly scripts: Array<{ from: number; to: number }> = [];
	private team?: TeamRecord[];
	/**
	 * Main's children by session file, which holds all of a child's runs: the branch is charged
	 * only for the runs it started (`planRuns`). `spawned` when this branch started the child.
	 */
	private readonly owned = new Map<string, { name: string; spawned: boolean }>();
	/** Children main's `message` calls on this branch resumed; they link through the team index. */
	private readonly resumed = new Set<string>();
	/** This branch has a script's `message` call whose child Pi left out (`resumedBy`). */
	private nameless = false;
	/** The entries each child of main charges this branch (`planRuns`), by session file. */
	private charged?: Map<string, BranchEntry[]>;
	/** Main's branch entries, by id. */
	private here = new Set<unknown>();
	private mainBranch: BranchEntry[] = [];
	private causes?: Cause[];
	private budget = 512;
	private readonly ioBudget: EvidenceBudget = { bytes: 64 * 1024 * 1024 };
	private readonly main: string;
	private readonly childIndex?: () => string | undefined;
	private readonly sessionEntries?: () => BranchEntry[] | undefined;
	private appended?: BranchEntry[];

	/**
	 * `childIndex` gives the team index path, asked for only when a script called `subagent`;
	 * `entries` gives every session entry in append order, asked for only when a script call has no result.
	 */
	constructor(sessionDir: string, sessionFile?: string, childIndex?: () => string | undefined, entries?: () => BranchEntry[] | undefined) {
		this.artifactDirs.add(join(sessionDir, "subagent-artifacts"));
		if (sessionFile) this.roots.add(sessionFile.replace(/\.jsonl$/, ""));
		this.main = sessionFile ?? "parent";
		this.childIndex = childIndex;
		this.sessionEntries = entries;
	}

	/**
	 * When a script call's batch ended, by the session file: its result or the next request,
	 * on any branch. After `/tree` to the call, its result is off the branch, so the branch
	 * cannot tell a running script from one that ended long ago.
	 */
	private batchEnd(call: BranchEntry, ids: Set<string>): number | undefined {
		this.appended ??= this.sessionEntries?.() ?? [];
		const at = call.id === undefined ? -1 : this.appended.findIndex(entry => entry.id === call.id);
		if (at < 0) return undefined;
		const end = this.appended.slice(at + 1).find(entry => {
			const message = entry.message as RecordValue | undefined;
			return entry.type === "message" && (message?.role === "user" || message?.role === "assistant" || message?.role === "toolResult" && ids.has(message.toolCallId));
		});
		return end ? Date.parse(end.timestamp) : Date.now();
	}

	private path(value: unknown): string | undefined {
		// Recorded paths are absolute in Pi; don't resolve relative paths against
		// the footer's cwd (which may be unrelated after resume).
		return typeof value === "string" && isAbsolute(value) ? resolve(value) : undefined;
	}

	private child(key: string, runId?: string, index = 0): ChildEvidence {
		let child = this.children.get(key);
		if (!child) {
			child = { key, runId, index, metadataPaths: new Set(), sessionFiles: new Set(), transcriptPaths: new Set(), entries: [] };
			this.children.set(key, child);
		}
		return child;
	}

	scanDetails(value: unknown, identity: string, inheritedRun?: string, depth = 0): void {
		if (depth > 12) return;
		if (Array.isArray(value)) {
			value.forEach((item, index) => this.scanDetails(item, `${identity}:${index}`, inheritedRun, depth + 1));
			return;
		}
		const record = object(value);
		if (!record) return;
		const metadataPath = this.path(record.artifactPaths?.metadataPath);
		const filename = metadataPath && basename(metadataPath).match(new RegExp(`^(${UUID})_.*?(?:_(\\d+))?_meta\\.json$`, "i"));
		const runId = validRun(record.runId) ? record.runId.toLowerCase() : filename ? filename[1].toLowerCase() : inheritedRun;
		if (runId) this.runs.add(runId);
		const workflowRun = validRun(record.workflowRunId) ? record.workflowRunId : runId;
		if (workflowRun && Array.isArray(record.children)) {
			for (const child of record.children) {
				const key = child?.childId ?? child?.workflowKey ?? child?.key;
				if (typeof key === "string" && validRun(child?.runId)) this.workflowAliases.set(`${workflowRun}:${key}`, child.runId.toLowerCase());
			}
		}
		const asyncDir = this.path(record.asyncDir);
		if (asyncDir) this.asyncDirs.add(asyncDir);
		const sessionFile = this.path(record.sessionFile);
		const transcriptPath = this.path(record.transcriptPath ?? record.artifactPaths?.transcriptPath);
		const index = typeof record.index === "number" ? record.index : typeof record.childIndex === "number" ? record.childIndex : filename?.[2] ? Number(filename[2]) : typeof record.step === "number" ? record.step : 0;
		if (record.agent && (record.usage || record.messages || sessionFile || transcriptPath || metadataPath) || sessionFile || transcriptPath) {
			const workflowAlias = runId && typeof record.workflowKey === "string" && !filename && !record.runId ? `${runId}:${record.workflowKey}` : undefined;
			const child = this.child(workflowAlias ? `workflow:${workflowAlias}:${index}` : runId ? `${runId}:${index}` : metadataPath ?? sessionFile ?? identity, runId, index);
			if (workflowAlias) child.workflowAlias = workflowAlias;
			if (record.usage || record.messages) child.inline = record;
			if (metadataPath) child.metadataPaths.add(metadataPath);
			if (sessionFile) child.sessionFiles.add(sessionFile);
			if (transcriptPath) child.transcriptPaths.add(transcriptPath);
		}
		for (const key of containers) if (record[key]) this.scanDetails(record[key], `${identity}:${key}`, runId, depth + 1);
	}

	private scanReturn(value: unknown, identity: string, depth = 0): void {
		if (depth > 12 || !value || typeof value !== "object") return;
		const record = object(value);
		if (record && validRun(record.runId)) this.scanDetails(record, identity);
		for (const [key, item] of Object.entries(value)) {
			if (["output", "finalOutput", "content", "messages", "task"].includes(key)) continue;
			this.scanReturn(item, `${identity}:${key}`, depth + 1);
		}
	}

	scanBranch(entries: BranchEntry[], origin: string): void {
		// Scripts are tracked on main's branch only. A child's scripts (`subagents.codemode`) can start children only
		// with `maxDepth` above 1, and those are not tracked here.
		const main = origin === this.main;
		if (main) {
			this.mainBranch = entries;
			this.here = new Set(entries.map(entry => entry.id ?? entry));
		}
		let replied: BranchEntry | undefined;
		// Codemode calls without a result: a script still running, or one a crash cut off.
		let pending = new Set<string>();
		const close = (to: number) => {
			if (main && replied && pending.size > 0) this.scripts.push({ from: Date.parse(replied.timestamp), to: this.batchEnd(replied, pending) ?? to });
			pending = new Set();
		};
		entries.forEach((entry, index) => {
			const protocol = subagentProtocol(entry);
			if (protocol) for (const match of JSON.stringify(protocol).matchAll(UUID_ANYWHERE)) this.mentioned.add(match[0].toLowerCase());
			const message = entry.message as RecordValue | undefined;
			if (entry.type === "message" && (message?.role === "user" || message?.role === "assistant")) close(Date.parse(entry.timestamp));
			if (entry.type === "message" && message?.role === "assistant") {
				replied = entry;
				// No tool runs for a reply that stopped early; for "length", Pi writes the error results itself.
				const ran = !["aborted", "error", "length"].includes(message.stopReason);
				if (ran && Array.isArray(message.content)) pending = new Set(message.content.filter((b: any) => b?.type === "toolCall" && b.name === "codemode").map((b: any) => b.id));
			}
			if (entry.type === "message" && message?.role === "toolResult") pending.delete(message.toolCallId);
			if (entry.type === "message" && message?.role === "toolResult" && ["subagent", "subagent_wait", "subagent_status", "subagent_result"].includes(message.toolName)) {
				this.scanDetails(message.details, `${origin}:${message.toolCallId ?? entry.id ?? index}`);
			}
			if (main && entry.type === "message" && message?.role === "toolResult" && message.toolName === "subagent") {
				// A spawn, or a panel's members.
				const details = object(message.details);
				for (const spawn of [details, ...(Array.isArray(details?.children) ? details.children : [])]) {
					const file = this.path(spawn?.sessionFile);
					if (file && typeof spawn.name === "string") this.own(file, spawn.name, true);
				}
			}
			if (main && entry.type === "message") {
				for (const name of resumedBy(message)) {
					if (name !== undefined) this.resumed.add(name);
					else this.nameless = true;
				}
			}
			// Pi stamps a batch's results when the whole batch ends, so the batch spans from its reply.
			const nested = object(message?.nestedCalls);
			if (main && entry.type === "message" && message?.role === "toolResult" && nested && replied
				&& (nested.complete === false || (Array.isArray(nested.calls) && nested.calls.some((call: any) => call?.name === "subagent")))) {
				this.scripts.push({ from: Date.parse(replied.timestamp), to: Date.parse(entry.timestamp) });
			}
			if (entry.type === "custom_message" && entry.customType === "subagent-notify") {
				this.scanDetails(entry.details, `${origin}:notify:${index}`);
				const text = typeof entry.content === "string" ? entry.content : Array.isArray(entry.content) ? entry.content.map((b: any) => b.text ?? "").join("\n") : "";
				// Workflow Return is machine JSON, but output strings inside it are prose.
				const returned = text.indexOf("Return: ");
				if (returned >= 0) {
					try { this.scanReturn(JSON.parse(text.slice(returned + 8)), `${origin}:return:${index}`); } catch { /* truncated notification */ }
				}
				const header = returned >= 0 ? text.slice(0, returned) : text;
				for (const line of header.split("\n")) {
					const run = line.match(new RegExp(`^(?:run[: ]+|Workflow run: |Reconciled detached child: )(${UUID})(?: finished)?$`, "i"));
					if (run) this.runs.add(run[1].toLowerCase());
					if (line.startsWith("Child runs: ")) {
						for (const part of line.slice(12).split(", ")) {
							const child = part.match(new RegExp(`^(?:[^=]+=)?(${UUID})(?: \\([^)]*\\))?$`, "i"));
							if (child) this.runs.add(child[1].toLowerCase());
						}
					}
					if (line.startsWith("Session file: ") && line.endsWith(".jsonl")) this.scanDetails({ sessionFile: line.slice(14) }, `${origin}:session:${index}`);
				}
			}
		});
		// At the branch tip a script still runs: its children so far count.
		close(Date.now());
	}

	/** Some evidence waited for a later walk's reads, so the children's totals are still loading. */
	get partial(): boolean {
		return this.ioBudget.deferred === true;
	}

	private read(path: string, lines = false): any {
		if (this.budget-- <= 0) return;
		return lines ? evidenceLines(path, this.ioBudget, slimRecord) : evidenceJson(path, this.ioBudget);
	}

	private files(path: string): string[] {
		return this.budget-- > 0 ? evidenceFiles(path) : [];
	}

	/** Mentioned runs whose native sessions exist under a known session directory. */
	private discoverMentioned(): void {
		for (const root of this.roots) {
			// Listed once per resolve: later passes add mentions, not directories.
			if (!this.rootListings.has(root)) this.rootListings.set(root, this.files(root));
			for (const name of this.rootListings.get(root)!) {
				const runId = name.toLowerCase();
				if (this.mentioned.has(runId) && !this.runs.has(runId)) this.discoverRun(runId, false);
			}
		}
	}

	private discoverRun(runId: string, artifacts = true): void {
		for (const root of this.roots) {
			const key = `${root}:${runId}`;
			if (this.expanded.has(key)) continue;
			this.expanded.add(key);
			const dir = join(root, runId);
			for (const name of this.files(dir)) {
				const match = name.match(/^run-(\d+)$/);
				if (!match) continue;
				const child = this.child(`${runId}:${match[1]}`, runId, Number(match[1]));
				for (const file of this.files(join(dir, name))) if (file.endsWith(".jsonl")) child.sessionFiles.add(join(dir, name, file));
			}
		}
		if (!artifacts) return;
		for (const dir of this.artifactDirs) {
			const key = `${dir}:${runId}`;
			if (this.expanded.has(key)) continue;
			this.expanded.add(key);
			for (const file of this.files(dir)) {
				const match = file.match(new RegExp(`^${runId}_.*?(?:_(\\d+))?_(meta\\.json|transcript\\.jsonl)$`, "i"));
				if (!match) continue;
				const index = Number(match[1] ?? 0);
				const child = this.child(`${runId}:${index}`, runId, index);
				(match[2] === "meta.json" ? child.metadataPaths : child.transcriptPaths).add(join(dir, file));
			}
		}
	}

	private own(file: string, name: string, spawned: boolean): void {
		this.owned.set(file, { name, spawned: spawned || this.owned.get(file)?.spawned === true });
	}

	/**
	 * Main's `message` calls that resumed a child, on any branch, from the reply that made them to
	 * their batch's results: a script's call can come any time in it. Without every session entry,
	 * only this branch's calls are known.
	 */
	private resumes(): Cause[] {
		if (this.causes) return this.causes;
		this.appended ??= this.sessionEntries?.() ?? [];
		const replies = new Map<string, BranchEntry>();
		this.causes = [];
		for (const entry of this.appended.length > 0 ? this.appended : this.mainBranch) {
			const message = entry.message as RecordValue | undefined;
			if (entry.type !== "message") continue;
			if (message?.role === "assistant" && Array.isArray(message.content)) for (const block of message.content) if (block?.type === "toolCall") replies.set(block.id, entry);
			const reply = message?.role === "toolResult" ? replies.get(message.toolCallId) : undefined;
			if (reply) for (const name of resumedBy(message)) this.causes.push({ name, from: Date.parse(reply.timestamp), to: Date.parse(entry.timestamp), here: this.here.has(reply.id ?? reply) });
		}
		this.causes.sort((a, b) => a.from - b.from);
		return this.causes;
	}

	private loadTeam(): TeamRecord[] {
		const index = this.team ? undefined : this.childIndex?.();
		// A missing index stays missing for the rest of the walk.
		return this.team ??= index && this.budget-- > 0 ? evidenceJson(index, this.ioBudget, teamRecords(dirname(index))) as TeamRecord[] | undefined ?? [] : [];
	}

	/**
	 * The runs of main's children that this branch started: a child's first run when the branch
	 * spawned it, and each run that a `message` from here resumed. Each call starts one run at
	 * most: for a child, the newest call to it not yet used that ended after its run before and
	 * came before the run's start. An older call in that span steered the run before; a batch's
	 * results, a script's too, are stamped when the whole batch ends. A call that names no child
	 * (`resumedBy`) then starts the earliest run of any child of main that starts in its batch and
	 * that no named call explains; the same runs on every branch, so no run counts twice or not
	 * at all. A run main did not start (an automatic resume after a restore, `/subagents resume`
	 * or a peer's message) goes with the spawn: no branch asked for it, and the spawn is what made
	 * the child. Planned once a walk, after main's links, before any child is read.
	 */
	private planRuns(): void {
		if (this.charged || this.owned.size === 0 && !this.nameless) return;
		this.charged = new Map();
		const plans = new Map<string, Plan>();
		// A relaunch writes its model and thinking level before the run's prompt, after main's call.
		const ended = (run: BranchEntry[]) => run.reduce((last, entry) => entry.type === "message" ? Math.max(last, Date.parse(entry.timestamp) || -Infinity) : last, -Infinity);
		const plan = (path: string, name: string) => {
			const entries = transcriptEntries(this.read(path, true) ?? []);
			const first = entries.findIndex(entry => entry.message?.role === "user");
			const bounds = [0, ...entries.flatMap((entry, index) => first >= 0 && index > first && startsRun(entry.message) ? [index] : []), entries.length];
			const runs = bounds.slice(0, -1).map((from, k) => entries.slice(from, bounds[k + 1]));
			plans.set(path, { name, runs, starts: runs.slice(1).map((run, i) => ({ k: i + 1, started: Date.parse(run[0].timestamp), after: ended(runs[i]) })), by: [] });
		};
		for (const [path, { name }] of this.owned) plan(path, name);
		const causes = this.nameless || [...plans.values()].some(p => p.runs.length > 1) ? this.resumes() : [];
		const nameless = causes.filter(cause => cause.name === undefined);
		// Any child of main may be the one a nameless call resumed, but not one that had ended before its batch and
		// does not run now. The same children on every branch, so each gives the same answer.
		const may = (r: TeamRecord, c: Cause) => r.parent === "main" && !r.orphaned && r.createdAt <= c.to && (LIVE.has(r.state ?? "") || (r.endedAt ?? Infinity) >= c.from);
		const records = new Map(nameless.length > 0 ? this.loadTeam().map(r => [r.sessionFile, r]) : []);
		// A spawn's result keeps the path from before a session folder moved; the index's is the one nameless calls plan.
		const moved = new Map([...records.keys()].map(path => [basename(path), path]));
		for (const [path, { name, spawned }] of [...this.owned]) {
			const now = moved.get(basename(path));
			if (!now || now === path) continue;
			this.owned.delete(path);
			plans.delete(path);
			this.own(now, name, spawned);
			plan(now, name);
			// Read again under the old path, the child charges nothing: its runs are under the index's.
			this.charged.set(path, []);
		}
		for (const r of records.values()) if (!plans.has(r.sessionFile) && nameless.some(c => may(r, c))) plan(r.sessionFile, r.name);
		const named = new Map<string, Cause[]>();
		for (const c of causes) if (c.name !== undefined) named.get(c.name)?.push(c) ?? named.set(c.name, [c]);
		for (const p of plans.values()) {
			const used = new Set<Cause>();
			const mine = named.get(p.name) ?? [];
			for (const { k, started, after } of p.starts) {
				const cause = mine.findLast(c => !used.has(c) && c.to > after && c.from <= started);
				if (cause) used.add(p.by[k] = cause);
			}
		}
		const paths = [...plans.keys()].sort();
		for (const c of nameless) {
			let pick: { p: Plan; start: Plan["starts"][number] } | undefined;
			for (const path of paths) {
				const r = records.get(path);
				const p = plans.get(path)!;
				if (!r || !may(r, c)) continue;
				for (const start of p.starts) {
					if (!p.by[start.k] && start.started >= c.from && start.started <= c.to && c.to > start.after && (!pick || start.started < pick.start.started)) pick = { p, start };
				}
			}
			if (pick) pick.p.by[pick.start.k] = c;
		}
		this.charge(plans);
	}

	private charge(plans: Map<string, Plan>): void {
		for (const [path, { runs, by }] of plans) {
			const spawned = this.owned.get(path)?.spawned === true;
			const kept = runs.flatMap((run, k) => (k > 0 && by[k] ? by[k]!.here : spawned) ? run : []);
			if (!this.owned.has(path) && kept.length === 0) continue;
			this.charged!.set(path, kept);
			this.scanDetails({ sessionFile: path }, `run:${path}`);
		}
	}

	/**
	 * Index children main started during one of its script batches, or resumed from this branch;
	 * one found on disk with no call that started it is not.
	 */
	private linkScripts(): void {
		if (this.scripts.length === 0 && this.resumed.size === 0) return;
		const team = this.loadTeam();
		for (const { from, to } of this.scripts.splice(0)) {
			for (const r of team) {
				if (r.parent === "main" && !r.orphaned && r.createdAt >= from && r.createdAt <= to) {
					this.scanDetails({ sessionFile: r.sessionFile }, `script:${from}`);
					this.own(r.sessionFile, r.name, true);
				}
			}
		}
		for (const name of this.resumed) {
			// A name freed by a closed child can be taken again: the newest holds it.
			const r = team.findLast(r => r.name === name && r.parent === "main");
			if (!r) continue;
			this.scanDetails({ sessionFile: r.sessionFile }, `resume:${name}`);
			this.own(r.sessionFile, r.name, false);
		}
		this.resumed.clear();
	}

	private reconcileWorkflowAliases(): void {
		for (const child of [...this.children.values()]) {
			const runId = child.workflowAlias && this.workflowAliases.get(child.workflowAlias);
			if (!runId || runId === child.runId) continue;
			const target = this.child(`${runId}:${child.index}`, runId, child.index);
			target.inline = child.inline ?? target.inline;
			for (const field of ["metadataPaths", "sessionFiles", "transcriptPaths"] as const) for (const path of child[field]) target[field].add(path);
			target.entries.push(...child.entries);
			this.children.delete(child.key);
		}
	}

	resolve(): ChildEvidence[] {
		// A work queue handles nested children and cycles; all reads are bounded.
		for (let pass = 0; pass < 12 && this.budget > 0; pass++) {
			const before = this.visited.size + this.expanded.size;
			for (const dir of this.asyncDirs) {
				if (this.visited.has(dir)) continue;
				this.visited.add(dir);
				for (const file of ["status.json", "workflow-result.json"]) this.scanDetails(this.read(join(dir, file)), dir);
			}
			this.linkScripts();
			this.planRuns();
			this.reconcileWorkflowAliases();
			for (const runId of this.runs) this.discoverRun(runId);
			this.discoverMentioned();
			for (const child of [...this.children.values()]) {
				for (const path of child.metadataPaths) {
					if (this.visited.has(path)) continue;
					this.visited.add(path);
					const meta = object(this.read(path));
					if (!meta) continue;
					child.meta = meta;
					const session = this.path(meta.sessionFile);
					const transcript = this.path(meta.transcriptPath);
					if (session) child.sessionFiles.add(session);
					if (transcript) child.transcriptPaths.add(transcript);
				}
				for (const path of child.sessionFiles) {
					if (this.visited.has(path)) continue;
					this.visited.add(path);
					const entries = this.charged?.get(path) ?? transcriptEntries(this.read(path, true) ?? []);
					child.entries.push(...entries);
					this.roots.add(path.replace(/\.jsonl$/, ""));
					this.artifactDirs.add(join(dirname(path), "subagent-artifacts"));
					this.scanBranch(entries, path);
				}
				for (const path of child.transcriptPaths) {
					if (this.visited.has(path)) continue;
					this.visited.add(path);
					const entries = transcriptEntries(this.read(path, true) ?? [], child.entries.some(e => e.message?.role === "user"));
					child.entries.push(...entries);
					this.scanBranch(entries, path);
				}
				const inlineKey = `${child.key}:inline`;
				if (!this.visited.has(inlineKey) && !child.entries.some(e => e.message?.role === "assistant") && Array.isArray(child.inline?.messages)) {
					this.visited.add(inlineKey);
					child.entries = child.inline.messages.map((message: any) => ({ type: "message", timestamp: "", message }));
					this.scanBranch(child.entries, inlineKey);
				}
			}
			if (before === this.visited.size + this.expanded.size) break;
		}
		return [...this.children.values()];
	}
}
