/**
 * One turn_end handler for all of this package's extensions that only watch.
 * Pi rebuilds the whole conversation after each turn_end handler, also after
 * one that returned nothing (earendil-works/pi#10515): with ten handlers and
 * 45,000 entries that stopped the screen for about a second at every turn.
 *
 * The first extension to load registers the handler and answers the others on
 * Pi's event bus. Pi drops that answer when the extension fails to load and on
 * a reload, so the next one to ask becomes the first.
 */
import type { ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";

type Watcher = (event: TurnEndEvent, ctx: ExtensionContext) => unknown;
interface Join { readonly watcher: Watcher; joined: boolean }

const JOIN_EVENT = "pi-extras:turn-end-join.v1";

/** Runs `watcher` at the end of each turn. A handler that returns entries or `continue` needs its own pi.on. */
export function onTurnEnd(pi: Pick<ExtensionAPI, "on"> & Partial<Pick<ExtensionAPI, "events">>, watcher: Watcher): void {
	const join: Join = { watcher, joined: false };
	pi.events?.emit(JOIN_EVENT, join);
	if (join.joined) return;
	const watchers = [watcher];
	pi.events?.on(JOIN_EVENT, (data) => {
		const other = data as Join;
		if (other.joined) return;
		other.joined = true;
		watchers.push(other.watcher);
	});
	pi.on("turn_end", async (event, ctx) => {
		const errors: unknown[] = [];
		for (const watch of watchers) {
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
