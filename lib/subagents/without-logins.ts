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
import { FETCH_TOOLS } from "./fetch-address.ts";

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

/** The values of `auth` that ask for no login: what a model sends when it fills in every field. */
const asksForNone = (auth: unknown): boolean => auth === undefined || auth === null || auth === false || (typeof auth === "string" && auth.trim() === "");

/**
 * Why a child without the user's logins may not make this call, or undefined.
 * pi-web-access takes `auth` as the name of a saved login, or `true` for the
 * only one, and sends its cookies with the request. That package does not read
 * the mark above, so the call is refused before it starts. Any other value is
 * refused too, even one that it would not accept: a login can have any name,
 * "none" as well.
 */
export function loginReason(tool: string, input: unknown): string | undefined {
	if (!FETCH_TOOLS.has(tool) || typeof input !== "object" || input === null || !("auth" in input) || asksForNone(input.auth)) return undefined;
	return `This agent works without the user's logins, so ${tool} can't use one. Call it without \`auth\`, for what anyone can read, or report that the page needs a login.`;
}
