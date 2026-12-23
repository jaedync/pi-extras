/**
 * What a worker of a run takes, from the first few that ended, and what the
 * calls still open would take at that rate. A person and main then see early
 * how large a run gets. It is news, never a limit: the run goes on.
 */
import { formatMoney } from "../status-plus-logic.ts";
import { formatElapsed } from "../shell-jobs-widget.ts";
import type { AgentEntry } from "./report.ts";
import { percent } from "./spend.ts";

/** Fewer ended workers say too little of the next ones. */
const MIN_ENDED = 5;
/** A kind of call with fewer ended ones than this counts at the rate of all. */
const MIN_KIND = 3;

interface Use { readonly ms: number; readonly cost: number; readonly units: number }
export interface Pace {
	/** The workers it is taken from. */
	readonly ended: number;
	/** The median worker. */
	readonly one: Use;
	/** Calls that have not ended, and what they would still take in all. */
	readonly open: number;
	readonly rest: Use;
}

type Counted = Pick<AgentEntry, "state" | "model" | "vote" | "units" | "usage" | "startedAt" | "endedAt" | "replay">;

const useOf = (entry: Counted): Use => ({ ms: entry.startedAt === undefined || entry.endedAt === undefined ? 0 : entry.endedAt - entry.startedAt, cost: entry.usage?.cost ?? 0, units: entry.units ?? 0 });
const each = (of: (key: keyof Use) => number): Use => ({ ms: of("ms"), cost: of("cost"), units: of("units") });
const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

function median(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b), half = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[half] ?? 0 : ((sorted[half - 1] ?? 0) + (sorted[half] ?? 0)) / 2;
}

const mean = (uses: readonly Use[]): Use => each((key) => sum(uses.map((use) => use[key])) / uses.length);
/** A vote takes less than a search for bugs, and models differ. */
const kindOf = (entry: Counted): string => `${entry.model}\n${entry.vote}`;

export function paceOf(agents: readonly Counted[]): Pace | undefined {
	const done = agents.filter((entry) => entry.state === "done" && entry.replay !== "reused" && entry.startedAt !== undefined);
	if (done.length < MIN_ENDED) return undefined;
	const uses = done.map(useOf), all = mean(uses);
	const open = agents.filter(({ state }) => state === "queued" || state === "live");
	const kinds = new Map([...new Set(open.map(kindOf))].map((kind) => {
		const own = done.filter((entry) => kindOf(entry) === kind).map(useOf);
		return [kind, own.length >= MIN_KIND ? mean(own) : all];
	}));
	const left = open.map((entry) => { const rate = kinds.get(kindOf(entry)) ?? all, used = useOf(entry); return each((key) => Math.max(0, rate[key] - used[key])); });
	return { ended: done.length, one: each((key) => median(uses.map((use) => use[key]))), open: open.length, rest: each((key) => sum(left.map((use) => use[key]))) };
}

export interface PaceLimits {
	/** Go units in one 5-hour window. */
	readonly window?: number | undefined;
	readonly atOnce: number;
}

const window = (units: number, size: number | undefined): string | undefined => (size && units > 0 ? percent(units / size) : undefined);

function oneText({ one, ended }: Pace, size: number | undefined): string {
	const share = window(one.units, size);
	return `${formatElapsed(one.ms)}${share ? `, $${formatMoney(one.cost)} and ${share} of a 5-hour Go window` : ` and $${formatMoney(one.cost)}`} (medians of ${ended})`;
}

/** `A worker takes 12m, $0.02 and 0.5% of a 5-hour Go window (medians of 9). The 120 still to end, at that rate: …` */
export function paceText(pace: Pace | undefined, { window: size, atOnce }: PaceLimits): string | undefined {
	if (!pace) return undefined;
	const line = `A worker takes ${oneText(pace, size)}.`;
	if (pace.open === 0) return line;
	const share = window(pace.rest.units, size);
	return `${line} The ${pace.open} still to end, at that rate: $${formatMoney(pace.rest.cost)}${share ? ` and ${share} of a window` : ""} more, about ${formatElapsed(pace.rest.ms / Math.min(atOnce, pace.open))}.`;
}

/** The report's line, for the next run's plan. */
export const paceLine = (agents: readonly Counted[], size: number | undefined): string | undefined => {
	const pace = paceOf(agents);
	return pace && `A worker took ${oneText(pace, size)}.`;
};

/** How long a fan-out has to make its calls before main hears of its size: they come one by one. */
export const GROWTH_MS = 5_000;
const GROWN = 1.5, MORE = 20, AGAIN = 3;

/** Tells once when a run outgrew its plan, and again when it is three times as large as told. */
export class Growth {
	private readonly id: string;
	private readonly planned: number | undefined;
	private next: number;

	constructor(id: string, planned: number | undefined) {
		this.id = id;
		this.planned = planned;
		this.next = planned === undefined ? Number.POSITIVE_INFINITY : Math.max(planned * GROWN, planned + MORE);
	}

	/** Whether `total` agents are more than main knows of. */
	news(total: number): boolean {
		return total >= this.next;
	}

	/** The note for main, or undefined when it is no news. */
	note(total: number, pace: string | undefined): string | undefined {
		if (!this.news(total)) return undefined;
		this.next = total * AGAIN;
		return [
			`Swarm ${this.id} has grown: its script asked for ${total} agents so far, and its plan said about ${this.planned}.${pace ? ` ${pace}` : ""}`,
			"It goes on by itself, and has no limit unless one was set: do not wait or poll. Tell the user the new size. If they want less, the swarm tool with action drain starts no more agents and reports what the ones at work find; action stop ends it now.",
		].join("\n");
	}
}
