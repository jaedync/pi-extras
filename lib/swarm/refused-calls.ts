/**
 * Calls of a script that can't run, such as one with an unknown option. No
 * agent starts for them and the script gets null, so a run can look healthy
 * while a part of its work never began. Main hears of each mistake once.
 */
import { oneLine } from "./text.ts";

/** Refused calls are gathered this long, since a script makes a list of them at once. */
export const REFUSED_MS = 1_000;
const MAX_TOLD = 5, MAX_ERROR_CHARS = 400;

export interface RefusedSummary {
	readonly error: string;
	readonly count: number;
}

export class RefusedCalls {
	private readonly id: string;
	private counts: ReadonlyMap<string, number> = new Map();
	private all: ReadonlyMap<string, number> = new Map();
	private told: ReadonlySet<string> = new Set();

	constructor(id: string) {
		this.id = id;
	}

	/** Counts one; whether main does not know of this mistake yet. */
	add(error: string): boolean {
		const why = oneLine(error).slice(0, MAX_ERROR_CHARS);
		if (this.all.has(why) || this.all.size < MAX_TOLD) this.all = new Map([...this.all, [why, (this.all.get(why) ?? 0) + 1]]);
		if (this.told.has(why) || (this.told.size >= MAX_TOLD && !this.counts.has(why))) return false;
		this.counts = new Map([...this.counts, [why, (this.counts.get(why) ?? 0) + 1]]);
		return true;
	}

	/** The note for main about the mistakes it was not told of, or undefined when there are none. */
	note(): string | undefined {
		const room = Math.max(0, MAX_TOLD - this.told.size);
		const fresh = [...this.counts].slice(0, room);
		this.counts = new Map();
		if (fresh.length === 0) return undefined;
		this.told = new Set([...this.told, ...fresh.map(([why]) => why)]);
		return [
			`Swarm ${this.id}: its script made calls that can't run, so no agent started for them and the script got null:`,
			...fresh.map(([why, count]) => `- ${count} ${count === 1 ? "call" : "calls"}: ${why}`),
			"The rest of the run goes on. If the work needs these calls, stop the run, then use action resume with this id and the corrected script: finished agents give their saved results.",
		].join("\n");
	}

	/** All distinct refused calls counted across the run (up to MAX_TOLD), for the final report. */
	summary(): readonly RefusedSummary[] {
		return [...this.all].map(([error, count]) => ({ error, count }));
	}
}
