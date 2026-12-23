/**
 * Which model a swarm agent runs on: an alias, a reference or a bare id from
 * `swarm.models`, or `synth`, which is main's model at the call (the owner
 * chose main's model as the synthesizer). Every other model is refused, with
 * the allowed list in the error.
 *
 * A model's kind decides which cap watches it (caps.ts): Go counts allowance
 * units; a model in swarm.localModels is free but runs only in its hours and
 * up to its limit on the machine; every other provider has a usage window.
 */
import { type LocalModel, REFUSED_MODELS, type SwarmConfig } from "./config.ts";

export type ProviderKind = "go" | "local" | "window";

export interface WorkerModel {
	readonly ref: string;
	readonly provider: string;
	readonly kind: ProviderKind;
	/** The short name the plan shows: the alias, `synth`, or the reference. */
	readonly label: string;
}

export type ModelResult = { ok: true; model: WorkerModel } | { ok: false; error: string };

export const SYNTH = "synth";
const GO_PROVIDER = "opencode-go";

export const providerOf = (ref: string): string => ref.slice(0, Math.max(0, ref.indexOf("/")));

/** Go, a local model (one that `localModels` lists), or a provider with a usage window. */
export function providerKind(ref: string, localModels: Readonly<Record<string, LocalModel>> = {}): ProviderKind {
	if (providerOf(ref) === GO_PROVIDER) return "go";
	return Object.hasOwn(localModels, ref) ? "local" : "window";
}

function labelFor(ref: string, config: SwarmConfig): string {
	return Object.entries(config.aliases).find(([, target]) => target === ref)?.[0] ?? ref;
}

const workerModel = (ref: string, label: string, config: SwarmConfig): WorkerModel => ({ ref, provider: providerOf(ref), kind: providerKind(ref, config.localModels), label });

/** The allowed models, each by its alias, then synth. */
export function modelList(config: SwarmConfig, mainModel: string | undefined): string {
	const listed = config.models.map((ref) => {
		const label = labelFor(ref, config);
		return label === ref ? ref : `${label} (${ref})`;
	});
	return [...listed, `${SYNTH} (main's model, ${mainModel ?? "unknown now"})`].join(", ");
}

/** The reference `query` names among the allowed models, or undefined. */
function allowedRef(query: string, config: SwarmConfig): string | undefined {
	const alias = config.aliases[query];
	if (alias) return alias;
	if (config.models.includes(query)) return query;
	const byId = config.models.filter((ref) => ref.slice(ref.indexOf("/") + 1) === query);
	return byId.length === 1 ? byId[0] : undefined;
}

export function resolveWorkerModel(query: string | undefined, config: SwarmConfig, mainModel: string | undefined): ModelResult {
	const wanted = (query ?? config.defaultModel).trim();
	if (wanted === SYNTH) {
		if (!mainModel) return { ok: false, error: "synth is the main session's model, and there is none now. Choose a worker model." };
		// The refusal holds for main's model too (review M2).
		if (REFUSED_MODELS.has(mainModel)) return { ok: false, error: `synth is the main session's model, ${mainModel}, which is never a swarm model: it costs ten times the Go allowance per token. Choose a worker model, or switch main's model.` };
		return { ok: true, model: workerModel(mainModel, SYNTH, config) };
	}
	const ref = allowedRef(wanted, config);
	if (ref) return { ok: true, model: workerModel(ref, labelFor(ref, config), config) };
	return { ok: false, error: `Model "${wanted}" is not a swarm worker model. Allowed: ${modelList(config, mainModel)}. Set swarm.models in pi-extras.json to change the list.` };
}

/** The hour and minute at `now` in `timeZone`, as minutes after midnight. */
function minutesIn(now: number, timeZone: string): number {
	const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(now));
	const value = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
	return value("hour") * 60 + value("minute");
}

/** Whether a local model runs at `now`: inside its hours, which may pass midnight, or at any hour when it has none. */
export function localOpen(now: number, model: LocalModel): boolean {
	if (model.bad !== undefined) return false;
	if (!model.hours) return true;
	const { start, end } = model.hours;
	const minutes = minutesIn(now, model.timeZone);
	return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

const clockText = (minutes: number): string => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

export function localHoursText(model: LocalModel): string {
	return model.hours ? `${clockText(model.hours.start)} to ${clockText(model.hours.end)} ${model.timeZone}` : "at any hour";
}
