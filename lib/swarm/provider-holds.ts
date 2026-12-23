/**
 * A provider that turns a run's agents away: its plan is used up, or it is
 * overloaded or down. One refusal says little, so only a few in a row, with
 * no reply to any agent between them, hold the provider: its agents wait in
 * line and one of them tries again now and then. The first reply lets all of
 * them go on. Agents on other providers never wait for it.
 */

/** Refusals in a row, with no reply between them, that hold a provider. */
export const REFUSALS = 3;
/** The first try comes after this long, and each later one waits this much longer than the one before. */
export const TRY_MS = 60_000;
/** Tries while a provider is held. When the last one is refused too, the provider is given up for the run. */
export const TRIES = 4;

interface Hold { readonly tries: number; readonly nextTry: number; readonly trying?: number | undefined }
interface State {
	readonly inRow: number;
	/** The agents it refused since its last reply. */
	readonly by: ReadonlySet<number>;
	readonly answers: number;
	readonly why: string;
	readonly hold?: Hold | undefined;
	readonly out?: boolean;
}

export interface Refusing {
	readonly provider: string;
	/** Its own words for it, from the last refusal. */
	readonly why: string;
	/** `held`: its agents wait for `nextTry`; `trying`: one agent tries now; `out`: given up. */
	readonly state: "held" | "trying" | "out";
	readonly nextTry?: number;
}

const FRESH: State = { inRow: 0, by: new Set(), answers: 0, why: "" };

export class ProviderHolds {
	private readonly states = new Map<string, State>();
	/** The run's end: a try after it can't come. */
	private readonly deadline: number;

	constructor(deadline: number) {
		this.deadline = deadline;
	}

	private of(provider: string): State {
		return this.states.get(provider) ?? FRESH;
	}

	/** What keeps an agent on `provider` from starting now: a wait, or why it never will. */
	keeps(provider: string, now: number): { readonly wait: true } | { readonly refuse: string } | undefined {
		const { hold, out, why } = this.of(provider);
		if (out) return { refuse: `${provider} kept turning agents away: ${why}` };
		return hold && (hold.trying !== undefined || now < hold.nextTry) ? { wait: true } : undefined;
	}

	/** Job `id` started on `provider`: while the provider is held, it is the one that tries. */
	started(provider: string, id: number): void {
		const state = this.of(provider);
		if (state.hold) this.states.set(provider, { ...state, hold: { ...state.hold, trying: id } });
	}

	/** Job `id` ended, however it did: the next one may try. */
	ended(provider: string, id: number): void {
		const state = this.of(provider);
		if (state.hold?.trying === id) this.states.set(provider, { ...state, hold: { ...state.hold, trying: undefined } });
	}

	/** An agent on `provider` got a reply; returns whether that ends a hold. */
	answered(provider: string): boolean {
		const state = this.of(provider);
		this.states.set(provider, { ...FRESH, answers: state.answers + 1 });
		return state.hold !== undefined || state.out === true;
	}

	/** Replies that agents on `provider` got so far. */
	answers(provider: string): number {
		return this.of(provider).answers;
	}

	/** Whether `provider` refused nobody but `agent` since its last reply. */
	onlyRefuses(provider: string, agent: number): boolean {
		return [...this.of(provider).by].every((refused) => refused === agent);
	}

	/** Ends a hold that was one agent's own trouble. */
	release(provider: string): void {
		this.states.set(provider, { ...FRESH, answers: this.of(provider).answers });
	}

	/** `provider` turned `agent` away as `job`; `resetAt`: when it says that it has room again. */
	refused(provider: string, { job, agent }: { readonly job: number; readonly agent: number }, why: string, now: number, resetAt?: number): void {
		const last = this.of(provider);
		const { hold } = last;
		if (last.out) return;
		const state = { ...last, why, by: new Set([...last.by, agent]) };
		if (!hold) {
			const inRow = state.inRow + 1;
			this.states.set(provider, inRow < REFUSALS ? { ...state, inRow } : this.waits({ ...state, inRow }, { tries: 0, nextTry: now + TRY_MS }, resetAt));
			return;
		}
		// An agent that started before the hold uses up no try.
		if (hold.trying !== job) { this.states.set(provider, state); return; }
		const tries = hold.tries + 1;
		this.states.set(provider, this.waits(state, { tries, nextTry: now + (tries + 1) * TRY_MS }, resetAt));
	}

	/** Held until its next try, which waits for a reset time that the provider names; given up when none is left before the run's end. */
	private waits(state: State, hold: Hold, resetAt: number | undefined): State {
		const nextTry = Math.max(hold.nextTry, resetAt ?? 0);
		const late = nextTry >= this.deadline || hold.tries >= TRIES;
		return late ? { ...state, hold: undefined, out: true } : { ...state, hold: { ...hold, nextTry } };
	}

	/** The providers that hold agents back now, or were given up. */
	refusing(): Refusing[] {
		return [...this.states].flatMap(([provider, { hold, out, why }]): Refusing[] => {
			if (out) return [{ provider, why, state: "out" }];
			return hold ? [{ provider, why, state: hold.trying === undefined ? "held" : "trying", nextTry: hold.nextTry }] : [];
		});
	}
}
