/**
 * The `subagent` and `message` tool definitions, for main and for children.
 * They are thin: validation and wording here, behavior in the team.
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MAX_AFTER, stopOrder, waitingFor } from "./after.ts";
import { windowUnavailable, type WindowLookup } from "./windows.ts";
import { memberName, PANEL_MAX, PANEL_MIN, PANEL_MODES, panelName, type PanelMode } from "./panel.ts";
import { CHECK_TIMEOUT_MINUTES, MAX_CHECK_CHARS, MAX_CHECK_TIMEOUT_MINUTES, MAX_FIX_ROUNDS, mergeCheck } from "./checks.ts";
import { allowedTools, checkAllowlist, CLOCK_TOOL } from "./allowlist.ts";
import { AGY_PROVIDER, agyProblem } from "./antigravity.ts";
import { MAX_RUN_MINUTES } from "./budget.ts";
import { childMessageDescription, mainMessageDescription, stopDescription, subagentDescription } from "./describe.ts";
import { capReport, clockText, reportText, rosterText } from "./format.ts";
import { type CallerThinking, isThinking, type ModelChoice, refOf, resolveModel, THINKING_LEVELS, type Thinking, thinkingFor, type ThinkingSettings } from "./models.ts";
import { baseName, EVERYONE, MAIN } from "./names.ts";
import { teamNow } from "./status.ts";
import type { Delivered, HostTeam, SendResult } from "./contract.ts";
import { startsElsewhere } from "./placement.ts";
import { type AgentRecord, type CheckUpdate, LIVE_STATES, neverStarted, type SpawnRequest } from "./types.ts";
import { INTENT_SCHEMA } from "../tool-feedback/intent.ts";

export const MAX_TASK_CHARS = 60_000;
export const MAX_MESSAGE_CHARS = 20_000;
const PROGRESS_MS = 1_000;
const SPAWN_SNIPPET = "Delegate bounded work to a background subagent on a chosen model";
const MESSAGE_SNIPPET = "Message a running or finished subagent";
const STOP_SNIPPET = "Stop a subagent whose work is no longer needed";

export interface ToolContext {
	/** Read at each call: after a /reload, the team may change once it is quiet (host.ts). */
	readonly team: HostTeam;
	/** Main's folder. */
	readonly cwd?: string;
	allowed: readonly ModelChoice[];
	/** Used when the call names no model: the configured default, else the parent's. */
	fallbackModel: string | null;
	thinking: ThinkingSettings;
	modelTable: string;
	guide: string;
	replyTimeoutMs: number;
	now(): number;
	/** Main's current run; children it starts in one run report together. */
	currentGroup?(): string | undefined;
	/** The tools a child could have before any allowlist: the parent's active tools minus the exclusions. */
	childTools?(readOnly: boolean, shell?: boolean): string[];
	/** Why a read-only shell's sandbox can't run here, or undefined when it can (sandbox.ts). */
	shellProblem?(): string | undefined;
	/** The usage window that governs `model` now, or why there is no reading (windows.ts). */
	windows?(model: string): WindowLookup;
	/** Why a model Pi knows is not in scope, and the fix (scope.ts); undefined when there is nothing to add. */
	scopeHint?(query: string): Promise<string | undefined>;
}

type Result = { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> | undefined };
const text = (value: string, details?: Record<string, unknown>): Result => ({ content: [{ type: "text", text: value }], details });

const thinkingSchema = Type.Union(THINKING_LEVELS.map((level) => Type.Literal(level)), { description: "Reasoning level; omit for the model's usual level (on your own model: your current level)." });

/** A check's fields, on `subagent` and on `message`; `check` itself says what it does there. */
const checkFields = (check: string) => ({
	check: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_CHECK_CHARS, description: check })),
	fixUntilPass: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_FIX_ROUNDS, description: "With check: how many times a failure goes back to it to fix before it reports. Default 0." })),
	checkTimeoutMinutes: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: MAX_CHECK_TIMEOUT_MINUTES, description: `With check: minutes the command may run. Default ${CHECK_TIMEOUT_MINUTES}.` })),
});

export const subagentParams = Type.Object({
	task: Type.String({ minLength: 1, maxLength: MAX_TASK_CHARS, description: "The complete brief: goal, relevant files and facts, constraints, and what the report must contain." }),
	name: Type.Optional(Type.String({ maxLength: 40, description: "Short name that says what it does, like auth-review or count-md. You, the user and other agents address it by this name." })),
	model: Type.Optional(Type.String({ description: "Model reference or unique short name from the list above." })),
	models: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: PANEL_MIN, maxItems: PANEL_MAX, description: "A panel instead of model: the same task on each of these models, each its own subagent named <name>-<model> with its own budgets. Their reports arrive together as one message." })),
	mode: Type.Optional(Type.Union(PANEL_MODES.map((mode) => Type.Literal(mode)), { description: "With models: parallel (default) starts all at once; sequential starts each when the one before ends, without its report." })),
	thinking: Type.Optional(thinkingSchema),
	readOnly: Type.Optional(Type.Boolean({ description: "Only tools that can't change your files or run commands that the model chooses: read, grep, find, ls and known search and fetch tools. Other tools are dropped." })),
	readOnlyShell: Type.Optional(Type.Boolean({ description: "Linux only. readOnly plus bash in a sandbox: every file is read-only but a private /tmp, and there is no network. For git log, show and diff, rg, and builds or tests that write only to /tmp." })),
	tools: Type.Optional(Type.Array(Type.String(), { description: "Give it only these of the tools it would get; message and clock always stay. Omit for all of them." })),
	fullInstructions: Type.Optional(Type.Boolean({ description: "Give it your AGENTS.md files in place of the short subagent file (AGENTS.child.md), when one is set up." })),
	cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "Directory it starts in, absolute or ~/: its tools, AGENTS.md and session work there. Default: your working directory." })),
	isolation: Type.Optional(Type.Union([Type.Literal("shared"), Type.Literal("worktree")], { description: "Default shared. Use worktree for a separate git worktree of the repository at cwd (default: your working directory), with its current files." })),
	context: Type.Optional(Type.Union([Type.Literal("fresh"), Type.Literal("fork")], { description: "fork gives it this conversation so far; default fresh." })),
	wait: Type.Optional(Type.Boolean({ description: "Block until it finishes and return its report. Only for short checks." })),
	maxMinutes: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: MAX_RUN_MINUTES, description: "Minutes one run may work; at the limit its tools are blocked and it must report. Default from config." })),
	maxCost: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "US dollars one run may spend; at the limit its tools are blocked and it must report. A guard against a runaway run: about 2 to 3 times what the task should cost, from its size, not from the usage left. Default from config." })),
	maxWindowPct: Type.Optional(Type.Number({ minimum: 1, maximum: 100, description: "Wrap the run up (it must report) when the usage window that governs its model reaches this percent. For a wall (90 or more), not to ration a window." })),
	after: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 40 }), { minItems: 1, maxItems: MAX_AFTER, description: "Agents that must end first. It waits queued, then starts with the paths of their reports." })),
	afterReports: Type.Optional(Type.Boolean({ description: "With after: false gives it only the order and how each agent ended, with no report paths, for an independent opinion. Default true." })),
	...checkFields("Shell command the harness runs in its directory when a run ends normally, before the report goes up. The report shows the command, exit code and last output lines. Later runs keep it."),
	intent: INTENT_SCHEMA,
}, { additionalProperties: false });

const plainMessageFields = {
	to: Type.String({ minLength: 1, description: "An agent's name, or \"all\"." }),
	text: Type.String({ minLength: 1, maxLength: MAX_MESSAGE_CHARS }),
	expectReply: Type.Optional(Type.Boolean({ description: "Ask for an answer." })),
};

const plainMessageParams = Type.Object(plainMessageFields, { additionalProperties: false });

const messageParams = Type.Object({
	...plainMessageFields,
	...checkFields("A new check for one of your subagents: a shell command the harness runs when its run ends normally. Replaces the one it has."),
}, { additionalProperties: false });

const stopParams = Type.Object({
	name: Type.String({ minLength: 1, description: "The subagent's name, or \"all\" for every one of yours still working." }),
}, { additionalProperties: false });

interface SubagentInput extends CheckInput {
	task: string; name?: string; model?: string; thinking?: string; readOnly?: boolean; readOnlyShell?: boolean; fullInstructions?: boolean; isolation?: "shared" | "worktree"; cwd?: string; context?: string; wait?: boolean;
	maxMinutes?: number; maxCost?: number; maxWindowPct?: number; tools?: string[]; after?: string[]; afterReports?: boolean; models?: string[]; mode?: PanelMode; intent?: string;
}
interface CheckInput { check?: string; fixUntilPass?: number; checkTimeoutMinutes?: number }
interface MessageInput extends CheckInput { to: string; text: string; expectReply?: boolean }

/** Whether `self` could run a shell command itself: main, or a child that is not read-only and has bash. */
function runsBash(tc: ToolContext, self: string): boolean {
	if (self === MAIN) return true;
	const record = tc.team.get(self);
	return !!record && !record.readOnly && allowedTools(tc.childTools?.(false) ?? [], record.tools).includes("bash");
}

/** The check a call sets, if any. A check runs a command, so only an agent that could run it itself may set one. */
function checkInput(tc: ToolContext, self: string, params: CheckInput): CheckUpdate | undefined {
	if (params.check === undefined) {
		if (params.fixUntilPass !== undefined || params.checkTimeoutMinutes !== undefined) throw new Error("fixUntilPass and checkTimeoutMinutes go with check.");
		return undefined;
	}
	if (!runsBash(tc, self)) throw new Error("Only an agent that can run bash commands itself can set a check, and you can't.");
	return { command: params.check, ...(params.fixUntilPass !== undefined ? { fixUntilPass: params.fixUntilPass } : {}), ...(params.checkTimeoutMinutes !== undefined ? { timeoutMinutes: params.checkTimeoutMinutes } : {}) };
}

/** The allowlist for a new child of `parent`: the one asked for, else its parent's, since a restricted parent can't pass on more than it has. */
function spawnTools(tc: ToolContext, parent: string, requested: readonly string[] | undefined, readOnly: boolean, shell: boolean): string[] | undefined {
	const limit = tc.team.get(parent)?.tools;
	const available = allowedTools(tc.childTools?.(readOnly, shell) ?? [], limit);
	if (requested === undefined) return limit ? available : undefined;
	const checked = checkAllowlist(requested, available, readOnly, shell);
	if (!checked.ok) throw new Error(checked.error);
	return checked.tools;
}

function spawnSummary(record: AgentRecord, team: HostTeam): string {
	const thinking = record.thinking ? `, thinking ${record.thinking}` : "";
	const waits = waitingFor(record, (name) => team.get(name));
	const where = waits.length > 0 ? `It waits for ${waits.join(", ")} to end, then starts.`
		: record.state === "queued" ? "It is queued behind other subagents and starts when a slot frees." : "It is running in the background.";
	const place = record.worktree ? ` in the worktree ${record.worktree.path}` : record.cwd ? ` in ${record.cwd}` : "";
	const checked = record.check ? " Its report will end with the harness's check." : "";
	return `Started ${record.name} on ${record.model}${thinking}${place}. ${where} Its report will arrive as a message.${checked} Talk to it with message({ to: "${record.name}", text }).`;
}

/** Said when the name the spawn asked for (or got from its task) belongs to another agent. */
function renameNote(record: AgentRecord, params: Pick<SubagentInput, "name" | "task">): string {
	const wanted = baseName(params.name, params.task);
	return wanted === record.name ? "" : ` The name ${wanted} was taken; this agent is ${record.name}.`;
}

export function subagentTool(tc: ToolContext, parent: string): ToolDefinition {
	return {
		name: "subagent",
		label: "Subagent",
		description: subagentDescription({ models: tc.modelTable, defaultModel: tc.fallbackModel, guide: tc.guide, forChild: parent !== MAIN }),
		promptSnippet: SPAWN_SNIPPET,
		parameters: subagentParams,
		async execute(_id, raw, signal, onUpdate, ctx) {
			const params = raw as SubagentInput;
			const caller = callerThinking(ctx);
			if (params.models !== undefined) return spawnPanel(tc, parent, params, caller);
			if (params.mode !== undefined) throw new Error("mode goes with models: it says how a panel's members start.");
			const wanted = params.model ?? tc.fallbackModel;
			if (!wanted) throw new Error("No model to run on: name one, or set subagents.defaultModel.");
			const choice = await allowedChoice(tc, wanted);
			const windowNote = windowCheck(tc, [choice.ref], params.maxWindowPct);
			const spawned = tc.team.spawn(spawnRequest(tc, parent, params, choice, {}, caller));
			if (!spawned.ok) throw new Error(spawned.error);
			const record = spawned.record;
			const details = { ...childDetails(record), wait: params.wait === true };
			if (params.wait !== true) return text(spawnSummary(record, tc.team) + renameNote(record, params) + windowNote, details);
			return await waitFor(tc, { name: record.name, parent }, details, signal, onUpdate as ((update: Result) => void) | undefined);
		},
	} as ToolDefinition;
}

/** The calling session's model and live thinking level (main's, or a child's own session). */
function callerThinking(ctx: { model?: { provider: string; id: string }; thinkingLevel?: string } | undefined): CallerThinking | undefined {
	if (!ctx?.model) return undefined;
	return { model: refOf(ctx.model), ...(ctx.thinkingLevel ? { thinking: ctx.thinkingLevel } : {}) };
}

/** The allowed model `query` names; a refusal of a model Pi knows says why it is out of scope and how to add it. */
async function allowedChoice(tc: ToolContext, query: string): Promise<ModelChoice> {
	const resolved = resolveModel(query, tc.allowed);
	if (resolved.ok) return resolved.choice;
	const hint = resolved.missing ? await tc.scopeHint?.(query).catch(() => undefined) : undefined;
	throw new Error(hint ? `${resolved.error} ${hint}` : resolved.error);
}

/**
 * `maxWindowPct` before a spawn: a window already at the limit refuses it, so
 * no run starts only to wrap up; a model whose provider gives no reading gets
 * a note that the limit can't act there. Empty when all is well.
 */
function windowCheck(tc: ToolContext, models: readonly string[], limit: number | undefined): string {
	if (limit === undefined || !tc.windows) return "";
	const notes: string[] = [];
	for (const model of models) {
		const found = tc.windows(model);
		if ("why" in found) notes.push(windowUnavailable(model, found.why));
		else if (found.reading.pct >= limit) throw new Error(`The ${found.reading.label} window is at ${found.reading.pct}%, at or over maxWindowPct ${limit}. Raise the limit, choose another model, or wait for the window to reset.`);
	}
	return notes.length > 0 ? `\n${notes.join("\n")}` : "";
}

/** Status Plus finds a child's session through `sessionFile` and counts its usage. */
function childDetails(record: AgentRecord): Record<string, unknown> {
	return {
		name: record.name, model: record.model, thinking: record.thinking ?? null,
		...(record.sessionFile ? { sessionFile: record.sessionFile } : {}),
		...(record.worktree ? { worktree: { ...record.worktree } } : {}),
		...(record.cwd ? { cwd: record.cwd } : {}),
	};
}

/** What one spawn asks the team for; a panel member sets its own name, order and panel. */
function spawnRequest(tc: ToolContext, parent: string, params: SubagentInput, choice: ModelChoice, member: Partial<Pick<SpawnRequest, "name" | "after" | "afterReports" | "panel">>, caller?: CallerThinking): SpawnRequest {
	if (params.thinking !== undefined && !isThinking(params.thinking)) throw new Error(`Unknown thinking level ${params.thinking}.`);
	const thinking = thinkingFor(choice, params.thinking as Thinking | undefined, tc.thinking, caller);
	const fork = params.context === "fork";
	if (fork && parent !== MAIN) throw new Error("Only the main session can fork its context.");
	const shell = params.readOnlyShell === true;
	const problem = shell ? tc.shellProblem?.() : undefined;
	if (problem) throw new Error(`readOnlyShell needs a sandbox (bwrap on Linux, sandbox-exec on macOS), and none runs here. ${problem} Use readOnly without a shell.`);
	const readOnly = params.readOnly === true || shell;
	const tools = spawnTools(tc, parent, params.tools, readOnly, shell);
	const elsewhere = startsElsewhere(params, tc.team.get(parent), tc.cwd);
	const unconfined = agyProblem(choice.model, { readOnly, elsewhere, ...(tools ? { tools } : {}) }, () => tc.allowed.some(({ model }) => model.provider === AGY_PROVIDER));
	if (unconfined) throw new Error(unconfined);
	const check = checkInput(tc, parent, params);
	const group = parent === MAIN && !member.panel ? tc.currentGroup?.() : undefined;
	const name = member.name ?? params.name;
	const after = "after" in member ? member.after : params.after;
	const afterReports = "afterReports" in member ? member.afterReports : params.afterReports;
	return {
		...(group ? { group } : {}),
		...(params.isolation ? { isolation: params.isolation } : {}),
		...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
		...(params.maxMinutes !== undefined ? { maxMinutes: params.maxMinutes } : {}),
		...(params.maxCost !== undefined ? { maxCost: params.maxCost } : {}),
		...(params.maxWindowPct !== undefined ? { maxWindowPct: params.maxWindowPct } : {}),
		...(tools ? { tools } : {}),
		...(after ? { after } : {}),
		...(afterReports !== undefined ? { afterReports } : {}),
		...(member.panel ? { panel: member.panel } : {}),
		...(check ? { check: mergeCheck(check) } : {}),
		task: params.task.trim(), parent, model: choice.ref, readOnly, ...(shell ? { readOnlyShell: true } : {}),
		...(params.fullInstructions === true ? { fullInstructions: true } : {}), fork,
		blocking: params.wait === true, ...(name ? { name } : {}), ...(thinking ? { thinking } : {}),
	};
}

/**
 * A panel (panel.ts): every model is checked before the first member starts,
 * and a member that the team refuses stops the ones started before it, so a
 * panel starts whole or not at all.
 */
async function spawnPanel(tc: ToolContext, parent: string, params: SubagentInput, caller?: CallerThinking): Promise<Result> {
	const models = params.models ?? [];
	if (params.model !== undefined) throw new Error("Give model or models, not both.");
	if (params.wait === true) throw new Error("A panel can't use wait: its members' reports arrive together as one message.");
	if (models.length < PANEL_MIN || models.length > PANEL_MAX) throw new Error(`A panel needs at least ${PANEL_MIN} models and at most ${PANEL_MAX}.`);
	const mode: PanelMode = params.mode ?? "parallel";
	if (!PANEL_MODES.includes(mode)) throw new Error("Unknown mode. Use parallel or sequential.");
	const choices: ModelChoice[] = [];
	for (const query of models) choices.push(await allowedChoice(tc, query));
	const twice = choices.find((choice, index) => choices.findIndex((other) => other.ref === choice.ref) !== index);
	if (twice) throw new Error(`The panel names ${twice.ref} twice; each member needs its own model.`);
	const windowNote = windowCheck(tc, choices.map((choice) => choice.ref), params.maxWindowPct);
	const panel = panelName(baseName(params.name, params.task), tc.team.list());
	const requests = choices.map((choice) => ({ choice, name: memberName(panel, choice.model.id) }));
	const started: AgentRecord[] = [];
	for (const [index, { choice, name }] of requests.entries()) {
		// Each sequential member waits for the one before it, without that one's report; the first keeps the call's own order.
		const order: Partial<Pick<SpawnRequest, "after" | "afterReports">> = mode === "sequential" && index > 0 ? { after: [started[index - 1]!.name], afterReports: false } : {};
		let spawned: ReturnType<HostTeam["spawn"]>;
		try { spawned = tc.team.spawn(spawnRequest(tc, parent, params, choice, { name, panel, ...order }, caller)); }
		catch (error) { spawned = { ok: false, error: (error as Error).message }; }
		if (!spawned.ok) {
			// Marked first, so the stops below send no panel message after this refusal.
			tc.team.abandonPanel(started.map((record) => record.name));
			for (const record of started.reverse()) await tc.team.stop(record.name, { by: parent });
			throw new Error(`The panel did not start: ${spawned.error}`);
		}
		started.push(spawned.record);
	}
	const how = mode === "parallel" ? "in parallel" : "one after another; each starts when the one before ends and gets no earlier report";
	const lines = started.map((record) => `- ${record.name} on ${record.model}`);
	return text([`Started the panel ${panel}: ${started.length} subagents on the same task, ${how}.`, ...lines,
		"Their reports arrive together as one message when the last one ends, with a line per member: how it ended, its time, its cost and its report path. Talk to a member with message({ to, text })."].join("\n") + windowNote,
		{ panel, mode, wait: false, children: started.map(childDetails) });
}

async function waitFor(tc: ToolContext, { name, parent }: { name: string; parent: string }, details: Record<string, unknown>, signal: AbortSignal | undefined,
	onUpdate: ((update: Result) => void) | undefined): Promise<Result> {
	let last = 0;
	let onDetached: (() => void) | undefined;
	// The child's question to its waiting parent detaches it (see Team.send); stop waiting so the parent can answer.
	const detached = new Promise<"detached">((resolve) => { onDetached = () => resolve("detached"); });
	const stopProgress = tc.team.onChange((record) => {
		if (!record || record.name !== name) return;
		if (!record.blocking && LIVE_STATES.has(record.state)) onDetached?.();
		if (!onUpdate) return;
		const now = tc.now();
		if (now - last < PROGRESS_MS) return;
		last = now;
		onUpdate(text(record.activity ?? record.state, { ...details, activity: record.activity, state: record.state }));
	});
	let onAbort: (() => void) | undefined;
	const aborted = new Promise<null>((resolve) => {
		if (signal?.aborted) return resolve(null);
		onAbort = () => resolve(null);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
	try {
		const done = await Promise.race([tc.team.whenDone(name), aborted, detached]);
		// The subagent may have left their shared slot to another agent; the parent goes on when one is free.
		if (done !== null) await tc.team.afterWait(parent);
		if (done === "detached") {
			return text(`Stopped waiting: ${name} asked you something. Answer with message({ to: "${name}", text }); its report will arrive as a message.`, { ...details, detached: true, asked: true });
		}
		if (done === null) {
			tc.team.detach(name);
			return text(`Stopped waiting. ${name} keeps running in the background and its report will arrive as a message.`, { ...details, detached: true });
		}
		// Its run has ended, and the team cleared blocking as it ended it: later runs report as messages.
		const failed = done.state !== "idle";
		const result = text(reportText(done, tc.now()), { ...details, state: done.state, ...(done.report ? { report: capReport(done.report, undefined, undefined, done.name) } : {}) });
		if (failed) throw new Error(result.content[0]!.text);
		return result;
	} finally {
		stopProgress();
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	}
}

/** A message's check is for the one agent it goes to. */
function messageCheck(tc: ToolContext, self: string, params: MessageInput): CheckUpdate | undefined {
	const check = checkInput(tc, self, params);
	if (check && params.to === EVERYONE) throw new Error("A check is for one agent; name it in to.");
	return check;
}

const deliveredWords: Record<Delivered, string> = {
	replied: "Answered; it continues with your reply.",
	steered: "Delivered; it reads it after its current tool call.",
	resumed: "It had finished; it resumed with its context to handle this.",
	queued: "It waits in line to run; it reads this when its run starts.",
	inbox: "It had finished; this waits for its next run.",
	main: "Delivered to main.",
};

const userWords: Record<Delivered, string> = {
	replied: "Answered its question.",
	steered: "Delivered after its current step.",
	resumed: "It resumed to handle your message.",
	queued: "It waits in line to run; it reads this when its run starts.",
	inbox: "It waits in its inbox for its next run.",
	main: "Delivered.",
};

/** What the inspector tells the user about a message they sent a child; a paused child's notice says why it did not resume. */
export function userSendWords(result: Extract<SendResult, { ok: true }>): string {
	const words = userWords[result.delivered];
	return result.notice ? `${words} ${result.notice}` : words;
}

export function mainMessageTool(tc: ToolContext): ToolDefinition {
	return {
		name: "message",
		label: "Message",
		description: mainMessageDescription(),
		promptSnippet: MESSAGE_SNIPPET,
		parameters: messageParams,
		async execute(_id, raw) {
			const params = raw as MessageInput;
			const check = messageCheck(tc, MAIN, params);
			const result = await tc.team.send(MAIN, params.to, params.text, { expectReply: params.expectReply === true, ...(check ? { check } : {}) });
			if (!result.ok) throw new Error(result.error);
			const tail = params.expectReply && result.delivered !== "replied" ? " Its answer will wake you." : "";
			return withRoster(text(`${deliveredWords[result.delivered]}${tail}${result.notice ? `\n${result.notice}` : ""}`, { to: params.to, delivered: result.delivered, ...(result.notice ? { notice: result.notice } : {}) }), tc.team);
		},
	} as ToolDefinition;
}

/** Stops a subagent `self` started (or one under it); main can stop any. */
export function stopTool(tc: Pick<ToolContext, "team">, self: string): ToolDefinition {
	return {
		name: "stop_subagent",
		label: "Stop subagent",
		description: stopDescription(self !== MAIN),
		promptSnippet: STOP_SNIPPET,
		parameters: stopParams,
		async execute(_id, raw) {
			const result = await stopFor(tc.team, self, (raw as { name: string }).name);
			return self === MAIN ? withRoster(result, tc.team) : result;
		},
	} as ToolDefinition;
}

/**
 * Main's tools while this Pi can't serve the session (most often another
 * parent holds its lease): each call says why, so the agent tells the user instead of
 * finding some other way to run Pi. `why` is read at each call.
 */
export function blockedTools(why: () => string): ToolDefinition[] {
	const blocked = (name: string, label: string, parameters: object, promptSnippet: string, does: string) => ({
		name, label, parameters, promptSnippet,
		description: `${does} Not available now: this Pi could not open this session's subagents, most often because another Pi process owns them. A call says why and how to fix it.`,
		async execute() { throw new Error(`${why()} Do not start Pi from bash or in another way to get around this. Tell the user.`); },
	}) as ToolDefinition;
	return [
		blocked("subagent", "Subagent", subagentParams, SPAWN_SNIPPET, "Starts a background subagent."),
		blocked("message", "Message", messageParams, MESSAGE_SNIPPET, "Messages a subagent."),
		blocked("stop_subagent", "Stop subagent", stopParams, STOP_SNIPPET, "Stops a subagent."),
	];
}

async function stopFor(team: HostTeam, self: string, name: string): Promise<Result> {
	if (name === EVERYONE) return stopAll(team, self);
	const record = team.get(name);
	if (!record) throw new Error(`No agent named ${name}.`);
	if (!team.under(name, self)) throw new Error(`${name} is not one of your subagents; you can stop only agents you started.`);
	const stopped = await team.stop(name, { by: self });
	if (!stopped) return text(`${name} had already ${record.state === "idle" ? "finished" : record.state}; nothing to stop.`, { name, state: record.state });
	const next = neverStarted(stopped) ? "" : "\n\nMessage it to resume it with its context.";
	return text(`Stopped ${name}. ${reportText(stopped, Date.now())}${next}`, { name, state: stopped.state, ...(stopped.sessionFile ? { sessionFile: stopped.sessionFile } : {}) });
}

/** Main's own results end with its team as it is now (status.ts), so it needs no turn to ask. */
function withRoster(result: Result, team: HostTeam): Result {
	const [first, ...rest] = result.content;
	return { ...result, content: [{ type: "text", text: `${first?.text ?? ""}\n\n${teamNow(team.list(), Date.now())}` }, ...rest] };
}

async function stopAll(team: HostTeam, self: string): Promise<Result> {
	const mine = team.list().filter((record) => record.parent === self && (LIVE_STATES.has(record.state) || record.state === "interrupted"));
	if (mine.length === 0) return text("No subagents of yours are running.", { stopped: [] });
	const stopped: string[] = [];
	for (const record of stopOrder(mine)) if (await team.stop(record.name, { by: self })) stopped.push(record.name);
	return text(`Stopped ${stopped.length} ${stopped.length === 1 ? "subagent" : "subagents"}: ${stopped.join(", ")}. Their last messages are in their sessions; no reports follow${stopped.some((name) => team.get(name)?.panel !== undefined) ? ", but a panel whose members all ended sends its message" : ""}.`, { stopped });
}

const clockParams = Type.Object({}, { additionalProperties: false });

/**
 * Every child's way to read the time: a read-only child has no shell for
 * `date -u`, and only the team knows the work minutes, which stop while the
 * run waits.
 */
export function childClockTool(tc: Pick<ToolContext, "team" | "now">, self: string): ToolDefinition {
	return {
		name: CLOCK_TOOL,
		label: "Clock",
		description: "The time now in UTC, and, when your run has a time budget, the work minutes used and left and when the budget ends if you do not wait. Use it before any decision about time; do not estimate the time from the work you did.",
		promptSnippet: "Read the time now and your run's time budget",
		parameters: clockParams,
		async execute() {
			const clock = tc.team.budgetClock?.(self);
			const now = tc.now();
			return text(clockText({ now, ...(clock ? { clock } : {}) }), { now: new Date(now).toISOString(), ...(clock ? { usedMs: clock.usedMs, minutes: clock.minutes } : {}) });
		},
	} as ToolDefinition;
}

export function childMessageTool(tc: ToolContext, self: string, options?: { canSetCheck?: boolean }): ToolDefinition {
	const canSetCheck = options?.canSetCheck ?? runsBash(tc, self);
	return {
		name: "message",
		label: "Message",
		description: childMessageDescription(tc.replyTimeoutMs),
		parameters: canSetCheck ? messageParams : plainMessageParams,
		async execute(_id, raw, signal) {
			const params = raw as MessageInput;
			const check = messageCheck(tc, self, params);
			const result = await tc.team.send(self, params.to, params.text, { expectReply: params.expectReply === true, ...(signal ? { signal } : {}), ...(check ? { check } : {}) });
			if (!result.ok) throw new Error(result.error);
			const roster = rosterText(self, tc.team.list().map((r) => ({ name: r.name, task: r.task, state: r.state, model: r.model })));
			const head = result.reply !== undefined ? `Reply from ${params.to}:\n${result.reply}` : deliveredWords[result.delivered];
			const tail = params.expectReply && result.reply === undefined ? " Its answer will arrive as a message; keep working." : "";
			return text(`${head}${tail}${result.notice ? `\n${result.notice}` : ""}\n\nTeam now:\n${roster}`, { to: params.to, delivered: result.delivered });
		},
	} as ToolDefinition;
}
