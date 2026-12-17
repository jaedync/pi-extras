/**
 * The `swarm` section of pi-extras.json: which models swarm workers may use,
 * their short names, and each run's caps. Read when a swarm starts, so a
 * change applies to the next run. Invalid values fall back to the defaults,
 * and every cap has a hard maximum that config can't pass.
 *
 * The owner chose the three default worker models (answer 1351). The fast
 * DeepSeek model is refused even when configured: it costs ten times the Go
 * allowance per token.
 */
import { readSection } from "../extras-config.ts";

export interface LocalHours {
	/** Local agents at once, at most `HARD_MAX.local`. */
	readonly maxConcurrent: number;
	/** The hours (in `timeZone`) when the local model runs: from startHour to endHour. */
	readonly startHour: number;
	readonly endHour: number;
	readonly timeZone: string;
}

export interface SwarmConfig {
	/** Worker models, as provider/id references. */
	readonly models: readonly string[];
	/** Short names for the models; `synth` is not here: it is main's model at the call. */
	readonly aliases: Readonly<Record<string, string>>;
	/** The model of an agent() call that names none: an alias or a reference. */
	readonly defaultModel: string;
	readonly maxAgents: number;
	readonly maxConcurrent: number;
	readonly maxWallMinutes: number;
	/** The share of one 5-hour window that a run may use, for each provider. */
	readonly allowanceShare: number;
	/** Model turns before a worker must reply. */
	readonly maxTurns: number;
	/** Minutes one worker may work before it must reply. */
	readonly workerMaxMinutes: number;
	/** Go allowance units in one 5-hour window, when the owner measured it; unset, it is derived (allowance.ts). */
	readonly goWindowUnits?: number;
	/** Points a window may rise during a run, and the percent at which no agent starts (Anthropic and other windowed providers). */
	readonly windowRisePct: number;
	readonly windowMaxPct: number;
	readonly local: LocalHours;
	/** List dollars a run may spend on a windowed provider that had no 5-hour reading when the run started. */
	readonly fallbackCostUsd: number;
	/** Run scripts even below Node 25.3, where nothing keeps the network and local sockets from the script's process. */
	readonly allowReducedSandbox: boolean;
	/** Go allowance units this run may use, when its script's meta.caps set a lower cap than the window share (M4); never from pi-extras.json. */
	readonly maxGoUnits?: number;
	/** The caps that the script's meta.caps lowered, by name, for the plan (M4). */
	readonly lowered?: readonly string[];
	/** What parsing dropped, for a notice. */
	readonly warnings: readonly string[];
}

export const FLASH = "opencode-go/deepseek-v4.1-flash";
export const LOCAL = "fw01/qwen3.8-flash-next";
export const HAIKU = "anthropic/claude-haiku-5-5";
/** Never a worker model (answer 1351). */
export const REFUSED_MODELS: ReadonlySet<string> = new Set(["opencode-go/deepseek-v4.1-flash-fast"]);

export const HARD_MAX = { agents: 256, concurrent: 32, wallMinutes: 240, turns: 100, workerMinutes: 60, local: 2, fallbackCostUsd: 100 } as const;

const DEFAULT_ALIASES: Readonly<Record<string, string>> = { flash: FLASH, local: LOCAL, haiku: HAIKU };
const ALIAS = /^[a-z][a-z0-9-]{0,23}$/;
const REF = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:/-]+$/;

export const SWARM_DEFAULTS: SwarmConfig = {
	models: [FLASH, LOCAL, HAIKU],
	aliases: DEFAULT_ALIASES,
	defaultModel: "flash",
	maxAgents: 64,
	maxConcurrent: 12,
	maxWallMinutes: 60,
	allowanceShare: 0.5,
	maxTurns: 12,
	workerMaxMinutes: 10,
	windowRisePct: 50,
	windowMaxPct: 90,
	local: { maxConcurrent: 2, startHour: 9, endHour: 17, timeZone: "America/Chicago" },
	fallbackCostUsd: 2,
	allowReducedSandbox: false,
	warnings: [],
};

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const positiveInt = (value: unknown, fallback: number, max: number): number =>
	typeof value === "number" && Number.isInteger(value) && value >= 1 ? Math.min(value, max) : fallback;
const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
const hour = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 24;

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

function parseLocal(value: unknown): LocalHours {
	if (!isRecord(value)) return SWARM_DEFAULTS.local;
	const base = SWARM_DEFAULTS.local;
	const start = hour(value.startHour) ? value.startHour : base.startHour;
	const end = hour(value.endHour) ? value.endHour : base.endHour;
	const zone = typeof value.timeZone === "string" && validZone(value.timeZone) ? value.timeZone : base.timeZone;
	const hours = start < end ? { startHour: start, endHour: end } : { startHour: base.startHour, endHour: base.endHour };
	return { maxConcurrent: positiveInt(value.maxConcurrent, base.maxConcurrent, HARD_MAX.local), ...hours, timeZone: zone };
}

/** IANA zones this runtime knows, and UTC, which some runtimes list only as an alias. */
const validZone = (zone: string): boolean => zone === "UTC" || Intl.supportedValuesOf("timeZone").includes(zone);

/** Invalid values fall back to defaults rather than failing the call. */
export function parseSwarmConfig(section: Record<string, unknown>): SwarmConfig {
	const warnings: string[] = [];
	const models = parseModels(section.models, warnings);
	const aliases = parseAliases(section.aliases, models);
	const defaultModel = typeof section.defaultModel === "string" && section.defaultModel.trim() ? section.defaultModel.trim() : SWARM_DEFAULTS.defaultModel;
	const share = positive(section.allowanceShare) ? Math.min(section.allowanceShare, 1) : SWARM_DEFAULTS.allowanceShare;
	const pct = (value: unknown, fallback: number) => (positive(value) && value <= 100 ? value : fallback);
	return {
		models, aliases, defaultModel,
		maxAgents: positiveInt(section.maxAgents, SWARM_DEFAULTS.maxAgents, HARD_MAX.agents),
		maxConcurrent: positiveInt(section.maxConcurrent, SWARM_DEFAULTS.maxConcurrent, HARD_MAX.concurrent),
		maxWallMinutes: positiveInt(section.maxWallMinutes, SWARM_DEFAULTS.maxWallMinutes, HARD_MAX.wallMinutes),
		allowanceShare: share,
		maxTurns: positiveInt(section.maxTurns, SWARM_DEFAULTS.maxTurns, HARD_MAX.turns),
		workerMaxMinutes: positiveInt(section.workerMaxMinutes, SWARM_DEFAULTS.workerMaxMinutes, HARD_MAX.workerMinutes),
		...(positive(section.goWindowUnits) ? { goWindowUnits: section.goWindowUnits } : {}),
		windowRisePct: pct(section.windowRisePct, SWARM_DEFAULTS.windowRisePct),
		windowMaxPct: pct(section.windowMaxPct, SWARM_DEFAULTS.windowMaxPct),
		local: parseLocal(section.local),
		fallbackCostUsd: positive(section.fallbackCostUsd) ? Math.min(section.fallbackCostUsd, HARD_MAX.fallbackCostUsd) : SWARM_DEFAULTS.fallbackCostUsd,
		allowReducedSandbox: section.allowReducedSandbox === true,
		warnings,
	};
}

/** The run's config with the caps its script lowered (meta.caps, M4): the lower of each, so a script can never raise one. */
export function lowerCaps(config: SwarmConfig, caps: { readonly maxAgents?: number; readonly maxConcurrent?: number; readonly maxWallMinutes?: number; readonly goUnits?: number } | undefined): SwarmConfig {
	if (!caps) return config;
	const lowered: string[] = [...(config.lowered ?? [])];
	const lower = (key: "maxAgents" | "maxConcurrent" | "maxWallMinutes"): number => {
		const wanted = caps[key];
		if (wanted === undefined || wanted >= config[key]) return config[key];
		if (!lowered.includes(key)) lowered.push(key);
		return wanted;
	};
	const goUnits = caps.goUnits === undefined ? config.maxGoUnits : Math.min(config.maxGoUnits ?? Number.POSITIVE_INFINITY, caps.goUnits);
	// The Go cap is the lower of this and the window share, which only the run knows (caps.ts goCapUnits); the plan says which applies.
	if (caps.goUnits !== undefined && !lowered.includes("goUnits")) lowered.push("goUnits");
	return {
		...config, maxAgents: lower("maxAgents"), maxConcurrent: lower("maxConcurrent"), maxWallMinutes: lower("maxWallMinutes"),
		...(goUnits !== undefined ? { maxGoUnits: goUnits } : {}), ...(lowered.length > 0 ? { lowered } : {}),
	};
}

export function loadSwarmConfig(file?: string): SwarmConfig {
	return parseSwarmConfig(file ? readSection("swarm", file) : readSection("swarm"));
}
