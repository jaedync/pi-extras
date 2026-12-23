import { formatElapsed } from "../shell-jobs-widget.ts";
import type { SwarmRun } from "./run.ts";

/** A run that ends before its script is through, in the words that the band, the tool's row and /swarm share. */
interface Ending { readonly draining?: boolean }

/** While its last agents work: a drain lets them finish. */
export const endingWord = ({ draining }: Ending): string => (draining ? "finishing" : "stopping");
/** After its report. */
export const endedWord = ({ draining }: Ending): string => (draining ? "ended early" : "ended at a cap");

/** The answer to a drain. A provider's limit can hold a worker for days, which is the caller's to weigh. */
export function drainText(run: Pick<SwarmRun, "id" | "waiting">, stop: string): string {
	const waiting = run.waiting();
	const wait = waiting ? ` ${waiting.agents} of them ${waiting.agents === 1 ? "waits" : "wait"} for a provider that turns them away, next try in ${formatElapsed(waiting.nextTryIn)}. If that takes too long, ${stop} ends the run now, and its report still has what the finished agents found.` : "";
	return `Swarm ${run.id} starts no more agents. Those at work finish their tasks; then its report comes as a message.${wait}`;
}
