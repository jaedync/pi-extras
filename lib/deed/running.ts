/**
 * What the calls that run now do. The row under a folded line has room for
 * all of it (`runningParts`); the status line says it in the present, in a
 * few words (`runningPhrase`): "reading a.ts, b.ts", "running the tests
 * (2 of 3)", "waiting for reviewer".
 */
import { visibleWidth } from "@earendil-works/pi-tui";
import { cutLine } from "../tool-display/thought-words.ts";
import { ownName } from "../tool-phrase.ts";
import { callDeeds } from "./call.ts";
import { brief, isBare, phrases, tidy, type Deed } from "./deed.ts";
import { shellDeeds } from "./shell.ts";

export interface RunningCall {
	readonly name: string;
	readonly args?: unknown;
	/** It only waits for another agent. */
	readonly blocking: boolean;
	/** A call of its own has run, as in a script. */
	readonly nested?: boolean;
	/** The step of its command that runs now, since `since`; `follows`: one before it was named. */
	readonly step?: { readonly command: string; readonly at: number; readonly of: number; readonly since: number; readonly follows?: boolean };
}

/** A step that is over sooner is not worth a line of its own, unless it comes after one that had it. */
const STEP_MS = 1_000;
/** Columns the status line has for it. */
const STATUS_MAX = 60;

const textOf = (args: unknown, key: string): string | undefined => {
	const value = (args as Record<string, unknown> | null | undefined)?.[key];
	return typeof value === "string" && value.trim() ? brief(value) : undefined;
};

/** Its step is named in place of the whole command. */
export const stepShows = ({ step }: RunningCall, now: number): boolean => step !== undefined && step.of > 1 && (step.follows === true || now - step.since >= STEP_MS);

function stepDeeds(call: RunningCall, now: number): readonly Deed[] {
	const { step } = call;
	if (!step || !stepShows(call, now)) return [];
	const deeds = tidy(shellDeeds(step.command));
	const last = deeds.at(-1);
	const place = `${step.at} of ${step.of}`;
	if (last && !isBare(deeds)) return [...deeds.slice(0, -1), { ...last, note: `(${place})` }];
	// After a step that was named, the whole command would name steps that are over.
	return step.follows ? [{ verb: "run", things: [`step ${place}`] }] : [];
}

function deedsOf(call: RunningCall, now: number): readonly Deed[] {
	if (call.blocking) return [{ verb: "wait for", things: [textOf(call.args, "to") ?? textOf(call.args, "name") ?? "another agent"] }];
	if (call.nested) return [];
	const step = stepDeeds(call, now);
	return step.length > 0 ? step : callDeeds(call.name, call.args);
}

/** What the calls do, a phrase for each step; none when that is no more than their names say. */
export function runningParts(calls: readonly RunningCall[], now: number): readonly string[] {
	const deeds = calls.flatMap((call) => deedsOf(call, now));
	return isBare(deeds) ? [] : phrases(deeds);
}

/** The same, down to a plain `run a command`; none for a script whose own calls ended, as the last of them says more. */
export const runningNames = (calls: readonly RunningCall[], now: number): readonly string[] => phrases(calls.flatMap((call) => deedsOf(call, now)));

/** `running bash`; a script is one before its first call and between two of them too. */
const named = (call: RunningCall | undefined): string => (call?.nested || call?.name === "codemode" ? "running a script" : `running ${ownName(call?.name ?? "") || "tool"}`);

/** The same for the status line, which puts its own mark at the end. */
export function runningPhrase(calls: readonly RunningCall[], now: number): string {
	const each = calls.map((call) => deedsOf(call, now));
	const deeds = tidy(each.flat());
	if (isBare(deeds)) return calls.length > 1 ? `running ${calls.length} tools` : named(calls[0]);
	if (calls.length > 1 && deeds.length > 1) return `running ${calls.length} tools`;
	const [first = "", ...others] = phrases(deeds, "now");
	// Whole phrases, as many as there is room for.
	const said = others.reduce<{ readonly text: string; readonly full: boolean }>(({ text, full }, phrase) => {
		const longer = `${text}, ${phrase}`;
		return full || visibleWidth(longer) > STATUS_MAX ? { text, full: true } : { text: longer, full };
	}, { text: first, full: false }).text;
	return (visibleWidth(said) <= STATUS_MAX ? said : cutLine(said, STATUS_MAX)).replace(/…$/, "");
}
