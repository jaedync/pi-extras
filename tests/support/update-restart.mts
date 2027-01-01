/**
 * An update restart for tests with a real Pi session (reload-harness.mts): the
 * Pi that decides to restart, and the Pi that the launcher starts for the
 * session after it, in one process.
 */
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { clearRestart, markRestart } from "../../lib/restart-intent.ts";
import { type Parent, parent } from "./reload-harness.mts";

const root = fileURLToPath(new URL("../..", import.meta.url));

export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface Pi extends Parent {
	readonly file: string;
	/** The context of each request of main. */
	readonly requests: readonly unknown[];
	/** Auto-update decides to restart this Pi. */
	decide(): void;
	/** Pi's own end: it stops the run, then tells the extensions. */
	quit(): Promise<void>;
}

let last: Pi | undefined;
/** Ends the Pi of a test that stopped before it did. */
export async function quitLast(): Promise<void> {
	clearRestart();
	await last?.quit();
}

/** A Pi with subagents, shell jobs and `extensions`, whose model waits for `reply`; with `file`, the next one for that session. */
export async function startPi(options: { file?: string | undefined; extensions?: readonly string[]; starting?: (session: any) => void; reply?: (context: unknown) => unknown } = {}): Promise<Pi> {
	clearRestart();
	const requests: unknown[] = [];
	const p = await parent(root, {
		mode: "rpc", ...(options.file ? { sessionFile: options.file } : {}),
		extensions: [join(root, "extensions", "shell-jobs.ts"), ...options.extensions ?? []],
		ui: { setStatus() {}, setWidget() {} }, ...(options.starting ? { starting: options.starting } : {}),
		main: (context) => { requests.push(context); return options.reply?.(context); },
	});
	const file = p.session.sessionManager.getSessionFile();
	const pi: Pi = {
		...p, file, requests,
		decide: () => markRestart(file),
		async quit() {
			if (last === pi) last = undefined;
			await p.session.abort();
			await p.close();
		},
	};
	return last = pi;
}

/** How many messages of type `type` with `text` main's session has, and how many replies it gave after the last of them. */
export function told(p: Parent, type: string, text = ""): { readonly messages: number; readonly replies: number } {
	const messages = p.session.messages as Array<{ role: string; customType?: string; stopReason?: string }>;
	const at = messages.flatMap((message, index) => (message.customType === type && JSON.stringify(message).includes(text) ? [index] : []));
	return {
		messages: at.length,
		replies: messages.slice(at.at(-1) ?? messages.length).filter((message) => message.role === "assistant" && message.stopReason === "stop").length,
	};
}
