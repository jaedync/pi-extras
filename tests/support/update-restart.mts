/**
 * An update restart for tests with a real Pi session (reload-harness.mts): the
 * old Pi, the decision, and the Pi that the launcher starts for the session,
 * all in one process. A small extension stands for another package, which
 * sends with Pi's API and keeps nothing.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { UPDATE_ENTRY } from "../../lib/auto-update/session.ts";
import { clearRestart, markRestart } from "../../lib/restart-intent.ts";
import { type Parent, parent, scratch } from "./reload-harness.mts";

const LAUNCHER_ENV = Symbol.for("pi-extras.auto-update.launcher-env.v1");
const root = fileURLToPath(new URL("../..", import.meta.url));
const foreign = join(scratch, "foreign.ts");
writeFileSync(foreign, "export default (pi) => { globalThis.sendForeign = (content) => pi.sendMessage({ customType: 'foreign', content, display: true }, { triggerTurn: true }); };\n");
process.env.PI_EXTRAS_UPDATE_STORE = join(scratch, "store");

export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface Pi extends Parent {
	readonly file: string;
	/** Requests of main to the model. */
	requests(): number;
	/** A message of another package that wants a turn. */
	foreign(text: string): void;
	/** Auto-update decides to restart this Pi: the intent, then the entry. */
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

/** A Pi with subagents, shell jobs and auto-update; with `file`, the one that the launcher starts for that session after an update. */
export async function startPi(file?: string, main?: () => unknown): Promise<Pi> {
	// Each entry of the Pi that ended is older than this process.
	for (const ended = Date.now(); Date.now() <= ended;) await pause(1);
	clearRestart();
	delete (globalThis as Record<symbol, unknown>)[LAUNCHER_ENV];
	if (file) Object.assign(process.env, { PI_EXTRAS_RESTART_COUNT: "1", PI_EXTRAS_RESTART_TARGET: "target" });
	Object.defineProperty(performance, "timeOrigin", { value: Date.now(), configurable: true });
	let requests = 0;
	const p = await parent(root, {
		mode: "rpc", ...(file ? { sessionFile: file } : {}),
		extensions: [join(root, "extensions", "shell-jobs.ts"), join(root, "extensions", "auto-update.ts"), foreign],
		ui: { setStatus() {}, setWidget() {} },
		main: () => { requests++; return main?.(); },
	});
	const sessions = p.session.sessionManager;
	const pi: Pi = {
		...p, file: sessions.getSessionFile(),
		requests: () => requests,
		foreign: (globalThis as unknown as { sendForeign(text: string): void }).sendForeign,
		decide() {
			markRestart(sessions.getSessionFile());
			sessions.appendCustomEntry(UPDATE_ENTRY, { phase: "start", target: "target", text: "Updating" });
		},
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
