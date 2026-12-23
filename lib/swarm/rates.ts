/**
 * How fast a swarm run writes: its output tokens a second, sampled once a
 * second for the last minute (the view's sparkline and the band's rate), and
 * each live agent's own rate over the last ten seconds (a hive cell's
 * brightness).
 */
import type { AgentEntry } from "./report.ts";
import { NO_WIDTHS, widened, type Widths } from "./speed.ts";

export const HISTORY_SECONDS = 60;
const AGENT_WINDOW_MS = 10_000;
const RATE_SECONDS = 10;
/** Seconds each sparkline value averages: a worker's tokens arrive in bursts, at the end of each reply. */
const SMOOTH_SECONDS = 5;

interface Sample { readonly at: number; readonly tokens: number }

/** The rates of a session's live runs, sampled together each second; a run that ended has none. */
export class RateBook {
	private readonly runs = new Map<string, RunRates>();

	sample(at: number, runs: Iterable<{ readonly id: string; readonly endedAt: number | undefined; readonly agents: readonly Pick<AgentEntry, "seq" | "state" | "usage">[] }>): void {
		for (const run of runs) {
			if (run.endedAt !== undefined) { this.runs.delete(run.id); continue; }
			const rates = this.runs.get(run.id) ?? new RunRates();
			rates.sample(at, run.agents);
			this.runs.set(run.id, rates);
		}
	}

	get(id: string): RunRates | undefined {
		return this.runs.get(id);
	}
}

export class RunRates {
	private last: Sample | undefined;
	private readonly perSecond: number[] = [];
	private readonly agents = new Map<number, Sample[]>();
	private room: Widths = NO_WIDTHS;

	/** One sample of the run's totals and its live agents' at `at`. */
	sample(at: number, entries: readonly Pick<AgentEntry, "seq" | "state" | "usage">[]): void {
		const tokens = entries.reduce((sum, entry) => sum + entry.usage.output, 0);
		if (this.last && at > this.last.at) {
			this.perSecond.push(Math.max(0, (tokens - this.last.tokens) / ((at - this.last.at) / 1000)));
			if (this.perSecond.length > HISTORY_SECONDS) this.perSecond.splice(0, this.perSecond.length - HISTORY_SECONDS);
		}
		this.last = { at, tokens };
		for (const entry of entries) {
			if (entry.state !== "live") { this.agents.delete(entry.seq); continue; }
			const samples = this.agents.get(entry.seq) ?? [];
			samples.push({ at, tokens: entry.usage.output });
			while (samples.length > 2 && (samples[1]?.at ?? at) <= at - AGENT_WINDOW_MS) samples.shift();
			this.agents.set(entry.seq, samples);
		}
		this.room = widened(this.room, this.rate(), entries.filter((entry) => entry.state === "live").length);
	}

	/** The most room that the run's speed and live count have taken: a line keeps it, so what comes after them stays where it is. */
	widths(): Widths {
		return this.room;
	}

	/** Tokens a second for each of the last (up to) sixty seconds, oldest first. */
	history(): readonly number[] {
		return this.perSecond;
	}

	/** The history, each second the mean of it and the seconds before it, for a sparkline that shows a trend, not each burst. */
	smoothed(): readonly number[] {
		return this.perSecond.map((_, index) => {
			const part = this.perSecond.slice(Math.max(0, index - SMOOTH_SECONDS + 1), index + 1);
			return part.reduce((sum, value) => sum + value, 0) / part.length;
		});
	}

	/** The run's rate over the last ten seconds. */
	rate(): number {
		const recent = this.perSecond.slice(-RATE_SECONDS);
		return recent.length ? recent.reduce((sum, value) => sum + value, 0) / recent.length : 0;
	}

	/** A live agent's rate over the last ten seconds. */
	agentRate(seq: number): number {
		const samples = this.agents.get(seq);
		const first = samples?.[0];
		const last = samples?.[samples.length - 1];
		if (!first || !last || last.at <= first.at) return 0;
		return Math.max(0, (last.tokens - first.tokens) / ((last.at - first.at) / 1000));
	}
}
