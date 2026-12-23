/**
 * Models that turn a run's agents away for a while: a plan is used up, or a
 * provider limits requests, is overloaded or is down. A refused agent asks
 * again after a wait that grows, or at the reset time that the provider
 * names. Several agents refused in a row, with no reply to any of them
 * between, hold their model: its agents wait in line and one of them tries
 * now and then. The first reply lets all of them go on. Agents on other
 * models never wait for it, since a limit can be one model's own.
 */

/** An agent's waits after each refusal in a row. Refused once more after the last, it fails: about ten minutes in all. */
export const WAITS_MS: readonly number[] = [15_000, 60_000, 120_000, 180_000, 240_000];
/** The waits before each try of a held model. When the last try is refused too, the model is given up for the run. */
const TRIES_MS: readonly number[] = WAITS_MS.slice(1);
/** Agents refused with no reply between them that hold a model. */
export const REFUSERS = 3;
/** Refusals after which an agent fails when the trouble is its own: its model answered others since the first one, and refused nobody else. */
const TIMES_ALONE = 3;

/** An agent's refusals since its own last reply. */
interface Trouble {
	readonly times: number;
	/** When it may ask again; none while it asks. */
	readonly nextTry?: number | undefined;
	/** The model's replies and refusals before the first one. */
	readonly answers: number;
	readonly refusals: number;
}
interface Hold { readonly tries: number; readonly nextTry: number; readonly trying?: number | undefined }
interface State {
	/** Over the whole run. */
	readonly answers: number;
	readonly refusals: number;
	/** The agents it refused since its last reply. */
	readonly inRow: ReadonlySet<number>;
	readonly agents: ReadonlyMap<number, Trouble>;
	readonly why: string;
	readonly hold?: Hold | undefined;
	readonly out?: boolean;
}

export interface Refusing {
	readonly model: string;
	/** The provider's words, from the last refusal. */
	readonly why: string;
	/** `held`: agents wait for `nextTry`; `trying`: one asks now; `out`: given up. */
	readonly state: "held" | "trying" | "out";
	readonly nextTry?: number;
}

/** What a refusal means: whether the agent asks again later, and whether it made the run hold the model or give it up. */
export interface Verdict { readonly goesOn: boolean; readonly turned?: "held" | "out" }

export interface Asker { readonly job: number; readonly agent?: number | undefined }

const FRESH: State = { answers: 0, refusals: 0, inRow: new Set(), agents: new Map(), why: "" };

const without = <V>(map: ReadonlyMap<number, V>, key: number): Map<number, V> => new Map([...map].filter(([each]) => each !== key));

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
		const { hold, out, why, agents } = this.of(model);
		if (out) return { refuse: `${model} kept turning agents away: ${why}` };
		if (hold) return hold.trying !== undefined || now < hold.nextTry ? { wait: true } : undefined;
		const nextTry = agent === undefined ? undefined : agents.get(agent)?.nextTry;
		return nextTry !== undefined && now < nextTry ? { wait: true } : undefined;
	}

	/** A job started on `model`: while the model is held, it is the one that tries. */
	started(model: string, { job, agent }: Asker): void {
		const state = this.of(model);
		const trouble = agent === undefined ? undefined : state.agents.get(agent);
		if (!state.hold && !trouble) return;
		this.states.set(model, {
			...state, ...(state.hold ? { hold: { ...state.hold, trying: job } } : {}),
			...(agent !== undefined && trouble ? { agents: new Map([...state.agents, [agent, { ...trouble, nextTry: undefined }]]) } : {}),
		});
	}

	/** A job ended, however it did: the next one may try. */
	ended(model: string, job: number): void {
		const state = this.of(model);
		if (state.hold?.trying === job) this.states.set(model, { ...state, hold: { ...state.hold, trying: undefined } });
	}

	/** `agent` got a reply; returns whether that ends a hold. */
	answered(model: string, agent: number): boolean {
		const { answers, refusals, agents, hold, out } = this.of(model);
		const freed = hold !== undefined || out === true;
		this.states.set(model, { ...FRESH, answers: answers + 1, refusals, agents: freed ? new Map() : without(agents, agent) });
		return freed;
	}

	/** `agent` ended for a reason of its own, such as a stop: it waits for nothing. */
	left(model: string, agent: number): void {
		const state = this.of(model);
		if (state.agents.has(agent)) this.states.set(model, { ...state, agents: without(state.agents, agent) });
	}

	/** `model` turned `agent` away as `job`; `resetAt`: when the provider says that it has room again. */
	refused(model: string, { job, agent }: { readonly job: number; readonly agent: number }, why: string, now: number, resetAt?: number): Verdict {
		const last = this.of(model);
		const state: State = { ...last, why, refusals: last.refusals + 1, inRow: new Set([...last.inRow, agent]) };
		if (state.out) return this.put(model, state, { goesOn: false });
		if (state.hold) {
			// An agent that started before the hold uses up no try.
			if (state.hold.trying !== job) return this.put(model, state, { goesOn: true });
			return this.holds(model, state, state.hold.tries + 1, now, resetAt);
		}
		if (state.inRow.size >= REFUSERS) return this.holds(model, state, 0, now, resetAt);
		return this.waitsAlone(model, state, agent, now, resetAt);
	}

	/** Held until the next try; given up when none is left before the run's end. */
	private holds(model: string, state: State, tries: number, now: number, resetAt: number | undefined): Verdict {
		const wait = TRIES_MS[tries];
		const nextTry = wait === undefined ? undefined : Math.max(now + wait, resetAt ?? 0);
		if (nextTry === undefined || nextTry >= this.deadline) return this.put(model, { ...state, hold: undefined, out: true }, { goesOn: false, turned: "out" });
		return this.put(model, { ...state, hold: { tries, nextTry } }, { goesOn: true, ...(state.hold ? {} : { turned: "held" as const }) });
	}

	/** One agent's own wait, or its end: it was refused too often, or the next try would come after the run's end. */
	private waitsAlone(model: string, state: State, agent: number, now: number, resetAt: number | undefined): Verdict {
		const last = state.agents.get(agent) ?? { times: 0, answers: state.answers, refusals: state.refusals - 1 };
		const times = last.times + 1;
		const wait = WAITS_MS[times - 1];
		const ownTrouble = times >= TIMES_ALONE && state.answers > last.answers && state.refusals - last.refusals === times;
		const nextTry = wait === undefined || ownTrouble ? undefined : Math.max(now + wait, resetAt ?? 0);
		if (nextTry === undefined || nextTry >= this.deadline) return this.put(model, { ...state, agents: without(state.agents, agent) }, { goesOn: false });
		return this.put(model, { ...state, agents: new Map([...state.agents, [agent, { ...last, times, nextTry }]]) }, { goesOn: true });
	}

	private put(model: string, state: State, verdict: Verdict): Verdict {
		this.states.set(model, state);
		return verdict;
	}

	/** The models that keep agents waiting now, or were given up. */
	refusing(): Refusing[] {
		return [...this.states].flatMap(([model, { hold, out, why, agents }]): Refusing[] => {
			if (out) return [{ model, why, state: "out" }];
			if (hold) return [{ model, why, state: hold.trying === undefined ? "held" : "trying", nextTry: hold.nextTry }];
			const tries = [...agents.values()].flatMap(({ nextTry }) => nextTry ?? []);
			if (tries.length > 0) return [{ model, why, state: "held", nextTry: Math.min(...tries) }];
			return agents.size > 0 ? [{ model, why, state: "trying" }] : [];
		});
	}
}
