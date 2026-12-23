/**
 * A swarm call's key (M3): where the script made it (its seq) and a hash of
 * what it asked for. A resumed run answers a call from its journal only when
 * both match (replay.ts).
 *
 * The seq comes from the script's process (worker-source.ts): the call's
 * count inside its parallel() or pipeline() task, after the task's path, for
 * example "3.0/2" for the second call of the first task of the third call.
 * Workers that end in another order so leave every seq as it was.
 */
import { createHash } from "node:crypto";

export interface CallKey {
	readonly seq: string;
	readonly hash: string;
}

/** The longest seq the script's process sends; deeper calls get none and always run live. */
export const MAX_SEQ_CHARS = 400;
const SEQ = /^(?:\d+\.\d+\/)*\d+$/;

/** The seq a script's call names, when it has the shape the process writes; anything else counts as none. */
export function scriptSeq(value: unknown): string | undefined {
	return typeof value === "string" && value.length <= MAX_SEQ_CHARS && SEQ.test(value) ? value : undefined;
}

/** Voter `index` (from 1) of the vote() call at `seq`. */
export const voterSeq = (seq: string, index: number): string => `${seq}:${index}`;

const isPlain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** JSON with each object's keys in order, so the same data always gives the same text. */
export function canonicalJson(value: unknown): string {
	return JSON.stringify(value, (_key, item: unknown) => (isPlain(item) ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item)) ?? "null";
}

/** What a call asks for: its prompt, its options as the script gave them, the model they resolved to, and whether the script asked for the web in so many words. */
export function callHash(prompt: string, options: Record<string, unknown>, model: string, web: boolean): string {
	return createHash("sha256").update(canonicalJson({ prompt, options, model, web })).digest("hex").slice(0, 32);
}
