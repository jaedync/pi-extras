/**
 * Models that turn a run's agents away for a while: a plan is used up, or a
 * provider limits requests, is overloaded or is down.
 *
 * Each refusal tells how many agents the model takes at once: those still at
 * work on it. No more start then, and replies raise that number again step by
 * step. A refused agent asks again after a wait that grows, or at the reset
 * time that the provider names. Once no agent on a model gets through, the
 * model is silent: one agent at a time tries it, and after ten minutes the
 * run gives it up. Agents on other models never wait for it, since a limit
 * can be one model's own.
 */
import type { FailureKind } from "../subagents/types.ts";

/** Waits after each refusal in a row, of one agent or of a silent model; the last one repeats. */
export const WAITS_MS: readonly number[] = [15_000, 60_000, 120_000, 180_000, 240_000];
/** A silent model is given up at the first refused try after this long, or after as many tries as there are waits. */
export const GIVE_UP_MS = 10 * 60_000;
const MIN_TRIES = 2;
/** Replies from each agent at work before one more may start, once a model has shown its limit. */
export const REPLIES_PER_RAISE = 5;
/** Refusals of one agent, while its model answers others and refuses nobody else, after which the trouble is its own. */
const TIMES_ALONE = 3;

const waitAfter = (refusals: number): number => WAITS_MS[Math.min(refusals, WAITS_MS.length) - 1] ?? 0;

/** An agent's refusals since its own last reply. */
interface Trouble {
	readonly times: number;
	/** When it may ask again, and when it may if nobody else is at work on the model; none while it asks. */
	readonly nextTry?: number | undefined;
	readonly soonest: number;
	/** The model's replies and refusals before the first one. */
	readonly answers: number;
	readonly refusals: number;
}
/** Nobody on the model gets a reply: since when, the tries that were refused, and the next one. */
interface Silence { readonly since: number; readonly tries: number; readonly nextTry: number; readonly trying?: number | undefined }
interface State {
	/** Over the whole run. */
	readonly answers: number;
	readonly refusals: number;
	readonly live: ReadonlySet<number>;
	/** The agents it refused since its last reply. */
	readonly inRow: ReadonlySet<number>;
	readonly agents: ReadonlyMap<number, Trouble>;
	readonly why: string;
	/** Agents it takes at once; unset until its first refusal. */
	readonly room?: number | undefined;
	/** Replies toward the next raise; `quick` after a silence, when each reply raises it. */
	readonly credit: number;
	readonly quick: boolean;
	readonly silence?: Silence | undefined;
	readonly out?: boolean;
}

export interface Refusing {
	readonly model: string;
	/** The provider's words, from the last refusal. */
	readonly why: string;
	/** `limited`: some agents wait while others work; `held`: all wait for `nextTry`; `trying`: one asks now; `out`: given up. */
	readonly state: "limited" | "held" | "trying" | "out";
	readonly nextTry?: number;
	readonly room?: number;
}

/** What a refusal means: whether the agent asks again later, whether others go before it then, and whether it made the model silent or given up. */
export interface Verdict { readonly goesOn: boolean; readonly last?: boolean; readonly turned?: "held" | "out" }

/** What a reply changes: a silence ended, or one more agent may start. */
export interface Answer { readonly freed: boolean; readonly more: boolean }

export interface Refused { readonly why: string; readonly kind?: FailureKind; readonly resetAt?: number }
export interface Asker { readonly job: number; readonly agent?: number | undefined }

const FRESH: State = { answers: 0, refusals: 0, live: new Set(), inRow: new Set(), agents: new Map(), why: "", credit: 0, quick: false };

const without = <V>(map: ReadonlyMap<number, V>, key: number): Map<number, V> => new Map([...map].filter(([each]) => each !== key));
const less = (set: ReadonlySet<number>, key: number): Set<number> => new Set([...set].filter((each) => each !== key));

export class ModelHolds {
	private readonly states = new Map<string, State>();
	/** The run's end: a try after it can't come. */
	private readonly deadline: number;

	constructor(deadline: number) {
		this.deadline = deadline;
	}

	private of(model: string): State {
		return this.states.get(model) ?? FRESH;
	}

	/** What keeps `agent` from asking `model` now: a wait, or why it never will. */
	keeps(model: string, agent: number | undefined, now: number): { readonly wait: true; readonly refuse?: never } | { readonly refuse: string; readonly wait?: never } | undefined {
		const { silence, out, why, agents, live, room } = this.of(model);
		if (out) return { refuse: `${model} kept turning agents away: ${why}` };
		if (silence) return silence.trying !== undefined || now < silence.nextTry ? { wait: true } : undefined;
		const trouble = agent === undefined ? undefined : agents.get(agent);
		const from = live.size === 0 ? trouble?.soonest : trouble?.nextTry;
		return (from !== undefined && now < from) || (room !== undefined && live.size >= room) ? { wait: true } : undefined;
	}

	/** A job started on `model`: while the model is silent, it is the one that tries. */
	started(model: string, { job, agent }: Asker): void {
		const state = this.of(model);
		const trouble = agent === undefined ? undefined : state.agents.get(agent);
		this.states.set(model, {
			...state, live: new Set([...state.live, job]), ...(state.silence ? { silence: { ...state.silence, trying: job } } : {}),
			...(agent !== undefined && trouble ? { agents: new Map([...state.agents, [agent, { ...trouble, nextTry: undefined }]]) } : {}),
		});
	}

	/** A job ended, however it did: the next one may try. */
	ended(model: string, job: number): void {
		const state = this.of(model);
		this.states.set(model, { ...state, live: less(state.live, job), ...(state.silence?.trying === job ? { silence: { ...state.silence, trying: undefined } } : {}) });
	}

	/** `agent` got a reply. */
	answered(model: string, agent: number): Answer {
		const state = this.of(model);
		const { room, live, silence, out } = state;
		const freed = silence !== undefined || out === true;
		const quick = freed || state.quick;
		const credit = state.credit + 1;
		const more = room !== undefined && (quick || credit >= room * REPLIES_PER_RAISE);
		this.states.set(model, {
			...state, answers: state.answers + 1, inRow: new Set(), why: freed ? "" : state.why, agents: freed ? new Map() : without(state.agents, agent),
			room: more ? Math.max(room, live.size) + 1 : room, credit: more ? 0 : credit, quick, silence: undefined, out: false,
		});
		return { freed, more };
	}

	/** `agent` ended for a reason of its own, such as a stop: it waits for nothing. */
	left(model: string, agent: number): void {
		const state = this.of(model);
		if (state.agents.has(agent)) this.states.set(model, { ...state, agents: without(state.agents, agent) });
	}

	/** `model` turned `agent` away as `job`. */
	refused(model: string, { job, agent }: { readonly job: number; readonly agent: number }, refusal: Refused, now: number): Verdict {
		const last = this.of(model);
		const live = less(last.live, job);
		const state: State = { ...last, live, why: refusal.why, refusals: last.refusals + 1, inRow: new Set([...last.inRow, agent]), room: Math.max(1, live.size), credit: 0, quick: false };
		if (state.out) return this.put(model, state, { goesOn: false });
		return live.size === 0 ? this.silent(model, state, agent, refusal, now) : this.limited(model, state, agent, refusal, now);
	}

	/** Others are at work on the model: this agent waits on its own, unless the trouble is its own or the reset comes after the run's end. */
	private limited(model: string, state: State, agent: number, { kind, resetAt = 0 }: Refused, now: number): Verdict {
		const last = state.agents.get(agent) ?? { times: 0, answers: state.answers, refusals: state.refusals - 1 };
		const times = last.times + 1;
		// A limit on requests also hits an agent that has done nothing wrong, so only a server error can be one agent's own.
		const own = kind === "overloaded" && times >= TIMES_ALONE && state.answers > last.answers && state.refusals - last.refusals === times;
		const soonest = Math.max(now + waitAfter(1), resetAt), nextTry = Math.max(now + waitAfter(times), resetAt);
		if (own || nextTry >= this.deadline) return this.put(model, { ...state, agents: without(state.agents, agent) }, { goesOn: false });
		return this.put(model, { ...state, agents: new Map([...state.agents, [agent, { ...last, times, soonest, nextTry }]]) }, { goesOn: true });
	}

	/** Nobody gets through: the next try, or the end. One agent alone does not give the model up: another one tries it at once. */
	private silent(model: string, state: State, agent: number, { resetAt = 0 }: Refused, now: number): Verdict {
		const tries = state.silence ? state.silence.tries + 1 : 0;
		const wait = now + waitAfter(tries + 1);
		const nextTry = Math.max(wait, resetAt);
		const since = resetAt > wait ? resetAt : state.silence?.since ?? now;
		const over = nextTry >= this.deadline || tries >= WAITS_MS.length || (tries >= MIN_TRIES && now - since >= GIVE_UP_MS);
		const turned = state.silence ? {} : { turned: "held" as const };
		if (!over) return this.put(model, { ...state, silence: { since, tries, nextTry } }, { goesOn: true, last: true, ...turned });
		if (state.inRow.size > 1) return this.put(model, { ...state, silence: undefined, out: true }, { goesOn: false, turned: "out" });
		return this.put(model, { ...state, silence: { since, tries, nextTry: now }, agents: without(state.agents, agent) }, { goesOn: false });
	}

	private put(model: string, state: State, verdict: Verdict): Verdict {
		this.states.set(model, state);
		return verdict;
	}

	/** The models that keep agents waiting now, or were given up. */
	refusing(): Refusing[] {
		return [...this.states].flatMap(([model, { silence, out, why, agents, live, room }]): Refusing[] => {
			if (out) return [{ model, why, state: "out" }];
			if (silence) return [{ model, why, state: silence.trying === undefined ? "held" : "trying", nextTry: silence.nextTry }];
			if (agents.size === 0 || room === undefined) return [];
			if (live.size > 0) return [{ model, why, state: "limited", room }];
			return [{ model, why, state: "held", nextTry: Math.min(...[...agents.values()].map(({ soonest }) => soonest)) }];
		});
	}
}
