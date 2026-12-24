/**
 * /swarm: with a terminal, no words (or a run's id) open the view over the
 * terminal; without one, they print each run's status. stop, log and script
 * work in both. resume <id> and run <name> [args as JSON] start a run at
 * once (M3; no approval card since the owner's decision of 2026-12-16), and
 * say its plan.
 */
import { drainText } from "./end-words.ts";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem, AutocompleteProvider } from "@earendil-works/pi-tui";
import { isHeadless } from "../subagents/headless.ts";
import { statusText } from "./band.ts";
import { gateRefusal } from "./gate.ts";
import type { JournalLookup } from "./journals.ts";
import { planText } from "./plan.ts";
import { resumeRequest, sessionFileOf, type StartContext, type StartDeps, type StartRequest, startRun } from "./start.ts";
import type { SwarmRegistry } from "./registry.ts";
import { listSaved, readSaved, type SavedPlaces } from "./saved.ts";
import { parseScript } from "./script.ts";
import { plainText } from "./text.ts";
import { VM_VERBS, type VmCommand, type VmContext } from "./vm-command.ts";

export interface CommandDeps {
	readonly registry: SwarmRegistry;
	readonly start: StartDeps;
	readonly journal: (id: string, sessionFile: string | undefined) => JournalLookup;
	/** This session's journal ids, for resume's completions: the session the extension last attached to. */
	readonly journalIds: () => string[];
	/** Where saved scripts load from: the person's folder, and a trusted project's; a command's own context when it has one. */
	readonly places: (ctx?: PlaceContext) => SavedPlaces;
	readonly openView?: (ui: ExtensionCommandContext["ui"], run: string | undefined) => void;
	readonly vm: Pick<VmCommand, "run">;
}

type Notify = Pick<ExtensionCommandContext, "ui">;
/** A command's folder and its trust answer, which decide whether the project's saved scripts load. */
export interface PlaceContext { readonly cwd?: string; isProjectTrusted?(): boolean }
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Pi's mode and its wait for main's turn: what a print or JSON session's command needs to wait for its run. */
export interface WaitContext { readonly mode?: string; waitForIdle?(): Promise<void> }

/** Starts `request` from a command, and says its plan, or why it did not start. */
export async function startFromCommand(deps: StartDeps, request: StartRequest, ctx: StartContext & Notify & WaitContext): Promise<void> {
	let id: string;
	try {
		const started = await startRun(deps, request, undefined, ctx);
		id = started.id;
		ctx.ui.notify(`Swarm ${id} started. Its report comes to main as a message when it ends; /swarm shows it now.\n${planText(started.plan)}`, "info");
	} catch (error) {
		ctx.ui.notify(message(error), "warning");
		return;
	}
	// A print or JSON session ends when its command returns, and no turn of main waits here: wait for the run (its caps end it),
	// for its report to leave the mail, and for main's turn that reads it (review M4 round 3, M1).
	if (!isHeadless(ctx.mode)) return;
	await deps.settle?.(id);
	await ctx.waitForIdle?.();
}

/** A subagent's start command: refused before anything reads its journal or script (gate.ts). */
export function commandRefusal(ctx: StartContext & Notify): boolean {
	const refusal = gateRefusal(ctx);
	if (refusal) ctx.ui.notify(refusal, "warning");
	return refusal !== undefined;
}

/** /swarm resume <id>: the run's journal, started again. */
async function resumeCommand(deps: CommandDeps, id: string | undefined, ctx: StartContext & Notify): Promise<void> {
	if (commandRefusal(ctx)) return;
	if (!id) return ctx.ui.notify("Usage: /swarm resume <id>. It starts a stopped or interrupted run of this session again; finished agents give their saved results.", "info");
	let request: StartRequest;
	try { request = resumeRequest(id, deps.journal(id, sessionFileOf(ctx)), () => deps.registry.list(), { cwd: ctx.cwd, vm: deps.start.config().vm !== undefined }); } catch (error) { return ctx.ui.notify(message(error), "warning"); }
	return startFromCommand(deps.start, request, ctx);
}

/** /swarm run <name> [args as JSON]: a saved script, started. */
async function runCommand(deps: CommandDeps, rest: string, ctx: StartContext & Notify & PlaceContext): Promise<void> {
	if (commandRefusal(ctx)) return;
	const [name = ""] = rest.trim().split(/\s+/);
	const places = deps.places(ctx);
	if (!name) return ctx.ui.notify(`Usage: /swarm run <name> [args as JSON]. Saved: ${listSaved(places).map((script) => script.name).join(", ") || "none yet (press s in /swarm to save a run's script)"}.`, "info");
	const json = rest.trim().slice(name.length).trim();
	let args: unknown;
	try { args = json ? JSON.parse(json) : undefined; } catch (error) { return ctx.ui.notify(`The args after ${name} must be JSON: ${message(error)}`, "warning"); }
	const read = readSaved(places, name);
	if (!read.ok) return ctx.ui.notify(read.error, "warning");
	const parsed = parseScript(read.source, name);
	if (!parsed.ok) return ctx.ui.notify(`The saved swarm ${read.saved.file} can't run: ${parsed.error}`, "warning");
	const origin = `${read.saved.scope === "project" ? "project" : "saved"} script ${read.saved.file}`;
	return startFromCommand(deps.start, { script: parsed.script, args, origin }, ctx);
}

/** The words after /swarm that complete here: a verb or run id, and after resume or run, a journal id or a saved name. */
export function swarmCompletions(deps: Pick<CommandDeps, "registry" | "journalIds" | "places">, prefix: string): Array<{ value: string; label: string; description?: string }> | null {
	const text = prefix.trimStart();
	const after = /^(resume|run)\s+(\S*)$/.exec(text);
	if (after) {
		const [, verb = "", word = ""] = after;
		const items = verb === "resume" ? deps.journalIds().map((id) => ({ value: `resume ${id}`, label: id }))
			: listSaved(deps.places()).map((script) => ({ value: `run ${script.name}`, label: script.name, description: script.scope === "project" ? "project swarm" : "saved swarm" }));
		const shown = items.filter((item) => item.label.startsWith(word));
		return shown.length ? shown : null;
	}
	const vm = /^vm\s+(\S*)$/.exec(text);
	if (vm) {
		const shown = VM_VERBS.filter((verb) => verb.startsWith(vm[1] ?? "")).map((verb) => ({ value: `vm ${verb}`, label: verb }));
		return shown.length ? shown : null;
	}
	const words = ["stop", "drain", "log", "script", "resume", "run", "vm", ...deps.registry.list().map((run) => run.id)];
	return words.filter((word) => word.startsWith(text.trim())).map((word) => ({ value: word, label: word }));
}

/** "/swarm run <name>" for each saved name that the word after "/" starts (M3: saved names appear in the "/" list). */
function savedItems(places: SavedPlaces, word: string): AutocompleteItem[] {
	return listSaved(places)
		.filter((script) => script.name.startsWith(word) || `swarm run ${script.name}`.startsWith(word))
		.map((script) => ({ value: `swarm run ${script.name}`, label: `swarm run ${script.name}`, description: script.scope === "project" ? "project swarm" : "saved swarm" }));
}

/** Pi's editor completions, with each saved swarm in the "/" list; Pi's own completion puts "/swarm run <name> " in the editor. */
export function withSavedSwarms(base: AutocompleteProvider, places: () => SavedPlaces): AutocompleteProvider {
	const provider: AutocompleteProvider = {
		getSuggestions: async (lines, line, col, options) => {
			const found = await base.getSuggestions(lines, line, col, options);
			const text = (lines[line] ?? "").slice(0, col).trimStart();
			if (options.force || !/^\/\S*$/.test(text) || (found && found.prefix !== text)) return found;
			let extra: AutocompleteItem[];
			try { extra = savedItems(places(), text.slice(1)); } catch {
				// A folder Pi can't read leaves the list as Pi made it; /swarm run names the error.
				return found;
			}
			const have = new Set(found?.items.map((item) => item.value));
			const items = [...(found?.items ?? []), ...extra.filter((item) => !have.has(item.value))];
			return items.length ? { items, prefix: text } : null;
		},
		applyCompletion: (lines, line, col, item, prefix) => base.applyCompletion(lines, line, col, item, prefix),
	};
	if (base.triggerCharacters) provider.triggerCharacters = base.triggerCharacters;
	if (base.shouldTriggerFileCompletion) provider.shouldTriggerFileCompletion = (lines, line, col) => base.shouldTriggerFileCompletion?.(lines, line, col) ?? true;
	return provider;
}

export function registerSwarmCommand(pi: ExtensionAPI, deps: CommandDeps): void {
	pi.registerCommand("swarm", {
		description: "Watch this session's swarm runs (/swarm or /swarm <id>), stop one (stop <id> | stop all), let one finish what is at work (drain <id>), read its log or script (log <id>, script <id>), resume one (resume <id>), run a saved swarm (run <name> [args as JSON]), or give runs a VM of their own (vm setup)",
		getArgumentCompletions: (prefix: string) => swarmCompletions(deps, prefix),
		handler: (args: string, ctx: ExtensionCommandContext) => swarmCommand(deps.registry, args, ctx, ctx.hasUI && ctx.mode === "tui" && deps.openView ? (run) => deps.openView?.(ctx.ui, run) : undefined, {
			resume: (id) => resumeCommand(deps, id, ctx as StartContext & Notify),
			run: (rest) => runCommand(deps, rest, ctx as StartContext & Notify & PlaceContext),
			vm: async (what) => { if (!commandRefusal(ctx as StartContext & Notify)) await deps.vm.run(what, ctx as VmContext); },
		}),
	});
}

export interface MoreVerbs {
	resume(id: string | undefined): Promise<void>;
	run(rest: string): Promise<void>;
	vm(what: string | undefined): Promise<void>;
}

export async function swarmCommand(registry: Pick<SwarmRegistry, "list" | "get" | "stop" | "stopAll">, args: string, ctx: Notify, view?: (run: string | undefined) => void, more?: MoreVerbs): Promise<void> {
	const [verb, id] = args.trim().split(/\s+/);
	if (view && (!verb || registry.get(verb))) return view(verb || undefined);
	if (verb === "stop") {
		if (!id) return ctx.ui.notify("Usage: /swarm stop <id>, or /swarm stop all", "info");
		if (id === "all") return registry.stopAll("the user stopped it");
		if (!registry.get(id)) return ctx.ui.notify(`No swarm run ${id}.`, "warning");
		if (!(await registry.stop(id, "the user stopped it"))) ctx.ui.notify(`Swarm ${id} has already ended.`, "info");
		return;
	}
	if (verb === "drain") {
		if (!id) return ctx.ui.notify("Usage: /swarm drain <id>. It starts no more agents, lets those at work finish, and reports.", "info");
		const run = registry.get(id);
		if (!run) return ctx.ui.notify(`No swarm run ${id}.`, "warning");
		return ctx.ui.notify(run.drain("the user asked it to finish") ? drainText(run, `/swarm stop ${id}`) : `Swarm ${id} starts no agents any more already.`, "info");
	}
	if (verb === "log") {
		const run = id ? registry.get(id) : undefined;
		if (!run) return ctx.ui.notify(id ? `No swarm run ${id}.` : "Usage: /swarm log <id>", id ? "warning" : "info");
		return ctx.ui.notify(run.logs.length ? `Log of ${run.id}:\n${run.logs.join("\n")}` : `${run.id} has logged nothing.`, "info");
	}
	if (verb === "script") {
		const run = id ? registry.get(id) : undefined;
		if (!run) return ctx.ui.notify(id ? `No swarm run ${id}.` : "Usage: /swarm script <id>", id ? "warning" : "info");
		return ctx.ui.notify(`Script of ${run.id}:\n${plainText(run.source)}`, "info");
	}
	if (verb === "resume" && more) return more.resume(id);
	if (verb === "run" && more) return more.run(args.trim().slice("run".length));
	if (verb === "vm" && more) return more.vm(id);
	if (verb) return ctx.ui.notify(`Unknown /swarm command ${verb}. Use /swarm, /swarm stop <id>, /swarm drain <id>, /swarm log <id>, /swarm script <id>, /swarm resume <id>, /swarm run <name>, or /swarm vm.`, "warning");
	const runs = registry.list();
	ctx.ui.notify(runs.length ? runs.map((run) => statusText(run, Date.now())).join("\n\n") : "No swarm runs in this session. The model starts one with the swarm tool; /swarm run <name> starts a saved one.", "info");
}
