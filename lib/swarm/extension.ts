/**
 * The swarm feature in the subagents extension: the swarm tool (registered
 * once, at load), the band line, the /swarm and /swarm-research commands,
 * and the runs, which a /reload or the session's end interrupts (M3: their
 * reports offer /swarm resume). Workers are members of the session's
 * subagent team (subagents/team.ts), so the team must be open for a run to
 * start.
 */
import { randomBytes } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HostState } from "../subagents/contract.ts";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { estimateUnits, goWindow, type GoWindow, peakFactor, readGoWindow, windowPct } from "./allowance.ts";
import { sharedLimitStore } from "../limit-store.ts";
import { GoLedger, goLedgerDir } from "./go-ledger.ts";
import { fileReading, freshest, type GoReading, goUse, guardRefusal, type GuardLimits, RunGoGate, storeReading, useText } from "./go-guard.ts";
import { createSwarmBand } from "./band.ts";
import { type PlaceContext, registerSwarmCommand, withSavedSwarms } from "./commands.ts";
import { journalIds, journalPath, loadJournal } from "./journals.ts";
import type { Launch, StartDeps } from "./start.ts";
import { registerResearch } from "./research.ts";
import { type SavedPlaces, saveScript } from "./saved.ts";
import { FLASH, loadSwarmConfig, type SwarmConfig } from "./config.ts";
import { providerKind } from "./models.ts";
import { STOP_GRACE_MS, SwarmRegistry } from "./registry.ts";
import { resultRoom } from "./report.ts";
import { SwarmRun } from "./run.ts";
import { LocalSlots, localSlotsDir, type SlotsFor } from "./local-slots.ts";
import { scriptIsolation } from "./sandbox.ts";
import { type SandboxLevel, sandboxLevel } from "./sandbox-level.ts";
import { swarmTool } from "./tool.ts";
import type { ShownOverlay } from "../band/modal.ts";
import { openSwarmView, type ViewHost } from "./view.ts";
import { clearSwarmSource, markRow, shareSwarmSource } from "../tool-row.ts";

export interface SwarmAccess {
	/** The session's subagent host now, or null while it is not open. */
	readonly host: () => HostState | null;
	readonly agentDir: () => string;
	/** Opens an agent's chat over the /swarm view; false when it can't. */
	readonly inspect?: (name: string, options: InspectOptions) => boolean;
	readonly warn?: (message: string) => void;
	/** Tests replace what the runs read from this machine: the config, the Go window and the usage windows. */
	readonly config?: () => SwarmConfig;
	readonly goWindow?: (config: SwarmConfig, now: number) => Promise<GoWindow>;
	readonly windowPct?: (provider: string) => number | undefined;
	readonly sandbox?: () => SandboxLevel;
	/** The machine's local slots; tests give a folder of their own. */
	readonly localSlots?: SlotsFor;
	/** The machine's Go ledger and the freshest OpenCode Go reading (M4); tests give their own. */
	readonly goLedger?: () => GoLedger;
	readonly goReading?: () => GoReading | undefined;
	/** A run id's random part; tests give their own. */
	readonly runSuffix?: () => string;
}

export interface InspectOptions {
	/** Where the agent belongs: its swarm, phase and label. */
	readonly place: string;
	readonly stop: () => Promise<void>;
}

export { journalPath } from "./journals.ts";
export { swarmCommand } from "./commands.ts";

const SETTLE_LOOKS = 120, SETTLE_LOOK_MS = 250;

export const runId = (name: string, suffix = randomBytes(2).toString("hex")): string => `${name.slice(0, 24).replace(/-+$/, "")}-${suffix}`;

const goModel = (config: SwarmConfig): string => config.models.find((ref) => providerKind(ref) === "go") ?? FLASH;

export function installSwarm(pi: ExtensionAPI, access: SwarmAccess) {
	const warn = access.warn ?? console.warn;
	let activeUi: ViewHost | undefined;
	let openView: (ui: ViewHost, run: string | undefined) => void = () => undefined;
	const registry = new SwarmRegistry(() => band.update(), warn);
	const band = createSwarmBand(registry, Date.now, undefined, process.env, (id) => {
		if (activeUi) openView(activeUi, id);
	});
	const readPct = access.windowPct ?? ((provider: string) => windowPct(provider, Date.now()));
	const readWindow = access.goWindow ?? ((config: SwarmConfig, now: number): Promise<GoWindow> => readGoWindow(access.agentDir(), config, goModel(config), now).then((window) => window, (error: unknown) => {
		warn(`swarm: could not read the OpenCode Go model list (${error instanceof Error ? error.message : String(error)}); the run's plan uses the built-in window size.`);
		return goWindow(config, goModel(config), { plan: "go", caps: {}, now, models: config.models });
	}));
	const team = () => access.host()?.team ?? null;
	// One line on the machine for each local model and limit (swarm.localModels); this Pi's claims are keyed by run.
	const lines = new Map<string, LocalSlots>();
	const localSlots: SlotsFor = access.localSlots ?? ((model, max) => {
		const key = `${model}\n${max}`;
		const line = lines.get(key) ?? new LocalSlots(join(localSlotsDir(), encodeURIComponent(model)), max);
		lines.set(key, line);
		return line;
	});
	const guard = goGuard(access, warn);
	// Set once close() gave the runs their grace: the host may still be there, but its mail takes nothing more.
	let closed = false;
	// Two runs with one id would share a journal, a registry entry and a ledger record (review M4 round 1, L2).
	const freshId = (name: string, sessionFile: string | undefined): string => {
		for (let attempt = 0; attempt < 64; attempt++) {
			const id = runId(name, access.runSuffix?.());
			if (!registry.get(id) && !existsSync(journalPath(sessionFile, access.agentDir(), id))) return id;
		}
		throw new Error(`No swarm started: no free run id for ${name} after 64 tries.`);
	};
	const launch = (input: Launch): string => {
		const id = freshId(input.script.name, input.sessionFile);
		const journalFile = journalPath(input.sessionFile, access.agentDir(), id);
		const bounds = guard.limits(input.config, input.goWindow, Date.now());
		const perAgentAt = (now: number): number => guard.limits(input.config, input.goWindow, now).perAgent;
		const goGate = new RunGoGate({ run: id, ledger: guard.ledger(), reading: guard.reading, ...bounds, perAgentAt, now: Date.now, warn });
		registry.add(new SwarmRun({
			id, script: input.script, args: input.args, config: input.config, mainModel: input.mainModel, team, goWindow: input.goWindow, plan: input.plan, ...(input.replay ? { replay: input.replay } : {}),
			windowPct: readPct, now: Date.now, expected: input.expected, warn, localSlots, goGate,
			...(input.startedOn !== undefined ? { startedOn: input.startedOn } : {}),
			deliver: ({ record, text }) => {
				const host = access.host();
				// The run wrote its journal, report included, before this (review M4). A closed session's mail drops it without a word (review M4 round 3, L5).
				if (host && !closed) host.mail.deliver({ kind: "swarm", record, text });
				else warn(`swarm ${id}: the session's subagents closed before its report reached main; it is in ${journalFile}.`);
			},
			changed: () => band.update(), journalFile, resultRoom: () => resultRoom(contextUsage()),
		}));
		return id;
	};
	// A print or JSON command waits for its run, then for its report to leave the mail; the mail tries again every 250 ms (review M4 round 3, M1).
	const settle = async (id: string): Promise<void> => {
		await registry.ended(id);
		for (let look = 0; look < SETTLE_LOOKS && access.host()?.mail.waiting(); look++) await sleep(SETTLE_LOOK_MS);
	};
	const start: StartDeps = {
		served: () => access.host() !== null, config: access.config ?? (() => loadSwarmConfig()), goWindow: readWindow,
		sandbox: access.sandbox ?? (() => sandboxLevel(scriptIsolation())), windowPct: readPct, now: Date.now, launch, goGuard: guard.view, settle,
	};
	const journal = (id: string, sessionFile: string | undefined) => loadJournal(sessionFile, access.agentDir(), id);
	const rowSource = { runOf: (id: string) => registry.get(id), rateOf: (id: string) => band.rates(id)?.rate() ?? 0, runs: () => registry.list() };
	shareSwarmSource(rowSource);
	pi.registerTool(markRow(swarmTool({ ...start, registry, journal }), "swarm"));
	let mainContext: Partial<Pick<ExtensionContext, "getContextUsage">> | undefined;
	const contextUsage = () => {
		try { return mainContext?.getContextUsage?.(); } catch (error) {
			// A stale context after a session switch: the report then takes the room it has when none is known.
			warn(`swarm: could not read main's context use (${error instanceof Error ? error.message : String(error)}).`);
			return undefined;
		}
	};
	// The session the extension last attached to: completions get no context of their own.
	let session: { file?: string; cwd?: string; trusted?: boolean } = {};
	const places = (ctx?: PlaceContext): SavedPlaces => {
		const here = ctx?.cwd ? { cwd: ctx.cwd, ...(typeof ctx.isProjectTrusted === "function" ? { trusted: ctx.isProjectTrusted() } : {}) } : session;
		return { agentDir: access.agentDir(), ...(here.cwd ? { cwd: here.cwd } : {}), ...(here.trusted !== undefined ? { trusted: here.trusted } : {}) };
	};
	const save = (id: string, replace: boolean) => saved(registry, access.agentDir(), id, replace);
	// Each terminal context gets the saved names in its "/" list once; a session switch brings a new one.
	const completing = new WeakSet<object>();
	const completeSaved = (ui: ExtensionContext["ui"]): void => {
		if (completing.has(ui) || typeof ui.addAutocompleteProvider !== "function") return;
		completing.add(ui);
		ui.addAutocompleteProvider((base) => withSavedSwarms(base, () => places()));
	};
	openView = viewOpener(registry, band, team, warn, save, access.inspect);
	registerSwarmCommand(pi, { registry, start, journal, journalIds: () => journalIds(session.file, access.agentDir()), places, openView });
	if (typeof pi.registerShortcut === "function") {
		pi.registerShortcut("alt+s", {
			description: "Open the /swarm workflow inspector",
			handler: (ctx) => {
				if (ctx.hasUI && ctx.mode === "tui") openView(ctx.ui, undefined);
			},
		});
	}
	registerResearch(pi, start);
	return {
		registry,
		open(ui: ViewHost, id: string): boolean {
			if (!registry.get(id)) return false;
			openView(ui, id);
			return true;
		},
		/** Whether a run is live: main's headless wait keeps waiting through the gaps between its workers (review M3 round 2, H1). */
		busy: (): boolean => registry.live().length > 0,
		attach(ctx: ExtensionContext): void {
			closed = false;
			mainContext = ctx;
			shareSwarmSource(rowSource);
			const trust = (ctx as Partial<Pick<ExtensionContext, "isProjectTrusted">>).isProjectTrusted;
			session = { ...(ctx.sessionManager?.getSessionFile?.() ? { file: ctx.sessionManager.getSessionFile() } : {}), cwd: ctx.cwd, ...(typeof trust === "function" ? { trusted: trust.call(ctx) } : {}) };
			if (ctx.hasUI && ctx.mode === "tui") {
				activeUi = ctx.ui;
				band.attach(ctx.ui);
				completeSaved(ctx.ui);
			}
		},
		/** Interrupts every run (a /reload too) and gives their reports to main, before the host parks or closes; each offers /swarm resume (M3). */
		async close(reason: string): Promise<void> {
			try {
				await registry.stopAll(reason === "reload" ? "Pi reloaded" : "the session ended", STOP_GRACE_MS, true);
			} finally {
				closed = true;
				activeUi = undefined;
				band.detach();
				clearSwarmSource(rowSource);
			}
		},
	};
}

/**
 * The Go window guard of this Pi (M4): one ledger for the machine, the
 * freshest OpenCode Go reading (Status Plus's poll in this process, or the
 * usage tool's file), each run's limits, and the view a run's plan shows.
 */
function goGuard(access: SwarmAccess, warn: (message: string) => void) {
	let ledger: GoLedger | undefined;
	let warned = false;
	const mine = access.goLedger ?? (() => (ledger ??= new GoLedger(goLedgerDir())));
	const fromFile = (): GoReading | undefined => {
		try { return fileReading(join(access.agentDir(), "usage-dollars", "window-readings.json")); } catch (error) {
			// The ledger still counts swarm units; only the measured part is missing. Each start reads it, so say so once.
			if (!warned) warn(`swarm: could not read the usage tool's window readings (${error instanceof Error ? error.message : String(error)}); the Go guard counts swarm runs only.`);
			warned = true;
			return undefined;
		}
	};
	const reading = access.goReading ?? (() => freshest(Date.now(), [storeReading(sharedLimitStore().get("opencode-go")), fromFile()]));
	// One agent's estimate: the owner's turn cap at the highest peak factor of the run's Go models at that time.
	const limits = (config: SwarmConfig, window: GoWindow, now: number): GuardLimits => ({ windowUnits: window.units, maxPct: config.windowMaxPct, perAgent: estimateUnits(1, config.maxTurns, peakFactor(window, now)) });
	const view = (config: SwarmConfig, window: GoWindow, now: number): { text: string; refusal?: string } => {
		const bounds = limits(config, window, now);
		try {
			const use = goUse(mine(), reading(), window.units, now);
			const refusal = guardRefusal(use, bounds, now);
			return { text: useText(use, bounds, now), ...(refusal ? { refusal } : {}) };
		} catch (error) {
			const why = `the Go ledger in ${mine().dir} can't be read, so the OpenCode Go 5-hour window is unknown: ${error instanceof Error ? error.message : String(error)}`;
			return { text: why, refusal: why };
		}
	};
	return { ledger: mine, reading, limits, view };
}

/** "s" in the view: saves run `id`'s script as the person's swarm of its name (M3). */
function saved(registry: SwarmRegistry, agentDir: string, id: string, replace: boolean): { ok: boolean; text: string; exists?: boolean } {
	const run = registry.get(id);
	if (!run) return { ok: false, text: `No swarm run ${id}.` };
	const result = saveScript(agentDir, run.name, run.source, replace);
	if (!result.ok) return { ok: false, text: result.error, ...(result.exists ? { exists: true } : {}) };
	const how = result.unchanged ? "is already saved as" : result.replaced ? "replaced" : "saved as";
	return { ok: true, text: `Swarm ${run.name} ${how} ${result.file}. Run it with /swarm run ${run.name}.` };
}

type Band = ReturnType<typeof createSwarmBand>;
type Save = (id: string, replace: boolean) => { ok: boolean; text: string; exists?: boolean };

/** Opens the /swarm view, once: a second /swarm while it is open does nothing. */
function viewOpener(registry: SwarmRegistry, band: Pick<Band, "rates" | "gate">, team: () => HostState["team"] | null, warn: (message: string) => void, save: Save, inspect?: SwarmAccess["inspect"]) {
	let shown: ShownOverlay | undefined;
	return (ui: ViewHost, run: string | undefined): void => {
		if (shown?.isOpen()) return;
		shown = openSwarmView(ui, {
			runs: () => registry.list(), rates: (id) => band.rates(id), gate: band.gate, ...(run ? { run } : {}),
			messages: (name) => team()?.messages(name) ?? [], save,
			openAgent: (id, seq) => {
				const swarm = registry.get(id);
				const entry = swarm?.agents[seq - 1];
				if (!swarm || !entry?.name || !team()?.get(entry.name)) return false;
				return inspect?.(entry.name, { place: ["swarm " + swarm.name, entry.phase, entry.label].filter(Boolean).join(" › "), stop: async () => { await swarm.controls.stopAgent(seq); } }) ?? false;
			},
		});
		shown.closed.then(() => { shown = undefined; }, (error: unknown) => { shown = undefined; warn(`swarm: the /swarm view failed: ${error instanceof Error ? error.message : String(error)}`); });
	};
}

