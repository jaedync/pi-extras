/**
 * One turn_end handler for all of this package's extensions that only watch.
 * Pi rebuilds the whole conversation after each turn_end handler, also after
 * one that returned nothing (earendil-works/pi#10515): with ten handlers and
 * 45,000 entries that stopped the screen for about a second at every turn.
 *
 * Each extension starts with a handler of its own. The first one that Pi calls
 * stays, and the others move in with it when Pi calls them, over Pi's event
 * bus. Only that call proves that an extension is in use: Pi also loads ones
 * that then fail or that a project's settings filter out.
 */
import type { ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";

type Watcher = (event: TurnEndEvent, ctx: ExtensionContext) => unknown;
interface Join { readonly watcher: Watcher; joined: boolean }

const JOIN_EVENT = "pi-extras:turn-end-join.v2";

/** Runs `watcher` at the end of each turn. Call it while the extension loads. A handler that returns entries or `continue` needs its own pi.on. */
export function onTurnEnd(pi: Pick<ExtensionAPI, "on"> & Partial<Pick<ExtensionAPI, "events">>, watcher: Watcher): void {
	const watchers = [watcher];
	let settled = false;
	/** Move in with the handler that stays, or be that one. */
	const settle = () => {
		settled = true;
		const join: Join = { watcher, joined: false };
		pi.events?.emit(JOIN_EVENT, join);
		if (join.joined) {
			leave();
			return;
		}
		pi.events?.on(JOIN_EVENT, (data) => {
			const other = data as Join;
			if (other.joined) return;
			other.joined = true;
			watchers.push(other.watcher);
		});
	};
	const leave = pi.on("turn_end", async (event, ctx) => {
		// Those that join during this turn end still run in their own handler.
		const now = watchers.slice();
		if (!settled) settle();
		const errors: unknown[] = [];
		for (const watch of now) {
			try {
				await watch(event, ctx);
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1) throw new AggregateError(errors, errors.map((error) => (error instanceof Error ? error.message : String(error))).join("; "));
	});
}
