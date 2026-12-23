/**
 * Models that turn a run's agents away for a while: a plan is used up, or a
 * provider limits requests, is overloaded or is down.
 *
 * Each refusal tells how many agents the model takes at once: those still at
 * work on it. No more start then, and replies raise that number again. A
 * refused agent asks again after a wait that grows, or at the reset time that
 * the provider names. While the model gives nobody a reply after a refusal,
 * one agent at a time tries it, also past that number: one that is at work
 * may only be in a long command. When none is at work any more, the model is
 * silent. A reset that the provider names is waited for, however far away it
 * is; a model that names none is tried again and again, and the run gives it
 * up only after a silence longer than any weekly window, or than any 5-hour
 * one when its server is down (owner, 2026-12-23: no agent is cut short that
 * could still go on). Agents on other models never wait for it, since a limit
 * can be one model's own.
 */
import type { FailureKind } from "../subagents/types.ts";

/** Waits after each refusal in a row, of one agent or of a silent model; the last one repeats. */
export const WAITS_MS: readonly number[] = [15_000, 60_000, 120_000, 180_000, 240_000, 600_000, 900_000];
/** A silent model is given up at the first refused try after this long, counted from the last reset that it named; one at a limit after longer. */
export const GIVE_UP_MS = 6 * 3_600_000;
export const LIMIT_GIVE_UP_MS = 8 * 24 * 3_600_000;
/** Between tries before a reset that is far away, since a plan can be free earlier, and in a silence longer than `GIVE_UP_MS`. */
export const EARLY_MS = 3_600_000;
/** One agent alone that meets only server errors fails after this long, if others got replies since its first refusal: the trouble may be its own. */
export const ALONE_MS = 3_600_000;
const MIN_TRIES = 2;
/**
 * Once a model has shown its limit, more agents may start after this many
 * replies from each one at work, and at most once in `RAISE_MS`: many limits
 * count by the minute. With no refusal after a raise, the next ones need fewer
 * replies and grow, so one refusal by chance is soon made good.
 */
export const REPLIES_PER_RAISE = 5;
export const RAISE_MS = 60_000;
/** Refusals of one agent, while its model answers others and refuses nobody else, after which the trouble is its own. */
const TIMES_ALONE = 3;
/** Agents that ask for a model this long after its next try was due found it with none in line: what it did before says little now. */
const STALE_MS = 60_000;

const waitAfter = (refusals: number): number => WAITS_MS[Math.min(refusals, WAITS_MS.length) - 1] ?? 0;
/** When to ask after a refusal that names a reset: then, but every hour before one that is far away. */
const askAt = (resetAt: number, now: number): number => (resetAt - now > EARLY_MS + waitAfter(WAITS_MS.length) ? now + EARLY_MS : resetAt);
const isLimit = (kind: FailureKind | undefined): boolean => kind === "quota" || kind === "rate-limit";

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
/** The model gave nobody a reply since a refusal: the tries that were refused, the next one, whether one of them named a limit, and, once no agent is at work any more, how long the run waits. */
interface Quiet { readonly since: number; readonly tries: number; readonly nextTry: number; readonly trying?: Asker | undefined; readonly limit: boolean; readonly silent: boolean; readonly patience?: number }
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
	/** Replies toward the next raise, the raises since the last refusal, and when it last changed; `quick` after a silence, when each reply raises it by one. */
	readonly credit: number;
	readonly raises: number;
	readonly changedAt: number;
	readonly quick: boolean;
	readonly quiet?: Quiet | undefined;
	readonly out?: boolean;
}

export interface Refusing {
	readonly model: string;
	/** The provider's words, from the last refusal. */
	readonly why: string;
	/** `limited`: it has no room for more than those at work; `held`: all in line wait for `nextTry`; `trying`: one asks now; `out`: given up. */
	readonly state: "limited" | "held" | "trying" | "out";
	readonly nextTry?: number;
	readonly room?: number;
}

/** What a refusal means: whether the agent asks again later, whether others go before it then, and whether it made the model silent or given up. */
export interface Verdict { readonly goesOn: boolean; readonly last?: boolean; readonly turned?: "held" | "out" }

/** What a reply changes: a silence ended (`freed`), and whether agents in line may start now. */
export interface Answer { readonly freed: boolean; readonly more: boolean }

export interface Refused { readonly why: string; readonly kind?: FailureKind; readonly resetAt?: number }
export interface Asker { readonly job: number; readonly agent?: number | undefined }

const FRESH: State = { answers: 0, refusals: 0, live: new Set(), inRow: new Set(), agents: new Map(), why: "", credit: 0, raises: 0, changedAt: 0, quick: false };

const without = <V>(map: ReadonlyMap<number, V>, key: number): Map<number, V> => new Map([...map].filter(([each]) => each !== key));
const less = (set: ReadonlySet<number>, key: number): Set<number> => new Set([...set].filter((each) => each !== key));

/** The next try after a refusal: later each time that a try was refused, and at the reset time if one is named. */
function quietAfter(last: Quiet | undefined, tried: boolean, { kind, resetAt = 0 }: Pick<Refused, "kind" | "resetAt">, now: number): Quiet {
	const tries = (last?.tries ?? 0) + (tried ? 1 : 0);
	// The other refusals of one burst are no tries: they move the next one only a little.
	// A reset within the usual wait is no news about the end: a server can name "in 60 seconds" each time.
	const since = Math.max(last?.since ?? now, resetAt - now > waitAfter(WAITS_MS.length) ? resetAt : 0);
	const wait = tried ? now + (now - since > GIVE_UP_MS ? EARLY_MS : waitAfter(tries + 1)) : Math.max(now + waitAfter(1), last?.nextTry ?? 0);
	// A try under way goes on when another agent is refused: a request can take minutes to fail.
	return { since, tries, nextTry: Math.max(wait, askAt(resetAt, now)), limit: last?.limit === true || isLimit(kind), silent: last?.silent ?? false, ...(tried ? {} : { trying: last?.trying }) };
}

/** The start of a silence without the time in which nobody could try though a try was due, such as while the machine slept or no slot was free. */
const sinceTried = ({ since, nextTry }: Quiet, now: number): number => Math.max(since, Math.min(since + Math.max(0, now - nextTry), now));

/** Whether the trouble is the agent's own: a server error three times while its model answered others and refused no other agent. A limit is no agent's fault, however often one meets it. */
function isOwn(state: State, { times, answers, refusals }: Pick<Trouble, "times" | "answers" | "refusals">, kind: FailureKind | undefined): boolean {
	return kind === "overloaded" && state.answers > answers && times >= TIMES_ALONE && state.refusals - refusals === times;
}

export class ModelHolds {
	private readonly states = new Map<string, State>();
	/** The run's end, if it has a time limit: a try after it can't come. */
	private readonly deadline: number;

	constructor(deadline: number) {
		this.deadline = deadline;
	}

	private of(model: string): State {
		return this.states.get(model) ?? FRESH;
	}

	/** What keeps `agent` from asking `model` now: a wait, or why it never will. */
	keeps(model: string, agent: number | undefined, now: number): { readonly wait: true; readonly refuse?: never } | { readonly refuse: string; readonly wait?: never } | undefined {
		const { quiet, out, why, agents, live, room } = this.of(model);
		if (out) return { refuse: `${model} kept turning agents away: ${why}` };
		if (quiet) return quiet.trying !== undefined || now < quiet.nextTry ? { wait: true } : undefined;
		const trouble = agent === undefined ? undefined : agents.get(agent);
		const from = live.size === 0 ? trouble?.soonest : trouble?.nextTry;
		return (from !== undefined && now < from) || (room !== undefined && live.size >= room) ? { wait: true } : undefined;
	}

	/** A job started on `model` at `now`, where agents stand in line since `asked`: while nobody there gets a reply, it is the one that tries. */
	started(model: string, asker: Asker, asked: number, now = asked): void {
		const last = this.of(model);
		const stale = last.quiet !== undefined && asked - last.quiet.nextTry > STALE_MS;
		const state: State = stale ? { ...last, quiet: undefined, inRow: new Set(), quick: true } : last;
		const trouble = asker.agent === undefined ? undefined : state.agents.get(asker.agent);
		this.states.set(model, {
			...state, live: new Set([...state.live, asker.job]), ...(state.quiet ? { quiet: { ...state.quiet, since: sinceTried(state.quiet, now), trying: asker } } : {}),
			...(asker.agent !== undefined && trouble ? { agents: new Map([...state.agents, [asker.agent, { ...trouble, nextTry: undefined }]]) } : {}),
		});
	}

	/** A job ended, however it did: the next one may try. */
	ended(model: string, job: number): void {
		const state = this.of(model);
		this.states.set(model, { ...state, live: less(state.live, job), ...(state.quiet?.trying?.job === job ? { quiet: { ...state.quiet, trying: undefined } } : {}) });
	}

	/** `agent` got a reply. */
	answered(model: string, agent: number, now: number): Answer {
		const state = this.of(model);
		const { room, live, quiet, raises } = state;
		const freed = quiet?.silent === true || state.out === true;
		// A try that got through shows room beyond those at work, and one of those only that they are.
		const quick = freed || state.quick || (quiet?.trying !== undefined && quiet.trying.agent === agent);
		const credit = state.credit + 1;
		const raised = room !== undefined && (quick || (now - state.changedAt >= RAISE_MS && credit >= room * Math.max(1, REPLIES_PER_RAISE >> raises)));
		this.states.set(model, {
			...state, answers: state.answers + 1, inRow: new Set(), why: freed ? "" : state.why, agents: freed ? new Map() : without(state.agents, agent),
			room: raised ? Math.max(room, live.size) + (quick ? 1 : 2 ** Math.max(0, raises - 1)) : room, credit: raised ? 0 : credit, raises: raised && !quick ? raises + 1 : raises,
			quick, quiet: undefined, out: false, changedAt: raised ? now : state.changedAt,
		});
		return { freed, more: raised || quiet !== undefined };
	}

	/** How long the run waits for `model` if it names no reset, once it refused an agent and has none at work, with no reply since; else undefined. */
	patience(model: string): number | undefined {
		return this.of(model).quiet?.patience;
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
		const tried = last.quiet?.trying?.job === job;
		const state: State & { readonly quiet: Quiet } = {
			...last, live, why: refusal.why, refusals: last.refusals + 1, inRow: new Set([...last.inRow, agent]),
			room: Math.max(1, live.size), credit: 0, raises: 0, changedAt: now, quick: false, quiet: quietAfter(last.quiet, tried, refusal, now),
		};
		if (state.out) return this.put(model, { ...state, quiet: undefined }, { goesOn: false });
		return live.size === 0 ? this.silent(model, state, agent, refusal.resetAt, now) : this.limited(model, state, agent, refusal, tried, now);
	}

	/** Others are at work on the model: this agent waits on its own, unless the trouble is its own or the reset comes after the run's end. */
	private limited(model: string, state: State, agent: number, { kind, resetAt = 0 }: Refused, tried: boolean, now: number): Verdict {
		const last = state.agents.get(agent) ?? { times: 0, answers: state.answers, refusals: state.refusals - 1 };
		const times = last.times + 1;
		const soonest = Math.max(now + waitAfter(1), askAt(resetAt, now)), nextTry = Math.max(now + waitAfter(times), askAt(resetAt, now));
		if (isOwn(state, { ...last, times }, kind) || Math.max(nextTry, resetAt) >= this.deadline) {
			// Its reset, if that comes after the run's end, is no wait for the others.
			const quiet = quietAfter(this.of(model).quiet, tried, kind ? { kind } : {}, now);
			return this.put(model, { ...state, quiet, agents: without(state.agents, agent) }, { goesOn: false });
		}
		return this.put(model, { ...state, agents: new Map([...state.agents, [agent, { ...last, times, soonest, nextTry }]]) }, { goesOn: true, ...(tried ? { last: true } : {}) });
	}

	/** Nobody gets through: the next try, or the end. One agent alone does not give the model up: another one tries it at once. */
	private silent(model: string, state: State & { readonly quiet: Quiet }, agent: number, resetAt = 0, now: number): Verdict {
		const { since, tries, nextTry, silent, limit } = state.quiet;
		const alone = state.inRow.size === 1 && state.answers > (state.agents.get(agent)?.answers ?? state.answers);
		const patience = limit ? LIMIT_GIVE_UP_MS : alone ? ALONE_MS : GIVE_UP_MS;
		const quiet: Quiet = { ...state.quiet, silent: true, patience };
		const over = Math.max(nextTry, resetAt) >= this.deadline || (tries >= MIN_TRIES && now - since >= patience);
		if (!over) return this.put(model, { ...state, quiet }, { goesOn: true, last: true, ...(silent ? {} : { turned: "held" as const }) });
		if (state.inRow.size > 1) return this.put(model, { ...state, quiet: undefined, out: true }, { goesOn: false, turned: "out" });
		return this.put(model, { ...state, quiet: { ...quiet, since: Math.min(since, now), nextTry: now }, agents: without(state.agents, agent) }, { goesOn: false });
	}

	private put(model: string, state: State, verdict: Verdict): Verdict {
		this.states.set(model, state);
		return verdict;
	}

	/** The models with no room for another agent now, and those given up. */
	refusing(): Refusing[] {
		return [...this.states].flatMap(([model, { quiet, out, why, agents, live, room }]): Refusing[] => {
			if (out) return [{ model, why, state: "out" }];
			if (quiet && (quiet.silent || quiet.tries > 0)) return [{ model, why, state: quiet.trying === undefined ? "held" : "trying", nextTry: quiet.nextTry }];
			if (room === undefined) return [];
			if (live.size > 0) return agents.size > 0 || live.size >= room ? [{ model, why, state: "limited", room }] : [];
			return agents.size === 0 ? [] : [{ model, why, state: "held", nextTry: Math.min(...[...agents.values()].map(({ soonest }) => soonest)) }];
		});
	}
}
