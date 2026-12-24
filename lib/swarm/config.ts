/**
 * The `swarm` section of pi-extras.json: which models swarm workers may use,
 * their short names, and how many agents work at once. Read when a swarm
 * starts, so a change applies to the next run. Invalid values fall back to
 * the defaults. A run has no limit on agents, turns, time or spend unless the
 * owner sets one here or the script does in meta.caps (owner, 2026-12-23):
 * agents work until their task is done.
 *
 * The defaults are two public worker models. A local model is config only
 * (`swarm.localModels`, owner 2026-12-17): its limit on the machine and its
 * hours are one machine's rules, not code. The fast DeepSeek model is refused
 * even when configured: it costs ten times the Go allowance per token.
 */
import { readSection } from "../extras-config.ts";
import { MAX_RUN_MINUTES } from "../subagents/budget.ts";
import type { SwarmVmConfig } from "../swarm-vm/machines.ts";
import { installedVm, type VmFolders } from "../swarm-vm/release.ts";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** A local model (swarm.localModels): free, held to a limit on the machine, and run only in its hours. */
export interface LocalModel {
	/** Its agents at once on this machine, across runs and sessions. */
	readonly maxConcurrent: number;
	/** Minutes after midnight in `timeZone`; an end before the start passes midnight. None: any hour. */
	readonly hours?: { readonly start: number; readonly end: number };
	readonly timeZone: string;
	/** Why its entry can't be used: then it never runs, also as main's model through synth (review local, 1). */
	readonly bad?: string;
}

export interface SwarmConfig {
	/** Worker models, as provider/id references. */
	readonly models: readonly string[];
	/** Short names for the models; `synth` is not here: it is main's model at the call. */
	readonly aliases: Readonly<Record<string, string>>;
	/** The model of an agent() call that names none: an alias or a reference. */
	readonly defaultModel: string;
	/** Agents a run may start; unset: no limit. */
	readonly maxAgents?: number;
	/** Agents that work at once; the others stand in line. */
	readonly maxConcurrent: number;
	/** Minutes after which a run starts no agent and the live ones wrap up; unset: no limit. */
	readonly maxWallMinutes?: number;
	/** Model turns before a worker must reply; unset: no limit but the one that its agent() call gives. */
	readonly maxTurns?: number;
	/** Minutes one worker may work before it must reply; unset: no limit. */
	readonly workerMaxMinutes?: number;
	/** Go allowance units in one 5-hour window, when the owner measured it; unset, it is derived (allowance.ts). */
	readonly goWindowUnits?: number;
	/** The local models, by reference: the machine's slot lock and the hours check apply to each (owner, 2026-12-17). */
	readonly localModels: Readonly<Record<string, LocalModel>>;
	/** Experimental: the workers' shells and read tools work in one small VM for each run (swarm-vm/machines.ts). */
	readonly vm?: SwarmVmConfig;
	/** Run scripts even below Node 25.3, where nothing keeps the network and local sockets from the script's process. */
	readonly allowReducedSandbox: boolean;
	/** Go allowance units this run may use, when its script's meta.caps set a cap (M4); never from pi-extras.json. */
	readonly maxGoUnits?: number;
	/** The limits that the script's meta.caps set or lowered, by name, for the plan (M4). */
	readonly lowered?: readonly string[];
	/** What parsing dropped, for a notice. */
	readonly warnings: readonly string[];
}

export const FLASH = "opencode-go/deepseek-v4.1-flash";
export const HAIKU = "anthropic/claude-haiku-5-5";
/** Never a worker model (answer 1351). */
export const REFUSED_MODELS: ReadonlySet<string> = new Set(["opencode-go/deepseek-v4.1-flash-fast"]);

/** A timer waits at most 2^31 ms and a later one fires at once, so the run's end and its grace stay inside that. */
const MAX_WALL_MINUTES = 35_000;
/** Settings that stopped a run at a share of a usage window, gone since 0.52.0 (owner, 2026-12-23). */
const GONE = ["allowanceShare", "windowRisePct", "windowMaxPct", "fallbackCostUsd"] as const;

const DEFAULT_ALIASES: Readonly<Record<string, string>> = { flash: FLASH, haiku: HAIKU };
const GO_PREFIX = "opencode-go/";
const HOURS = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/;
const ALIAS = /^[a-z][a-z0-9-]{0,23}$/;
const REF = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:/-]+$/;

export const SWARM_DEFAULTS: SwarmConfig = {
	models: [FLASH, HAIKU],
	aliases: DEFAULT_ALIASES,
	defaultModel: "flash",
	maxConcurrent: 16,
	localModels: {},
	allowReducedSandbox: false,
	warnings: [],
};

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const positiveInt = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1;
/** The limit `key`, when the section sets it to a whole number of 1 or more; no key otherwise, which is no limit. */
const limit = <K extends string>(section: Record<string, unknown>, key: K, max = Number.POSITIVE_INFINITY): Partial<Record<K, number>> => {
	const value = section[key];
	return positiveInt(value) ? { [key]: Math.min(value, max) } as Partial<Record<K, number>> : {};
};
const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

/** The configured models, without repeats, junk or refused ones; the defaults when none is left. */
function parseModels(value: unknown, warnings: string[]): readonly string[] {
	if (!Array.isArray(value)) return SWARM_DEFAULTS.models;
	const refs = [...new Set(value.filter((ref): ref is string => typeof ref === "string").map((ref) => ref.trim()).filter((ref) => REF.test(ref)))];
	for (const ref of refs.filter((candidate) => REFUSED_MODELS.has(candidate))) warnings.push(`swarm.models: ${ref} is never a worker model; it costs ten times the Go allowance per token.`);
	const kept = refs.filter((ref) => !REFUSED_MODELS.has(ref));
	return kept.length > 0 ? kept : SWARM_DEFAULTS.models;
}

/** The default aliases and the configured ones, each kept only when it points at an allowed model. */
function parseAliases(value: unknown, models: readonly string[]): Readonly<Record<string, string>> {
	const configured = isRecord(value) ? Object.entries(value).filter((entry): entry is [string, string] => ALIAS.test(entry[0]) && typeof entry[1] === "string") : [];
	const all = [...Object.entries(DEFAULT_ALIASES), ...configured.map(([name, ref]) => [name, ref.trim()] as const)];
	return Object.fromEntries(all.filter(([name, ref]) => name !== "synth" && models.includes(ref)));
}

/** "HH:MM-HH:MM" as minutes after midnight; 24:00 only as an end; undefined when it can't be read or is empty. */
function parseHours(text: unknown): LocalModel["hours"] {
	const match = typeof text === "string" ? HOURS.exec(text.trim()) : null;
	if (!match) return undefined;
	const [start, end] = [[match[1], match[2]], [match[3], match[4]]].map(([hh, mm]) => (Number(mm) < 60 ? Number(hh) * 60 + Number(mm) : Number.NaN));
	if (start === undefined || end === undefined || !(start < 1440) || !(end <= 1440) || start === end) return undefined;
	return { start, end };
}

const LOCAL_KEYS: ReadonlySet<string> = new Set(["maxConcurrent", "hours", "timeZone"]);

/** One swarm.localModels entry, or why it can't be used: a typo or a missing zone never means "any hour" or "UTC" (review local, 2). */
function localModel(entry: unknown): LocalModel | string {
	if (!isRecord(entry)) return "is not an object of maxConcurrent, hours and timeZone";
	const unknown = Object.keys(entry).filter((key) => !LOCAL_KEYS.has(key));
	if (unknown.length > 0) return `has the unknown key ${unknown.map((key) => JSON.stringify(key)).join(", ")}; it may hold only maxConcurrent, hours and timeZone`;
	const hours = parseHours(entry.hours);
	if (entry.hours !== undefined && !hours) return `has the hours ${JSON.stringify(entry.hours)}; give them as "HH:MM-HH:MM"`;
	if (hours && entry.timeZone === undefined) return `has hours but no timeZone; give the IANA zone of its hours, for example "Europe/Berlin"`;
	const zone = entry.timeZone === undefined ? "UTC" : entry.timeZone;
	if (typeof zone !== "string" || !validZone(zone)) return `has the time zone ${JSON.stringify(entry.timeZone)}, which this runtime does not know`;
	const wanted = entry.maxConcurrent === undefined ? 1 : entry.maxConcurrent;
	if (!positiveInt(wanted)) return `has maxConcurrent ${JSON.stringify(entry.maxConcurrent)}, which is not a whole number of 1 or more`;
	return { maxConcurrent: wanted, ...(hours ? { hours } : {}), timeZone: zone };
}

/** Sets an own property, even one named "__proto__", which plain assignment would turn into the object's prototype. */
const setOwn = <T>(target: Record<string, T>, key: string, value: T): void => { Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true }); };

/**
 * The local models. An entry that can't be used stays a local model that never runs (`bad`, limit 0), so main's model
 * through synth can't escape its hours or limit either (review local, 1); `bad` also lists those refs, which leave the worker models.
 */
function parseLocalModels(value: unknown, warnings: string[]): { localModels: Record<string, LocalModel>; bad: readonly string[] } {
	const localModels: Record<string, LocalModel> = {};
	const bad: string[] = [];
	for (const [ref, entry] of isRecord(value) ? Object.entries(value) : []) {
		if (ref.startsWith(GO_PREFIX)) { warnings.push(`swarm.localModels: ${ref} is a Go model; Go counts allowance units, so it is never a local model.`); continue; }
		const parsed = REF.test(ref) ? localModel(entry) : "is not a provider/id reference";
		if (typeof parsed !== "string") { setOwn(localModels, ref, parsed); continue; }
		bad.push(ref);
		setOwn(localModels, ref, { maxConcurrent: 0, timeZone: "UTC", bad: parsed });
		warnings.push(`swarm.localModels: ${REF.test(ref) ? ref : JSON.stringify(ref)} ${parsed}. It is left out of swarm.models, and never runs, until this is fixed.`);
	}
	return { localModels, bad };
}

/** A local model's entry, when `ref` is one. */
export function localModelOf(config: Pick<SwarmConfig, "localModels">, ref: string | undefined): LocalModel | undefined {
	return ref !== undefined && Object.hasOwn(config.localModels, ref) ? config.localModels[ref] : undefined;
}

/** A zone this runtime can format in, by any of its names: Intl.supportedValuesOf lists only one name of each (review local, 3). */
function validZone(zone: string): boolean {
	try {
		return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone !== "";
	} catch (error) {
		if (error instanceof RangeError) return false;
		throw error;
	}
}

const MIN_VM_MB = 512;

/** swarm.vm: `true` or its memory, for the VM that `/swarm vm setup` installed, or folders of the user's own. Undefined, with a warning, when it can't be used. */
function parseVm(value: unknown, warnings: string[], installed: () => VmFolders | undefined): SwarmVmConfig | undefined {
	if (value === undefined || value === false) return undefined;
	const { gondolin, image, memoryMb, enabled } = isRecord(value) ? value : {};
	if (enabled === false) return undefined;
	const enough = positiveInt(memoryMb) && memoryMb >= MIN_VM_MB;
	const memory = enough ? { memoryMb } : {};
	if (memoryMb !== undefined && !enough) warnings.push(`swarm.vm.memoryMb must be a whole number of ${MIN_VM_MB} or more; the VM gets its usual memory.`);
	if (value === true || (isRecord(value) && gondolin === undefined && image === undefined)) {
		const found = installed();
		if (found) return { ...found, ...memory };
		warnings.push("swarm.vm is on, but the VM of this version of pi-extras is not installed, so runs get none. Run /swarm vm setup.");
		return undefined;
	}
	const folder = (path: unknown): string | undefined => {
		const whole = typeof path === "string" ? path.trim().replace(/^~(?=\/)/, homedir()) : "";
		return isAbsolute(whole) ? join(whole) : undefined;
	};
	const [program, disk] = [folder(gondolin), folder(image)];
	if (!program || !disk) {
		warnings.push("swarm.vm must be true, or have both `gondolin` and `image`, each the whole path of a folder; so no run gets a VM.");
		return undefined;
	}
	return { gondolin: program, image: disk, ...memory };
}

/** Invalid values fall back to defaults rather than failing the call. */
export function parseSwarmConfig(section: Record<string, unknown>, installed: () => VmFolders | undefined = installedVm): SwarmConfig {
	const warnings: string[] = [];
	const { localModels, bad } = parseLocalModels(section.localModels, warnings);
	const listed = parseModels(section.models, warnings).filter((ref) => !bad.includes(ref));
	const models = listed.length > 0 ? listed : SWARM_DEFAULTS.models;
	for (const ref of Object.keys(localModels).filter((key) => !models.includes(key) && !bad.includes(key))) warnings.push(`swarm.localModels: ${ref} is not in swarm.models, so no agent runs on it.`);
	if (section.local !== undefined) warnings.push("swarm.local is no longer read; list each local model in swarm.localModels, with its maxConcurrent, hours and timeZone.");
	const aliases = parseAliases(section.aliases, models);
	const defaultModel = typeof section.defaultModel === "string" && section.defaultModel.trim() ? section.defaultModel.trim() : SWARM_DEFAULTS.defaultModel;
	for (const key of GONE.filter((name) => section[name] !== undefined)) warnings.push(`swarm.${key} is no longer read: a run does not stop at a share of a usage window; its agents wait when their provider refuses them, and go on after its reset.`);
	const vm = parseVm(section.vm, warnings, installed);
	return {
		models, aliases, defaultModel, ...(vm ? { vm } : {}),
		...limit(section, "maxAgents"),
		maxConcurrent: positiveInt(section.maxConcurrent) ? section.maxConcurrent : SWARM_DEFAULTS.maxConcurrent,
		...limit(section, "maxWallMinutes", MAX_WALL_MINUTES), ...limit(section, "maxTurns"), ...limit(section, "workerMaxMinutes", MAX_RUN_MINUTES),
		...(positive(section.goWindowUnits) ? { goWindowUnits: section.goWindowUnits } : {}),
		localModels,
		allowReducedSandbox: section.allowReducedSandbox === true,
		warnings,
	};
}

const CAP_KEYS = ["maxAgents", "maxConcurrent", "maxWallMinutes"] as const;

/** The run's config with the limits its script set (meta.caps, M4): the lower of each, so a script can never raise the owner's. */
export function lowerCaps(config: SwarmConfig, caps: { readonly maxAgents?: number; readonly maxConcurrent?: number; readonly maxWallMinutes?: number; readonly goUnits?: number } | undefined): SwarmConfig {
	if (!caps) return config;
	const wanted = { ...caps, ...(caps.maxWallMinutes === undefined ? {} : { maxWallMinutes: Math.min(caps.maxWallMinutes, MAX_WALL_MINUTES) }) };
	const lower = CAP_KEYS.filter((key) => (wanted[key] ?? Number.POSITIVE_INFINITY) < (config[key] ?? Number.POSITIVE_INFINITY));
	const goUnits = caps.goUnits !== undefined && caps.goUnits < (config.maxGoUnits ?? Number.POSITIVE_INFINITY) ? caps.goUnits : undefined;
	const lowered = [...new Set([...(config.lowered ?? []), ...lower, ...(goUnits === undefined ? [] : ["goUnits"])])];
	return { ...config, ...Object.fromEntries(lower.map((key) => [key, wanted[key]])), ...(goUnits === undefined ? {} : { maxGoUnits: goUnits }), ...(lowered.length > 0 ? { lowered } : {}) };
}

export function loadSwarmConfig(file?: string): SwarmConfig {
	return parseSwarmConfig(file ? readSection("swarm", file) : readSection("swarm"));
}
