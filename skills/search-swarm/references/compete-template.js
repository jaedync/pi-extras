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

const cleanSource = (source) => {
	if (!source || typeof source !== "object" || Array.isArray(source)) return null;
	const title = clean(source.title);
	const locator = clean(source.locator);
	const kind = clean(source.kind);
	const excerpt = clean(source.excerpt);
	return title || locator || excerpt ? { title, locator, kind, excerpt } : null;
};

const normalizeSeed = (raw) => {
	if (typeof raw === "string") {
		const text = clean(raw);
		return text ? { summary: text.slice(0, 160), text } : null;
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const lens = clean(raw.lens);
	const mechanismHint = clean(raw.mechanismHint);
	const avoidMidTail = clean(raw.avoidMidTail);
	const whyRare = clean(raw.whyRare);
	const primarySources = Array.isArray(raw.primarySources) ? raw.primarySources.map(cleanSource).filter(Boolean) : [];
	const lines = [
		...(lens ? ["Lens: " + lens] : []),
		...(mechanismHint ? ["Mechanism hint: " + mechanismHint] : []),
		...(avoidMidTail ? ["Avoid mid-tail default: " + avoidMidTail] : []),
		...(whyRare ? ["Why rare: " + whyRare] : []),
		...(primarySources.length ? [
			"Primary sources:",
			...primarySources.map((src) => "- [" + (src.kind || "source") + "] " + (src.title || src.locator) + (src.locator && src.title ? " (" + src.locator + ")" : "") + (src.excerpt ? ": " + src.excerpt : "")),
		] : []),
	];
	if (lines.length === 0) return null;
	const summary = [lens, mechanismHint].filter(Boolean).join(" | ") || (primarySources[0] ? (primarySources[0].title || primarySources[0].locator || primarySources[0].excerpt) : lines[0]);
	return { summary: summary.slice(0, 160), text: lines.join("\n") };
};

const wave = Number.isInteger(args && args.wave) && args.wave >= 1 ? args.wave : 1;
const baseline = clean(args && args.baseline);
const attempts = clean(args && args.attempts);
const forbidden = Array.isArray(args && args.forbidden) ? args.forbidden.map(clean).filter(Boolean) : [];
const models = Array.isArray(args && args.models) ? args.models.map(clean).filter(Boolean) : [];
const seeds = Array.isArray(args && args.seeds) ? args.seeds.map(normalizeSeed).filter(Boolean).slice(0, MAX_CANDIDATES) : [];
const screen = !(args && args.screen === false);
const defaultCount = seeds.length >= MIN_CANDIDATES ? Math.min(seeds.length, MAX_CANDIDATES) : MIN_CANDIDATES;
const requestedCount = Number.isInteger(args && args.count) && args.count >= MIN_CANDIDATES && args.count <= MAX_CANDIDATES ? args.count : defaultCount;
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
		.map((item, index) => ({
			name: clean(item.name),
			mechanism: clean(item.mechanism),
			model: clean(item.model),
			avoid: Array.isArray(item.avoid) ? item.avoid.map(clean).filter(Boolean) : [],
			seed: normalizeSeed(item.seed) || seeds[index] || null,
		}))
	: [];

if (candidates.length === 0) {
	phase("plan");
	const planSeeds = seeds.slice(0, requestedCount);
	const planned = await agent([
		"Plan " + requestedCount + " mutually exclusive candidate mechanisms for Wave " + wave + " of a competitive search.",
		"Goal: " + goal,
		...(baseline ? ["Baseline and bottleneck: " + baseline] : []),
		"Locked external verifier (run later by the main session): " + verifier,
		...(forbidden.length ? ["Forbidden mechanisms (do not propose or resemble these): " + forbidden.join("; ")] : []),
		...(attempts ? ["Condensed attempt ledger (attempts.tsv):\n" + attempts] : []),
		...(planSeeds.length ? [
			"Primary-source seed packets from Stage 0 (map each candidate in order onto one distinct seed; do not blend seeds into one average design):",
			...planSeeds.map((seed, index) => "Seed " + (index + 1) + ":\n" + seed.text),
		] : []),
		"Read the relevant source files first. Propose " + requestedCount + " genuinely orthogonal mechanisms that cannot collapse into one design.",
	].join("\n"), { schema: PLAN_SCHEMA, label: "plan", ...(modelAt(0) ? { model: modelAt(0) } : {}) });
	candidates = planned && Array.isArray(planned.candidates)
		? planned.candidates.slice(0, MAX_CANDIDATES).map((item, index) => ({
			name: clean(item.name),
			mechanism: clean(item.mechanism),
			model: "",
			avoid: [],
			seed: normalizeSeed(item.seed) || planSeeds[index] || null,
		}))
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
	...(item.seed ? ["Assigned primary-source seed (ground your mechanism in this source packet and avoid mid-tail boilerplate):\n" + item.seed.text] : []),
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
	screened = await parallel(assignments.map((item, index) => () => {
		const summary = built[index];
		if (!summary) return null;
		const angles = [
			"Check hard correctness, edge cases, invariants, and contract violations against the goal and verifier.",
			item.seed
				? "Check whether the candidate implements its assigned mechanism, stays faithful to its assigned primary-source seed, and obeys every excluded mechanism."
				: "Check whether the candidate truly implements its assigned mechanism and obeys every excluded mechanism.",
			"Check whether the change targets the stated bottleneck without hidden regressions or extra complexity.",
		];
		const voters = angles.map((angle, vIndex) => {
			const vModel = modelAt(index + vIndex);
			return vModel ? { angle, model: vModel } : { angle };
		});
		return vote(VOTERS, [
			"Pre-screen Wave " + wave + " candidate " + item.label + " before the main session runs the mechanical verifier.",
			"Goal: " + goal,
			"Verifier: " + verifier,
			"Assigned mechanism: " + item.mechanism,
			...(item.seed ? ["Assigned primary-source seed:\n" + item.seed.text] : []),
			...(item.exclusions.length ? ["Excluded mechanisms: " + item.exclusions.join("; ")] : []),
			"Candidate summary: " + JSON.stringify(summary),
			item.seed
				? "Reply verdict true only if the candidate follows its assigned mechanism and primary-source seed, obeys exclusions, and shows no obvious correctness failure."
				: "Reply verdict true only if the candidate follows its assigned mechanism, obeys exclusions, and shows no obvious correctness failure.",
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
		seed: item.seed ? item.seed.summary : null,
		result: built[index],
		screen: screened[index],
	})),
};
