/**
 * The swarm tool's row. The tool returns at once with the run's id and plan
 * (details: { id, plan }); the run goes on, so the row reads the live run
 * through `runOf` (the swarm registry's get) on every frame, and its band
 * runs and times with the run, not with the call. swarm-view.ts draws it.
 */
import type { SwarmRunSpend } from "../status-plus-swarm.ts";
import { foreignSpec, type ForeignTool } from "./foreign.ts";
import { BODY_INDENT } from "./row.ts";
import type { Widths } from "../swarm/speed.ts";
import { flat, isLive, swarmLead, swarmLines, swarmTitle, type SwarmRunView } from "./swarm-view.ts";
import type { ToolSpec, View } from "./tool.ts";

export interface SwarmSource {
	/** The live or ended run with this id (SwarmRegistry.get). */
	runOf(id: string): SwarmRunView | undefined;
	/** Output tokens a second now (the swarm band's RunRates.rate()). */
	rateOf?(id: string): number;
	/** The most room its speed and live count have taken (RunRates.widths()); a swarm of an earlier version gives none. */
	widthsOf?(id: string): Widths | undefined;
	/** Every run this process started, for the footer's totals. */
	runs?(): readonly SwarmRunSpend[];
}

const runIdOf = (view: View): string | undefined => {
	const action = (view.context.args as { action?: unknown } | undefined)?.action;
	if (action === "stop" || action === "status") return undefined;
	const details = view.result?.details as { id?: unknown; stopped?: unknown } | undefined;
	if (details?.stopped !== undefined) return undefined;
	return typeof details?.id === "string" ? details.id : undefined;
};

export function swarmSpec(tool: ForeignTool, source: SwarmSource): ToolSpec {
	const fallback = foreignSpec(tool);
	const runOf = (view: View) => { const id = runIdOf(view); return id === undefined ? undefined : source.runOf(id); };
	return {
		...fallback,
		label: (view) => { const name = runOf(view)?.name; const clean = name ? flat(name) : ""; return clean ? `swarm ${clean}` : "swarm"; },
		title: (view, width) => { const run = runOf(view); return run ? swarmTitle(run) : fallback.title(view, width); },
		lead: (view) => { const run = runOf(view); return run ? swarmLead(run, source.rateOf?.(run.id) ?? 0, source.widthsOf?.(run.id)) : []; },
		ownClock: (view) => { const run = runOf(view); return run ? { elapsedMs: Math.max(0, (run.endedAt ?? view.now) - run.startedAt), live: isLive(run) } : undefined; },
		// A run that failed keeps its figures in the rail: the lead ends with the word.
		failure: (view) => { const run = runOf(view); return run ? swarmLead(run, 0) : undefined; },
		outcome: (view) => { const run = runOf(view); return !run || isLive(run) ? undefined : run.state === "failed" ? "fail" : run.state === "stopped" ? "aborted" : "ok"; },
		moving: (view) => { const run = runOf(view); return run !== undefined && isLive(run); },
		below: (view, width) => { const run = runOf(view); return run ? swarmLines(view.theme, run, { width, indent: BODY_INDENT, now: view.now, motion: view.kit.motion(), expanded: view.context.expanded }) : []; },
		body: (view, width) => (runOf(view) ? [] : fallback.body(view, width)),
	};
}
