/**
 * The swarm feature in the subagents extension: the swarm tool (registered
 * once, at load), the band line, the /swarm command, and the runs, which
 * stop when the session ends. Workers are members of the session's subagent
 * team (subagents/team.ts), so the team must be open for a run to start.
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HostState } from "../subagents/contract.ts";
import { goWindow, type GoWindow, readGoWindow, windowPct } from "./allowance.ts";
import { createSwarmBand, statusText } from "./band.ts";
import { FLASH, HARD_MAX, loadSwarmConfig, type SwarmConfig } from "./config.ts";
import { approveCard } from "./gate.ts";
import { providerKind } from "./models.ts";
import { SwarmRegistry } from "./registry.ts";
import { SwarmRun } from "./run.ts";
import { LocalSlots, localSlotsDir } from "./local-slots.ts";
import { scriptIsolation } from "./sandbox.ts";
import { type SandboxLevel, sandboxLevel } from "./sandbox-level.ts";
import { type Launch, swarmTool } from "./tool.ts";
import type { ShownOverlay } from "../band/modal.ts";
import { openSwarmView, type ViewHost } from "./view.ts";

export interface SwarmAccess {
	/** The session's subagent host now, or null while it is not open. */
	readonly host: () => HostState | null;
	readonly agentDir: () => string;
	readonly warn?: (message: string) => void;
	/** Tests replace what the runs read from this machine: the config, the Go window and the usage windows. */
	readonly config?: () => SwarmConfig;
	readonly goWindow?: (config: SwarmConfig, now: number) => Promise<GoWindow>;
	readonly windowPct?: (provider: string) => number | undefined;
	readonly sandbox?: () => SandboxLevel;
	/** The machine's local slots; tests give a folder of their own. */
	readonly localSlots?: () => LocalSlots;
}

/** A run's journal sits beside main's session: `<session>.swarm-<id>.json`. */
export function journalPath(sessionFile: string | undefined, agentDir: string, id: string): string {
	return sessionFile ? `${sessionFile.replace(/\.jsonl$/, "")}.swarm-${id}.json` : join(agentDir, "swarms", "runs", `${id}.json`);
}

export const runId = (name: string, suffix = randomBytes(2).toString("hex")): string => `${name.slice(0, 24).replace(/-+$/, "")}-${suffix}`;

const goModel = (config: SwarmConfig): string => config.models.find((ref) => providerKind(ref) === "go") ?? FLASH;

export function installSwarm(pi: ExtensionAPI, access: SwarmAccess) {
	const warn = access.warn ?? console.warn;
	const registry = new SwarmRegistry(() => band.update(), warn);
	const band = createSwarmBand(registry);
	const readPct = access.windowPct ?? ((provider: string) => windowPct(provider, Date.now()));
	const readWindow = access.goWindow ?? ((config: SwarmConfig, now: number): Promise<GoWindow> => readGoWindow(access.agentDir(), config, goModel(config), now).then((window) => window, (error: unknown) => {
		warn(`swarm: could not read the OpenCode Go model list (${error instanceof Error ? error.message : String(error)}); the card uses the built-in window size.`);
		return goWindow(config, goModel(config), { plan: "go", caps: {}, now });
	}));
	const team = () => access.host()?.team ?? null;
	// One for this Pi: its claims are keyed by run, and the folder is the machine's (the owner's limit of 2 on the GPU host).
	let slots: LocalSlots | undefined;
	const localSlots = access.localSlots ?? (() => (slots ??= new LocalSlots(localSlotsDir(), HARD_MAX.local)));
	const launch = (input: Launch): string => {
		const id = runId(input.script.name);
		const journalFile = journalPath(input.sessionFile, access.agentDir(), id);
		registry.add(new SwarmRun({
			id, script: input.script, args: input.args, config: input.config, mainModel: input.mainModel, team, goWindow: input.goWindow,
			windowPct: readPct, now: Date.now, expected: input.expected, warn, localSlots: localSlots(),
			deliver: ({ record, text }) => {
				const host = access.host();
				// The run wrote its journal, report included, before this (review M4).
				if (host) host.mail.deliver({ kind: "swarm", record, text });
				else warn(`swarm ${id}: the session's subagents closed before its report reached main; it is in ${journalFile}.`);
			},
			changed: () => band.update(), journalFile,
		}));
		return id;
	};
	pi.registerTool(swarmTool({
		served: () => access.host() !== null, registry, config: access.config ?? (() => loadSwarmConfig()), goWindow: readWindow,
		sandbox: access.sandbox ?? (() => sandboxLevel(scriptIsolation())),
		windowPct: readPct, now: Date.now, approve: approveCard, launch,
	}));
	registerSwarmCommand(pi, registry, viewOpener(registry, band, team, warn));
	return {
		registry,
		attach(ctx: ExtensionContext): void {
			if (ctx.hasUI && ctx.mode === "tui") band.attach(ctx.ui);
		},
		/** Stops every run (M1: a /reload too) and gives their reports to main, before the host parks or closes. */
		async close(reason: string): Promise<void> {
			await registry.stopAll(reason === "reload" ? "Pi reloaded, and a swarm run does not survive a reload yet" : "the session ended");
			band.detach();
		},
	};
}

/**
 * /swarm: with a terminal, no words (or a run's id) open the view over the
 * terminal; without one, they print each run's status. stop and log work in
 * both.
 */
type Band = ReturnType<typeof createSwarmBand>;

/** Opens the /swarm view, once: a second /swarm while it is open does nothing. */
function viewOpener(registry: SwarmRegistry, band: Pick<Band, "rates" | "gate">, team: () => HostState["team"] | null, warn: (message: string) => void) {
	let shown: ShownOverlay | undefined;
	return (ui: ViewHost, run: string | undefined): void => {
		if (shown?.isOpen()) return;
		shown = openSwarmView(ui, {
			runs: () => registry.list(), rates: (id) => band.rates(id), gate: band.gate, ...(run ? { run } : {}),
			messages: (name) => team()?.messages(name) ?? [],
		});
		shown.closed.then(() => { shown = undefined; }, (error: unknown) => { shown = undefined; warn(`swarm: the /swarm view failed: ${error instanceof Error ? error.message : String(error)}`); });
	};
}

function registerSwarmCommand(pi: ExtensionAPI, registry: SwarmRegistry, openView: (ui: ViewHost, run: string | undefined) => void): void {
	pi.registerCommand("swarm", {
		description: "Watch this session's swarm runs (/swarm or /swarm <id>), stop one (stop <id> | stop all), or read a run's log lines (log <id>)",
		getArgumentCompletions: (prefix: string) => {
			const words = ["stop", "log", ...registry.list().map((run) => run.id)];
			return words.filter((word) => word.startsWith(prefix.trim())).map((word) => ({ value: word, label: word }));
		},
		handler: (args: string, ctx: ExtensionCommandContext) => swarmCommand(registry, args, ctx, ctx.hasUI && ctx.mode === "tui" ? (run) => openView(ctx.ui, run) : undefined),
	});
}

export async function swarmCommand(registry: Pick<SwarmRegistry, "list" | "get" | "stop" | "stopAll">, args: string, ctx: Pick<ExtensionCommandContext, "ui">, view?: (run: string | undefined) => void): Promise<void> {
	const [verb, id] = args.trim().split(/\s+/);
	if (view && (!verb || registry.get(verb))) return view(verb || undefined);
	if (verb === "stop") {
		if (!id) return ctx.ui.notify("Usage: /swarm stop <id>, or /swarm stop all", "info");
		if (id === "all") return registry.stopAll("the user stopped it");
		if (!registry.get(id)) return ctx.ui.notify(`No swarm run ${id}.`, "warning");
		if (!(await registry.stop(id, "the user stopped it"))) ctx.ui.notify(`Swarm ${id} has already ended.`, "info");
		return;
	}
	if (verb === "log") {
		const run = id ? registry.get(id) : undefined;
		if (!run) return ctx.ui.notify(id ? `No swarm run ${id}.` : "Usage: /swarm log <id>", id ? "warning" : "info");
		return ctx.ui.notify(run.logs.length ? `Log of ${run.id}:\n${run.logs.join("\n")}` : `${run.id} has logged nothing.`, "info");
	}
	if (verb) return ctx.ui.notify(`Unknown /swarm command ${verb}. Use /swarm, /swarm stop <id>, or /swarm log <id>.`, "warning");
	const runs = registry.list();
	ctx.ui.notify(runs.length ? runs.map((run) => statusText(run, Date.now())).join("\n\n") : "No swarm runs in this session. The model proposes a run with the swarm tool, and you approve it on its card.", "info");
}
