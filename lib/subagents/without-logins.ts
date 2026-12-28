/**
 * Marks the tool calls of a child that goes without the user's logins
 * (secrets.ts), so that a program in this process that would add one, such as
 * Pull Link's GitHub adapter with `GITHUB_TOKEN`, leaves it out. The child
 * runs in main's process and shares its environment, so the variable can't be
 * taken away. The mark covers a call and all that it starts, and no call
 * beside it. It is global because each extension gets its own copy of this
 * module.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const SLOT = Symbol.for("pi-extras.without-logins.v1");

function mark(): AsyncLocalStorage<true> {
	const shared = globalThis as { [SLOT]?: AsyncLocalStorage<true> };
	shared[SLOT] ??= new AsyncLocalStorage<true>();
	return shared[SLOT];
}

/** Runs `call` without the user's logins. */
export const withoutLogins = <T>(call: () => T): T => mark().run(true, call);

/** Whether the code that asks runs in such a call. */
export const goesWithoutLogins = (): boolean => mark().getStore() === true;
