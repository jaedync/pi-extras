/**
 * The tool calls a run has open, for the phase spinner: which of them do the
 * work now, and what they do in a few words. An answer is kept until a call
 * starts, ends or goes on, as the screen asks for it at every frame.
 */
import { isBlockingPeer } from "../band/glyph.ts";
import type { ChainStepNote } from "../chain/run.ts";
import { callDeeds } from "./call.ts";
import { isBare, phrases } from "./deed.ts";
import { runningNames, runningParts, runningPhrase, stepShows, type RunningCall } from "./running.ts";

type OpenCall = RunningCall & { readonly parent?: string };

/** `make`, answered from memory while it is asked the same. */
function remembered<Key extends readonly unknown[], Answer>(make: (...key: Key) => Answer): (...key: Key) => Answer {
	let last: { readonly key: Key; readonly answer: Answer } | undefined;
	return (...key) => {
		if (!last || last.key.some((part, index) => part !== key[index])) last = { key, answer: make(...key) };
		return last.answer;
	};
}

function isStep(value: unknown): value is ChainStepNote {
	const note = (value ?? {}) as Partial<ChainStepNote>;
	return typeof note.toolCallId === "string" && typeof note.command === "string" && typeof note.at === "number" && typeof note.of === "number";
}

export class LiveCalls {
	private calls: ReadonlyMap<string, OpenCall> = new Map();
	private readonly partsOf = remembered((_calls: unknown, _steps: number) => runningParts(this.working(), this.at));
	private readonly namesOf = remembered((_calls: unknown, _steps: number) => runningNames(this.working(), this.at));
	private readonly phraseOf = remembered((_calls: unknown, _steps: number) => runningPhrase(this.working(), this.at));
	private readonly writtenOf = remembered((name: string | undefined, args: unknown, whole: boolean, _chars: number): readonly string[] => {
		const deeds = callDeeds(name, args, { open: !whole });
		return isBare(deeds) ? [] : phrases(deeds);
	});
	/** When the screen last asked. */
	private at = 0;

	get size(): number {
		return this.calls.size;
	}

	has(id: string): boolean {
		return this.calls.has(id);
	}

	start(id: string, name: string, args: unknown, parent?: string): void {
		const next = new Map(this.calls);
		const outer = parent === undefined ? undefined : next.get(parent);
		if (outer && parent !== undefined) next.set(parent, { ...outer, nested: true });
		this.calls = next.set(id, { name, args, blocking: isBlockingPeer(name, args), ...(parent === undefined ? {} : { parent }) });
	}

	end(id: string): void {
		this.calls = new Map([...this.calls].filter(([other]) => other !== id));
	}

	clear(): void {
		this.calls = new Map();
	}

	/** A step of a chained command started (CHAIN_STEP_EVENT). */
	step(note: unknown, now: number): void {
		if (!isStep(note)) return;
		const call = this.calls.get(note.toolCallId);
		if (call) this.calls = new Map(this.calls).set(note.toolCallId, { ...call, step: { command: note.command, at: note.at, of: note.of, since: now, follows: stepShows(call, now) } });
	}

	/** The calls that have none of their own open. */
	leaves(): ReadonlyArray<readonly [string, RunningCall]> {
		const parents = new Set([...this.calls.values()].map((call) => call.parent));
		return [...this.calls].filter(([id]) => !parents.has(id));
	}

	/** All there is to do is wait for another agent. */
	waits(): boolean {
		const calls = this.working();
		return calls.length > 0 && calls.every((call) => call.blocking);
	}

	/** What the calls that run do, a phrase for each step; none when they say nothing. */
	parts(now: number): readonly string[] {
		this.at = now;
		return this.partsOf(this.calls, this.stepsShown(now));
	}

	/** The same for calls that say nothing of themselves too: `run a command`. */
	names(now: number): readonly string[] {
		this.at = now;
		return this.namesOf(this.calls, this.stepsShown(now));
	}

	/** The same in the present and in a few words, for the status line. */
	phrase(now: number): string {
		this.at = now;
		return this.phraseOf(this.calls, this.stepsShown(now));
	}

	/** What the call that is written does so far; `chars` grows with its arguments, `whole`: all of them are there. */
	written(name: string | undefined, args: unknown, whole: boolean, chars: number): readonly string[] {
		return this.writtenOf(name, args, whole, chars);
	}

	private working(): RunningCall[] {
		return this.leaves().map(([, call]) => call);
	}

	private stepsShown(now: number): number {
		return [...this.calls.values()].filter((call) => stepShows(call, now)).length;
	}
}
