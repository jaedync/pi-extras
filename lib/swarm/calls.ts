/**
 * One agent() or vote() call of a swarm script, before and after its worker
 * runs: the options it may pass, the worker's task text, the correction a
 * reply that missed its schema gets, and how votes count. The script's
 * options are data from a model: every key is checked, and a writer needs a
 * worktree of its own.
 */
import { agyProblem } from "../subagents/antigravity.ts";
import { checkError, mergeCheck } from "../subagents/checks.ts";
import { readOnlyShellProblem } from "../subagents/sandbox.ts";
import type { CheckSpec, CheckUpdate } from "../subagents/types.ts";
import type { SwarmConfig } from "./config.ts";
import { resolveWorkerModel, type WorkerModel } from "./models.ts";
import { checkSchema, schemaProblem } from "./schema.ts";
import { oneLine } from "./text.ts";
import type { WorkerCheck } from "./worker-check.ts";

type Schema = Record<string, unknown>;

export interface AgentPlan {
	readonly model: WorkerModel;
	readonly schema?: Schema;
	readonly label?: string;
	/** The group it belongs to, for groups that run side by side; else the run's phase. */
	readonly phase?: string;
	readonly readOnly: boolean;
	/** Bash in the sandbox (subagents/sandbox.ts): read-only, or for a writer with its worktree writable. */
	readonly shell: boolean;
	/** A writer in a git worktree of its own. */
	readonly worktree: boolean;
	/** Its most replies, when the script or the owner set a limit. */
	readonly maxTurns?: number;
	/** The call resolves to WorkerDetails in place of the reply. */
	readonly details: boolean;
	/** The message board that it shares with the run's other agents that name it (board.ts). */
	readonly board?: string;
	/** What the harness runs in a writer's worktree when it ends; its reply counts only when this passed (worker-check.ts). */
	readonly check?: CheckSpec;
}

/** What agent() resolves to with details: true; a worker that failed or was not run still gives null. */
export interface WorkerDetails {
	/** Null when its check did not pass, so that no script takes unchecked work for checked work. */
	readonly reply: unknown;
	readonly turns: number;
	/** It used tools and all its turns, so its reply may be incomplete. */
	readonly atTurnLimit: boolean;
	/** How its check ended, when its call has one. */
	readonly check?: Pick<WorkerCheck, "passed" | "exitCode" | "output">;
}

export type PlanResult = { ok: true; plan: AgentPlan } | { ok: false; error: string };

const KEYS: ReadonlySet<string> = new Set(["model", "schema", "label", "phase", "readOnly", "shell", "isolation", "maxTurns", "details", "board", "check", "fixUntilPass", "checkTimeoutMinutes"]);
export const MAX_LABEL_CHARS = 60;
/** Options of agent() alone: a voter's schema is the verdict's, it judges by itself, so it reads no teammate's opinion, and it makes nothing to check. */
const AGENT_ONLY: ReadonlySet<string> = new Set(["details", "board", "check", "fixUntilPass", "checkTimeoutMinutes"]);

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** What the call asks for, checked; an error names the option and what it takes. `noSandbox` says why no writer's shell runs here, if none does. */
export function planAgent(prompt: unknown, options: unknown, config: SwarmConfig, mainModel: string | undefined, noSandbox: () => string | undefined = readOnlyShellProblem): PlanResult {
	if (typeof prompt !== "string" || !prompt.trim()) return { ok: false, error: "agent(prompt, options): prompt must be a non-empty string." };
	if (!isRecord(options)) return { ok: false, error: "agent(prompt, options): options must be an object." };
	const unknown = Object.keys(options).find((key) => !KEYS.has(key));
	if (unknown) return { ok: false, error: `agent(): unknown option ${unknown}. Options: ${[...KEYS].join(", ")}.` };
	const model = resolveWorkerModel(options.model === undefined ? undefined : String(options.model), config, mainModel);
	if (!model.ok) return model;
	const problem = options.schema === undefined ? undefined : schemaProblem(options.schema);
	if (problem) return { ok: false, error: `agent(): ${problem}` };
	const shape = shapeOf(options, config);
	// A read-only worker's sandbox is checked at its launch.
	const { provider, ref } = model.model;
	const writes = shape.ok && !shape.plan.readOnly ? agyProblem({ provider, id: ref.slice(provider.length + 1) }, { readOnly: false, swarm: true }, () => false) : undefined;
	if (writes) return { ok: false, error: `agent(): ${writes}` };
	const unconfined = shape.ok && !shape.plan.readOnly && (shape.plan.shell || shape.plan.check) ? noSandbox() : undefined;
	if (unconfined) return { ok: false, error: `agent(): check and shell run what a writer wrote, so they need a sandbox (bwrap on Linux), and none runs here. ${unconfined} Leave them out, or run the check yourself on the worktree that the report names.` };
	return shape.ok ? { ok: true, plan: { model: model.model, ...(isRecord(options.schema) ? { schema: options.schema } : {}), ...shape.plan } } : shape;
}

type Shape = { ok: true; plan: Omit<AgentPlan, "model" | "schema"> } | { ok: false; error: string };

function shapeOf(options: Record<string, unknown>, config: SwarmConfig): Shape {
	const { label, phase, readOnly, shell, isolation, maxTurns, details, board } = options;
	if (label !== undefined && (typeof label !== "string" || label.length > MAX_LABEL_CHARS)) return { ok: false, error: `agent(): label must be a string of at most ${MAX_LABEL_CHARS} characters.` };
	if (phase !== undefined && (typeof phase !== "string" || !oneLine(phase))) return { ok: false, error: "agent(): phase must be a non-empty string: the title of the agent's group." };
	if (readOnly !== undefined && typeof readOnly !== "boolean") return { ok: false, error: "agent(): readOnly must be true or false." };
	if (shell !== undefined && typeof shell !== "boolean") return { ok: false, error: "agent(): shell must be true or false." };
	if (details !== undefined && typeof details !== "boolean") return { ok: false, error: "agent(): details must be true or false." };
	if (isolation !== undefined && isolation !== "worktree" && isolation !== "shared") return { ok: false, error: 'agent(): isolation must be "worktree" or "shared".' };
	if (maxTurns !== undefined && (typeof maxTurns !== "number" || !Number.isInteger(maxTurns) || maxTurns < 1)) return { ok: false, error: "agent(): maxTurns must be a whole number of 1 or more." };
	// The script asks posts() for it by the same text, so it is refused, never cleaned.
	if (board !== undefined && (typeof board !== "string" || !board || board.length > MAX_LABEL_CHARS || oneLine(board) !== board)) return { ok: false, error: `agent(): board must be a name of 1 to ${MAX_LABEL_CHARS} characters on one line: the message board that agents of this run share.` };
	const writer = readOnly === false;
	if (writer && isolation !== "worktree") return { ok: false, error: 'agent(): a worker that writes needs isolation: "worktree"; workers are read-only by default.' };
	const check = checkIn(options, writer);
	if (typeof check === "string") return { ok: false, error: `agent(): ${check}` };
	// The owner's swarm.maxTurns, when set, is a cap that the script can lower, never raise.
	const turns = Math.min(maxTurns ?? Number.POSITIVE_INFINITY, config.maxTurns ?? Number.POSITIVE_INFINITY);
	return { ok: true, plan: { ...(label ? { label } : {}), ...(phase === undefined ? {} : { phase }), readOnly: !writer, shell: shell === true, worktree: isolation === "worktree", ...(Number.isFinite(turns) ? { maxTurns: turns } : {}), details: details === true, ...(board === undefined ? {} : { board }), ...(check ? { check } : {}) } };
}

/** The check that the options give a writer, or what is wrong with them. */
function checkIn({ check, fixUntilPass, checkTimeoutMinutes }: Record<string, unknown>, writer: boolean): CheckSpec | string | undefined {
	if (check === undefined) return fixUntilPass === undefined && checkTimeoutMinutes === undefined ? undefined : "fixUntilPass and checkTimeoutMinutes go with check, a shell command.";
	if (!writer) return 'check is for a worker that writes: readOnly: false and isolation: "worktree".';
	const update = { command: check, fixUntilPass, timeoutMinutes: checkTimeoutMinutes } as CheckUpdate;
	return checkError(update, { readOnly: false }) ?? mergeCheck(update);
}

/** The worker's task: the prompt, and with a schema, the reply's required shape. */
export function workerTask(prompt: string, plan: Pick<AgentPlan, "schema">): string {
	if (!plan.schema) return prompt.trim();
	return `${prompt.trim()}\n\nReply with only one JSON value that matches this JSON Schema, with no other text:\n${JSON.stringify(plan.schema)}`;
}

/** What a worker whose reply missed its schema is told, once. */
export function correction(error: string): string {
	return `${error}\nReply again with only the corrected JSON value, and no other text.`;
}

export type Checked = { ok: true; value: unknown } | { ok: false; error: string };

/** The one error of resultOf that does not quote the reply. */
export const NO_REPLY = "The worker wrote no reply.";

/** The script's value for a worker's reply: the text, or with a schema, the checked JSON. */
export function resultOf(reply: string | undefined, plan: Pick<AgentPlan, "schema">): Checked {
	if (reply === undefined || !reply.trim()) return { ok: false, error: NO_REPLY };
	return plan.schema ? checkSchema(reply, plan.schema) : { ok: true, value: reply.trim() };
}

export const VERDICT_SCHEMA: Schema = {
	type: "object", required: ["verdict", "reason"], additionalProperties: false,
	properties: { verdict: { type: "boolean" }, reason: { type: "string" } },
};
/** The verdict schema when a reason had a limit: call keys keep it, so a journal from before 0.52.0 still answers its votes. */
const KEYED_VERDICT_SCHEMA: Schema = { ...VERDICT_SCHEMA, properties: { verdict: { type: "boolean" }, reason: { type: "string", maxLength: 2_000 } } };

/** The options that a call's key covers (keys.ts callHash). */
export const keyOptions = ({ phase: _heading, ...options }: Record<string, unknown>, vote: boolean): Record<string, unknown> => (vote ? { ...options, schema: KEYED_VERDICT_SCHEMA } : options);

/** A voter's task: judge the claim on its own, from its angle when it has one, and say true only when the evidence confirms it. */
export function voteTask(prompt: string, angle?: string): string {
	const from = angle === undefined ? "" : `Start from this angle: ${angle.trim()}\nYour verdict is still on the whole claim.\n\n`;
	return `${prompt.trim()}\n\n${from}Judge this on your own evidence. verdict is true only when you confirmed it; false when you found it wrong. Give the evidence in reason.`;
}

export interface Vote { readonly verdict: boolean; readonly reason: string }
export interface VoteResult {
	/** true or false by a strict majority of the votes that came back; null when none did or they tie. */
	readonly verdict: boolean | null;
	readonly votes: ReadonlyArray<Vote | null>;
	/** Voters that failed or were not run: they count as unverified, never as a refute. */
	readonly unverified: number;
}

const isVote = (value: unknown): value is Vote => isRecord(value) && typeof value.verdict === "boolean" && typeof value.reason === "string";

export function tally(results: readonly unknown[]): VoteResult {
	const votes = results.map((result) => (isVote(result) ? { verdict: result.verdict, reason: result.reason } : null));
	const counted = votes.filter((vote): vote is Vote => vote !== null);
	const yes = counted.filter((vote) => vote.verdict).length;
	const no = counted.length - yes;
	return { verdict: yes > no ? true : no > yes ? false : null, votes, unverified: votes.length - counted.length };
}

export interface VoteDeps {
	readonly config: SwarmConfig;
	readonly mainModel: string | undefined;
	/** Voter `index` (from 1): an agent() call of the run, marked as a vote. */
	readonly agent: (prompt: string, options: Record<string, unknown>, index: number) => Promise<unknown>;
	readonly log: (text: string) => void;
}

/** What one voter has of its own; the vote's options hold for the rest. */
export interface Voter { readonly angle?: string; readonly model?: string }

const VOTE_KEYS: readonly string[] = [...[...KEYS].filter((key) => key !== "schema" && !AGENT_ONLY.has(key)), "voters"];
const VOTER_KEYS: ReadonlySet<string> = new Set(["angle", "model"]);

/** One entry of voters, checked; `at` counts from 1. */
function voterOf(value: unknown, at: number): Voter {
	if (!isRecord(value)) throw new Error(`vote(): voter ${at} must be an object with angle, model or both.`);
	const unknown = Object.keys(value).find((key) => !VOTER_KEYS.has(key));
	if (unknown) throw new Error(`vote(): voter ${at} has an unknown key ${unknown}. Keys: ${[...VOTER_KEYS].join(", ")}.`);
	const { angle, model } = value;
	if (angle !== undefined && (typeof angle !== "string" || !angle.trim())) throw new Error(`vote(): voter ${at}'s angle must be a non-empty string.`);
	if (model !== undefined && typeof model !== "string") throw new Error(`vote(): voter ${at}'s model must be a string.`);
	return { ...(angle !== undefined ? { angle } : {}), ...(model !== undefined ? { model } : {}) };
}

interface Ballot { readonly task: string; readonly options: Record<string, unknown> }

/** Each voter's task and agent() options, all checked: a voter with nothing of its own asks what it asked before voters, so its journal key holds. */
function ballotsOf(n: number, prompt: string, options: Record<string, unknown>, deps: VoteDeps): Ballot[] {
	// The script's process checks n too, but Pi trusts no line from it (review M3 round 1, H1).
	if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 9) throw new Error("vote(): n must be a whole number from 1 to 9.");
	if (!isRecord(options)) throw new Error("vote(n, prompt, options): options must be an object.");
	const { label, voters = [{}], ...rest } = options;
	const alone = Object.keys(rest).find((key) => AGENT_ONLY.has(key));
	if (alone) throw new Error(`vote(): ${alone} is an option of agent() only.`);
	const unknown = Object.keys(rest).find((key) => !KEYS.has(key));
	if (unknown) throw new Error(`vote(): unknown option ${unknown}. Options: ${VOTE_KEYS.join(", ")}.`);
	if (!Array.isArray(voters) || voters.length < 1 || voters.length > n) throw new Error(`vote(): voters must be a list of 1 to ${n} objects, one for each voter in order.`);
	const own = voters.map((voter, index) => voterOf(voter, index + 1));
	const base = typeof label === "string" ? label : "vote";
	return Array.from({ length: n }, (_, index) => {
		const { angle, model } = own[index] ?? {};
		const ballot = { task: voteTask(prompt, angle), options: { ...rest, ...(model !== undefined ? { model } : {}), schema: VERDICT_SCHEMA, label: `${base} ${index + 1}/${n}`.slice(0, MAX_LABEL_CHARS) } };
		const checked = planAgent(ballot.task, ballot.options, deps.config, deps.mainModel);
		if (!checked.ok) throw new Error(checked.error.replace(/^agent\(/, "vote("));
		return ballot;
	});
}

/** vote(n, prompt, options): n voters with the verdict schema; a wrong option fails the call once, not each voter as an unverified vote. */
export async function runVote(n: number, prompt: string, options: Record<string, unknown>, deps: VoteDeps): Promise<VoteResult> {
	let ballots: Ballot[];
	try { ballots = ballotsOf(n, prompt, options, deps); } catch (error) {
		deps.log(`vote() refused: ${error instanceof Error ? error.message : String(error)}`);
		throw error;
	}
	return tally(await Promise.all(ballots.map((ballot, index) => deps.agent(ballot.task, ballot.options, index + 1)
		.then((value) => value, (error: unknown) => { deps.log(`a voter failed: ${error instanceof Error ? error.message : String(error)}`); return null; }))));
}
