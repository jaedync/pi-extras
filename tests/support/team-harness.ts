/**
 * A Team behind a fake launcher: children finish or fail only when a test says
 * so, and each child's transcript outlives its session, as a session file does.
 */
import assert from "node:assert/strict";
import { Team, type TeamOptions } from "../../lib/subagents/team.ts";
import type { AgentRecord, ChildHandle, ChildHooks, CheckRun, MainDelivery, SpawnRequest } from "../../lib/subagents/types.ts";
import type { CapturedLimit } from "../../lib/rate-limit-recovery/core.ts";

export interface Call {
	text: string;
	model: string;
	finish(result: string): void;
	/** Ends the prompt with `message` as its last reply, such as one with tool calls or one an abort cut short. */
	end(message: unknown): void;
	fail(error: Error): void;
}

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });

type HarnessOptions = Partial<TeamOptions> & {
	sessionDir?: string;
	transcripts?: Map<string, unknown[]>;
	/** A launch error for this record, as a model the runtime can't resolve gives. */
	refuse?: (record: AgentRecord) => Error | undefined;
	/** How a child runs its check; without it, its sessions can't run checks. */
	check?: (record: AgentRecord, command: string, options: { timeoutMs: number; signal: AbortSignal; id: string }) => Promise<CheckRun>;
	/** Whether an open session is current; a stale one is launched again at its next run. */
	current?: (handle: ChildHandle) => boolean;
	/** The ChatGPT plan limit each child's guard captured last (rate-limit-recovery/child.ts), by name. */
	planLimits?: Map<string, CapturedLimit>;
};

export function teamHarness(options: HarnessOptions = {}) {
	const { sessionDir = "/sessions", transcripts = new Map<string, unknown[]>(), refuse, check, current, planLimits = new Map<string, CapturedLimit>(), ...teamOptions } = options;
	const calls = new Map<string, Call[]>();
	const steered = new Map<string, string[]>();
	const hooks = new Map<string, ChildHooks>();
	const launched: Array<{ name: string; model: string }> = [];
	/** Each abort of a child's session, by name. */
	const aborts: string[] = [];
	/** Steering that reaches a child as its run ends, which takeQueued hands back. */
	const late = new Map<string, string[]>();
	const main: MainDelivery[] = [];
	const say = (name: string, message: unknown) => transcripts.set(name, [...(transcripts.get(name) ?? []), message]);
	const team = new Team({
		maxConcurrent: 4, maxDepth: 2, replyTimeoutMs: 60_000,
		deliverToMain: (delivery) => main.push(delivery),
		messagesFor: (record) => transcripts.get(record.name) ?? [],
		launcher: {
			async launch(record: AgentRecord, childHooks: ChildHooks): Promise<ChildHandle> {
				launched.push({ name: record.name, model: record.model });
				const refused = refuse?.(record);
				if (refused) throw refused;
				hooks.set(record.name, childHooks);
				return {
					sessionFile: `${sessionDir}/${record.name}.jsonl`,
					prompt: (text) => new Promise<void>((resolve, reject) => {
						// As the real guard: a plan limit belongs to one prompt of one launch (rate-limit-recovery/child.ts).
						planLimits.delete(record.name);
						say(record.name, user(text));
						calls.set(record.name, [...(calls.get(record.name) ?? []), {
							text, model: record.model, fail: reject,
							finish: (result) => {
								say(record.name, { role: "assistant", content: [{ type: "text", text: result }] });
								// As child.ts does for a final reply.
								if (record.swarmBoard !== undefined) hooks.get(record.name)?.update({ replied: true });
								resolve();
							},
							end: (message) => { say(record.name, message); resolve(); },
						}]);
					}),
					steer: (text) => steered.set(record.name, [...(steered.get(record.name) ?? []), text]),
					abort: async () => { aborts.push(record.name); },
					lastText: () => undefined,
					messages: () => transcripts.get(record.name) ?? [],
					takeQueued: () => { const queued = late.get(record.name) ?? []; late.delete(record.name); return queued; },
					dispose: async () => undefined,
					planLimit: () => planLimits.get(record.name),
					...(check ? { check: (command: string, checkOptions: { timeoutMs: number; signal: AbortSignal; id: string }) => check(record, command, checkOptions) } : {}),
				};
			},
			...(current ? { current } : {}),
		},
		...teamOptions,
	});
	const spawn = (task: string, extra: Partial<SpawnRequest> = {}) => {
		const result = team.spawn({ task, parent: "main", model: "openai-codex/gpt-6-luna", readOnly: false, fork: false, blocking: false, ...extra });
		assert.ok(result.ok, !result.ok ? result.error : "");
		return result.record.name;
	};
	const lastCall = (name: string) => calls.get(name)!.at(-1)!;
	/** The child reads the first `count` steered messages between tool calls, as Pi does. */
	const read = (name: string, count: number) => {
		const queue = steered.get(name) ?? [];
		for (const text of queue.slice(0, count)) say(name, user(text));
		steered.set(name, queue.slice(count));
		hooks.get(name)?.update({ activity: "thinking" });
	};
	return { team, calls, steered, hooks, launched, aborts, late, main, transcripts, spawn, lastCall, read, planLimits };
}
