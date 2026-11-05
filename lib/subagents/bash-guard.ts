/**
 * A child's bash tool: Pi's own, with its commands confined to the child's
 * worktree (sandbox.ts) and a note on its result when that stopped a write.
 * Around each call it also compares the workspace's changed files, so a
 * command that changes files takes the edit lock as an `edit` would. That is
 * detection after the fact, not prevention.
 */
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { relative } from "node:path";
import { changedPaths, fingerprint, gitRoot, type Fingerprint } from "./fingerprint.ts";
import { deniedWriteNote, type Sandbox } from "./sandbox.ts";
import { callId, type HostActivity, type Watched } from "./contract.ts";
import type { Worktree } from "./types.ts";

/** How a child's bash call reports the files it changed. */
export interface ChangeWatch {
	/** The child's workspace; changes are looked for in its git work tree. */
	cwd: string;
	/** The child's worktree, whose top is its work tree; never looked up there, where the child can put a link to a repository of its own. */
	readonly worktree?: Worktree;
	/** The child's name, which keeps its call ids apart from other agents' in `activity`. */
	agent: string;
	activity: HostActivity;
	/** True while the child may edit in the work tree `root` anyway: it or an agent it works for holds its lock. */
	mayEdit(root: string): boolean;
	/** Paths relative to the work tree `root`; takes its lock, or returns a note for the call's result. */
	changed(paths: readonly string[], root: string): string | undefined;
	warn(message: string): void;
}

export interface BashGuardOptions {
	sandbox?: Sandbox;
	changes?: ChangeWatch;
}

type Content = AgentToolResult<unknown>["content"];

const textOf = (content: Content): string => content.map((part) => (part.type === "text" ? part.text : "")).join("\n");

/** `line` added to the result's last text, or as a new text part when there is none. */
export function withLine<T extends { content: Content }>(result: T, line: string): T {
	const last = result.content.at(-1);
	const content: Content = last?.type === "text"
		? [...result.content.slice(0, -1), { ...last, text: last.text ? `${last.text.replace(/\n?$/, "\n")}${line}` : line }]
		: [...result.content, { type: "text", text: line }];
	return { ...result, content };
}

/** Workspaces whose detection failed once; a workspace where git fails would otherwise warn on every call. */
const warned = new Set<string>();

function skip(watch: ChangeWatch, error: unknown): undefined {
	if (warned.has(watch.cwd)) return undefined;
	warned.add(watch.cwd);
	watch.warn(`subagents: can't tell which files bash commands change in ${watch.cwd}, so they don't take the edit lock there. ${(error as Error).message}`);
	return undefined;
}

/** A call watched for changes, or (`holds`) one that may change files, whose shell other watches must still see. */
type Before = { root: string; holds: false; print: Fingerprint; stop(): Watched } | { root: string; holds: true; stop(): void };

async function before(watch: ChangeWatch, id: string, rootOf: () => Promise<string | undefined>): Promise<Before | undefined> {
	let root: string | undefined;
	try { root = await rootOf(); }
	catch (error) { return skip(watch, error); }
	// Outside git there is nothing to compare. That is a usual place for a child to work, not a fault, so it gets no warning.
	if (root === undefined) return undefined;
	// Its changes are its own, so it is not fingerprinted; a call that runs meanwhile can't tell them from its own, as with main's shell.
	if (watch.mayEdit(root)) {
		const own = callId(watch.agent, id);
		watch.activity.shellStart(own, root);
		return { root, holds: true, stop: () => watch.activity.end(own) };
	}
	// Watch first: an edit that lands while the fingerprint is taken must not count either.
	// By work tree, not directory: agents that start in different directories of one tree change the same files.
	const stop = watch.activity.watch(callId(watch.agent, id), root);
	try { return { root, holds: false, print: await fingerprint(root, watch.worktree), stop }; }
	catch (error) {
		stop();
		return skip(watch, error);
	}
}

/** The work tree of `cwd`, looked up once it is found; no repository or a failure is tried again on the next call, so a `git init` counts. */
function rootLookup(cwd: string, fixed?: string): () => Promise<string | undefined> {
	let found = fixed;
	return async () => found ??= await gitRoot(cwd);
}

async function after(watch: ChangeWatch, start: Before): Promise<string | undefined> {
	if (start.holds) { start.stop(); return undefined; }
	let print: Fingerprint;
	try { print = await fingerprint(start.root, watch.worktree); }
	catch (error) { start.stop(); return skip(watch, error); }
	const { edited, shared } = start.stop();
	// Another agent's command ran here meanwhile, so these changes may be its.
	if (shared) return undefined;
	const paths = changedPaths(start.print, print).filter((path) => !edited.has(path));
	return paths.length > 0 ? watch.changed(paths.map((path) => relative(start.root, path)), start.root) : undefined;
}

export function guardBash<T extends ToolDefinition<any, any, any>>(definition: T, options: BashGuardOptions): T {
	const { sandbox, changes } = options;
	if (!sandbox && !changes) return definition;
	const rootOf = changes ? rootLookup(changes.cwd, changes.worktree?.path) : undefined;
	return {
		...definition,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const start = changes && rootOf ? await before(changes, toolCallId, rootOf) : undefined;
			let result: AgentToolResult<unknown>;
			try { result = await definition.execute(toolCallId, params, signal, onUpdate, ctx); }
			catch (error) {
				// A command that timed out or was aborted may have changed files before it stopped.
				const note = start ? await after(changes!, start) : undefined;
				throw note ? new Error(`${(error as Error).message}\n${note}`) : error;
			}
			// Judged by the output, not the exit code: a script often goes on after a write the sandbox refused.
			const denied = sandbox ? deniedWriteNote(sandbox, textOf(result.content)) : undefined;
			const changed = start ? await after(changes!, start) : undefined;
			return [denied, changed].reduce((current, note) => (note ? withLine(current, note) : current), result);
		},
	};
}
