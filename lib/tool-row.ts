/**
 * How Tool Display draws a tool's rows, marked on the tool's definition. Tool
 * Display draws the rows of every tool with a header band, other extensions'
 * tools included. A mark says the rows already have one, or which of the
 * layouts for pi-extras's own tools to use.
 *
 * The key is Symbol.for, since each extension loads its own copy of this
 * module, and it lives on the definition because Pi keeps that object (or a
 * spread of it, which copies the mark) for the rows it builds.
 */
import type { SwarmSource } from "./tool-display/swarm.ts";

export const TOOL_ROW = Symbol.for("pi-extras.tool-row.v1");

// "windows-use" is for the windows_use tool of the separate pi-windows-use package.
export const ROW_KINDS = ["band", "kagi", "gov", "computer-use", "windows-use", "usage", "link", "swarm"] as const;
export type RowKind = (typeof ROW_KINDS)[number];

/** A copy of `definition` carrying the mark. */
export function markRow<T extends object>(definition: T, kind: RowKind): T {
	return { ...definition, [TOOL_ROW]: kind };
}

// Kept on globalThis under Symbol.for for the same reason as TOOL_ROW: each extension has its own copy of this module.
const DRAWN = Symbol.for("pi-extras.tool-row.drawn.v1");
type DrawnLookup = (name: string) => object | undefined;

/**
 * Tool Display shares the definitions it registered for Pi's built-in tools,
 * so a view that draws a child session's rows (the agent inspector) draws
 * them as main's transcript does. Undefined withdraws them.
 */
export function shareDrawnTools(lookup: DrawnLookup | undefined): void {
	(globalThis as Record<symbol, unknown>)[DRAWN] = lookup;
}

/** The definition main's transcript draws `name` with, when Tool Display shares one. */
export function drawnTool(name: string): object | undefined {
	const lookup = (globalThis as Record<symbol, unknown>)[DRAWN];
	try {
		return typeof lookup === "function" ? (lookup as DrawnLookup)(name) : undefined;
	} catch {
		return undefined;
	}
}

const SWARM = Symbol.for("pi-extras.tool-row.swarm.v1");

/**
 * The subagents extension shares the active swarm registry and rate tracker so
 * Tool Display draws live swarm tool rows in the transcript, and Status Plus
 * counts what the runs spend.
 */
export function shareSwarmSource(source: SwarmSource): void {
	(globalThis as Record<symbol, unknown>)[SWARM] = source;
}

/** Withdraws source only when it is still the active one (keeps a newer reload source intact). */
export function clearSwarmSource(source: SwarmSource): void {
	const holder = globalThis as Record<symbol, unknown>;
	if (holder[SWARM] === source) holder[SWARM] = undefined;
}

/** The active swarm source shared by the subagents extension, if any. */
export function swarmSource(): SwarmSource | undefined {
	const source = (globalThis as Record<symbol, unknown>)[SWARM];
	return source && typeof (source as Partial<SwarmSource>).runOf === "function" ? (source as SwarmSource) : undefined;
}

export function rowKind(definition: unknown): RowKind | undefined {
	if (!definition || typeof definition !== "object") return undefined;
	const kind = (definition as Record<symbol, unknown>)[TOOL_ROW];
	return ROW_KINDS.find((known) => known === kind);
}
