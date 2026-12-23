export const meta = {
	name: "search-swarm",
	description: "Competitive trajectory search: orthogonal mechanisms in isolated worktrees with optional heterogeneous screening",
	phases: ["plan", "implement", "screen"],
	web: false,
	read: ["."],
};

const MIN_CANDIDATES = 2, MAX_CANDIDATES = 3, VOTERS = 3;
const clean = (value) => (typeof value === "string" ? value.trim() : "");
const goal = clean(args && args.goal);
const verifier = clean(args && args.verifier);
if (!goal) throw new Error("search-swarm needs args.goal.");
if (!verifier) throw new Error("search-swarm needs args.verifier (the exact shell verifier command the main session runs).");

const wave = Number.isInteger(args && args.wave) && args.wave >= 1 ? args.wave : 1;
const baseline = clean(args && args.baseline);
const attempts = clean(args && args.attempts);
const forbidden = Array.isArray(args && args.forbidden) ? args.forbidden.map(clean).filter(Boolean) : [];
const models = Array.isArray(args && args.models) ? args.models.map(clean).filter(Boolean) : [];
const screen = !(args && args.screen === false);
const requestedCount = Number.isInteger(args && args.count) && args.count >= MIN_CANDIDATES && args.count <= MAX_CANDIDATES ? args.count : 2;
const modelAt = (index) => (models.length > 0 ? models[index % models.length] : undefined);

const nonEmpty = { type: "string", minLength: 1 };
const PLAN_SCHEMA = {
	type: "object",
	required: ["candidates"],
	additionalProperties: false,
	properties: {
		candidates: {
			type: "array",
			minItems: MIN_CANDIDATES,
			maxItems: MAX_CANDIDATES,
			items: {
				type: "object",
				required: ["name", "mechanism"],
				additionalProperties: false,
				properties: { name: nonEmpty, mechanism: nonEmpty },
			},
		},
	},
};

const CANDIDATE_SCHEMA = {
	type: "object",
	required: ["mechanism", "files", "summary", "risks"],
	additionalProperties: false,
	properties: {
		mechanism: nonEmpty,
		files: { type: "array", items: nonEmpty },
		summary: nonEmpty,
		risks: nonEmpty,
	},
};

let candidates = Array.isArray(args && args.candidates)
	? args.candidates
		.filter((item) => item && typeof item === "object" && clean(item.name) && clean(item.mechanism))
		.slice(0, MAX_CANDIDATES)
		.map((item) => ({
			name: clean(item.name),
			mechanism: clean(item.mechanism),
			model: clean(item.model),
			avoid: Array.isArray(item.avoid) ? item.avoid.map(clean).filter(Boolean) : [],
		}))
	: [];

if (candidates.length === 0) {
	phase("plan");
	const planned = await agent([
		"Plan " + requestedCount + " mutually exclusive candidate mechanisms for Wave " + wave + " of a competitive search.",
		"Goal: " + goal,
		...(baseline ? ["Baseline and bottleneck: " + baseline] : []),
		"Locked external verifier (run later by the main session): " + verifier,
		...(forbidden.length ? ["Forbidden mechanisms (do not propose or resemble these): " + forbidden.join("; ")] : []),
		...(attempts ? ["Condensed attempt ledger (attempts.tsv):\n" + attempts] : []),
		"Read the relevant source files first. Propose " + requestedCount + " genuinely orthogonal mechanisms that cannot collapse into one design.",
	].join("\n"), { schema: PLAN_SCHEMA, label: "plan", ...(modelAt(0) ? { model: modelAt(0) } : {}) });
	candidates = planned && Array.isArray(planned.candidates)
		? planned.candidates.slice(0, MAX_CANDIDATES).map((item) => ({ name: item.name, mechanism: item.mechanism, model: "", avoid: [] }))
		: [];
	if (candidates.length < MIN_CANDIDATES) throw new Error("search-swarm planner returned fewer than " + MIN_CANDIDATES + " candidates.");
}

phase("implement");
const assignments = candidates.map((candidate, index) => {
	const peerMechanisms = candidates.filter((_, other) => other !== index).map((other) => other.mechanism);
	const exclusions = [...new Set([...peerMechanisms, ...forbidden, ...candidate.avoid])];
	const model = candidate.model || modelAt(index);
	return { ...candidate, model, exclusions, label: ("w" + wave + "-" + candidate.name).slice(0, 60) };
});

const built = await parallel(assignments.map((item) => () => agent([
	"Implement one isolated candidate in your git worktree for Wave " + wave + ".",
	"Goal: " + goal,
	...(baseline ? ["Baseline: " + baseline] : []),
	"Assigned mechanism (you must implement this approach): " + item.mechanism,
	...(item.exclusions.length ? ["Excluded mechanisms (you must not use any of these): " + item.exclusions.join("; ")] : []),
	...(attempts ? ["Prior attempt ledger (avoid repeating discarded or failed paths):\n" + attempts] : []),
	"Locked external verifier (the main session runs this on your worktree after the swarm ends; you have no shell): " + verifier,
	"Make clean, minimal edits in your worktree only. Return JSON summarizing the mechanism used, changed files, summary, and remaining risks.",
].join("\n"), {
	readOnly: false,
	isolation: "worktree",
	schema: CANDIDATE_SCHEMA,
	label: item.label,
	...(item.model ? { model: item.model } : {}),
})));

let screened = assignments.map(() => null);
if (screen) {
	phase("screen");
	const angles = [
		"Check hard correctness, edge cases, invariants, and contract violations against the goal and verifier.",
		"Check whether the candidate truly implements its assigned mechanism and obeys every excluded mechanism.",
		"Check whether the change targets the stated bottleneck without hidden regressions or extra complexity.",
	];
	screened = await parallel(assignments.map((item, index) => () => {
		const summary = built[index];
		if (!summary) return null;
		const voters = angles.map((angle, vIndex) => {
			const vModel = modelAt(index + vIndex);
			return vModel ? { angle, model: vModel } : { angle };
		});
		return vote(VOTERS, [
			"Pre-screen Wave " + wave + " candidate " + item.label + " before the main session runs the mechanical verifier.",
			"Goal: " + goal,
			"Verifier: " + verifier,
			"Assigned mechanism: " + item.mechanism,
			...(item.exclusions.length ? ["Excluded mechanisms: " + item.exclusions.join("; ")] : []),
			"Candidate summary: " + JSON.stringify(summary),
			"Reply verdict true only if the candidate follows its assigned mechanism, obeys exclusions, and shows no obvious correctness failure.",
		].join("\n"), { voters, label: ("screen-" + item.name).slice(0, 50) });
	}));
}

return {
	wave,
	goal,
	verifier,
	candidates: assignments.map((item, index) => ({
		name: item.name,
		label: item.label,
		model: item.model || "default",
		mechanism: item.mechanism,
		exclusions: item.exclusions,
		result: built[index],
		screen: screened[index],
	})),
};
