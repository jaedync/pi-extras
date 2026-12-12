/**
 * Which models a subagent may run on, how a short name like "luna" finds one,
 * and which thinking level it gets when the call names none. The allowed set is
 * the session's scoped models (`enabledModels`) plus the parent's active model,
 * so the user curates the list in one place Pi already has and main can always
 * spawn on its own model.
 */

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Thinking = (typeof THINKING_LEVELS)[number];

/** The parts of Pi's Model this module reads. */
export interface ModelLike {
	provider: string;
	id: string;
	name?: string;
}

export interface ModelChoice {
	ref: string;
	model: ModelLike;
	/** A level written into the `enabledModels` pattern itself, as in `luna:low`. */
	patternThinking?: Thinking;
}

export interface ThinkingSettings {
	modelThinkingLevels?: Record<string, Thinking | string>;
	defaultThinkingLevel?: Thinking | string;
}

/** `missing`: the name matches no allowed model, so the caller may say why (scope.ts `scopeHint`). */
export type Resolution = { ok: true; choice: ModelChoice } | { ok: false; error: string; missing?: true };

export const refOf = (model: ModelLike): string => `${model.provider}/${model.id}`;

export function isThinking(value: unknown): value is Thinking {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

/**
 * Scoped models in their configured order, plus the parent's active model when
 * not already in the list. Pi treats an empty scope as "every model", which is
 * too many to offer, so then only the parent's model is allowed.
 */
export function allowedModels(
	scoped: readonly { model: ModelLike; thinkingLevel?: string }[],
	parent: ModelLike | undefined,
): ModelChoice[] {
	const source = parent ? [...scoped, { model: parent }] : scoped;
	const seen = new Set<string>();
	const choices: ModelChoice[] = [];
	for (const entry of source) {
		const ref = refOf(entry.model);
		if (seen.has(ref)) continue;
		seen.add(ref);
		const thinking = (entry as { thinkingLevel?: unknown }).thinkingLevel;
		choices.push(isThinking(thinking) ? { ref, model: entry.model, patternThinking: thinking } : { ref, model: entry.model });
	}
	return choices;
}

// "GPT 6.1" and "gpt-6.1" should find the same model.
const normalize = (text: string): string => text.toLowerCase().trim().replace(/[\s_]+/g, "-");

function listed(allowed: readonly ModelChoice[]): string {
	return allowed.map((choice) => choice.ref).join(", ") || "(none)";
}

/** Models that `query` names: exact reference, else exact bare id(s), else partial matches on id or display name. */
export function matchingModels(query: string, choices: readonly ModelChoice[]): ModelChoice[] {
	const wanted = normalize(query);
	if (!wanted || choices.length === 0) return [];
	const exactRef = choices.find((choice) => normalize(choice.ref) === wanted);
	if (exactRef) return [exactRef];
	const byId = choices.filter((choice) => normalize(choice.model.id) === wanted);
	if (byId.length > 0) return byId;
	return choices.filter((choice) =>
		normalize(choice.model.id).includes(wanted) || normalize(choice.model.name ?? "").includes(wanted));
}

/** Exact reference, then a unique bare id, then a unique partial match on id or display name. */
export function resolveModel(query: string, allowed: readonly ModelChoice[]): Resolution {
	if (allowed.length === 0) return { ok: false, error: `No models are allowed for subagents. Scope some with enabledModels.`, missing: true };
	const matches = matchingModels(query, allowed);
	if (matches.length === 1 && matches[0]) return { ok: true, choice: matches[0] };
	if (matches.length > 1) {
		return { ok: false, error: `"${query}" matches ${matches.length} models: ${listed(matches)}. Name one exactly.` };
	}
	return { ok: false, error: `"${query}" is not one of the allowed models: ${listed(allowed)}.`, missing: true };
}

/** The session that calls `subagent`: its model and the thinking level it runs at now. */
export interface CallerThinking {
	readonly model?: string;
	readonly thinking?: string;
}

/**
 * Undefined leaves the choice to Pi, which clamps to what the model supports. A call that
 * names no level, on the caller's own model, gets the caller's current level before any
 * configured default: the user set that level for this model in this session.
 */
export function thinkingFor(choice: ModelChoice, perCall: Thinking | undefined, settings: ThinkingSettings, caller?: CallerThinking): Thinking | undefined {
	if (perCall) return perCall;
	if (caller?.model === choice.ref && isThinking(caller.thinking)) return caller.thinking;
	if (choice.patternThinking) return choice.patternThinking;
	const perModel = settings.modelThinkingLevels?.[choice.ref];
	if (isThinking(perModel)) return perModel;
	return isThinking(settings.defaultThinkingLevel) ? settings.defaultThinkingLevel : undefined;
}

/**
 * One line per model for the tool description. The ref only: the display name mostly repeats it
 * ("Claude Opus 5.5 via Meridian"), and every request carries the table.
 */
export function modelTable(allowed: readonly ModelChoice[], settings: ThinkingSettings): string {
	return allowed.map((choice) => {
		const thinking = thinkingFor(choice, undefined, settings);
		return `- ${choice.ref}${thinking ? `: ${thinking}` : ""}`;
	}).join("\n");
}
