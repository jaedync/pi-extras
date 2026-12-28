export const meta = {
	name: "search-swarm-seed",
	description: "Stage 0 rare-context entropy seeding: read-only primary-source web scouts with optional screening",
	phases: ["scout", "screen"],
	web: true,
	read: ["."],
};

const MIN_SEEDS = 2, MAX_SEEDS = 3, VOTERS = 3;
const clean = (value) => (typeof value === "string" ? value.trim() : "");
const normalizeKey = (value) => clean(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const goal = clean(args && args.goal);
if (!goal) throw new Error("search-swarm-seed needs args.goal.");

const DEFAULT_LENSES = [
	"Hardware manuals, ISA or ABI references, vendor errata, and benchmark traces",
	"Peer-reviewed papers, technical PDFs, RFCs, and specification drafts (arXiv, ACM, IEEE, IETF)",
	"Maintainer mailing lists, kernel or compiler commit logs, and production postmortems",
];

const customLenses = Array.isArray(args && args.lenses) ? args.lenses.map(clean).filter(Boolean) : [];
const defaultCount = customLenses.length >= MIN_SEEDS ? Math.min(customLenses.length, MAX_SEEDS) : MIN_SEEDS;
const requestedCount = Number.isInteger(args && args.count) && args.count >= MIN_SEEDS && args.count <= MAX_SEEDS ? args.count : defaultCount;

const lenses = [];
const seenLenses = new Set();
for (const lens of [...customLenses, ...DEFAULT_LENSES]) {
	const key = normalizeKey(lens);
	if (!key || seenLenses.has(key)) continue;
	seenLenses.add(key);
	lenses.push(lens);
	if (lenses.length >= requestedCount) break;
}

const models = Array.isArray(args && args.models) ? args.models.map(clean).filter(Boolean) : [];
const avoid = Array.isArray(args && args.avoid) ? args.avoid.map(clean).filter(Boolean) : [];
const localPaths = Array.isArray(args && args.localPaths) ? args.localPaths.map(clean).filter(Boolean) : [];
const verify = !(args && args.verify === false);
const modelAt = (index) => (models.length > 0 ? models[index % models.length] : undefined);

const nonEmpty = { type: "string", minLength: 1 };
const SOURCE_SCHEMA = {
	type: "object",
	required: ["title", "locator", "kind", "excerpt"],
	additionalProperties: false,
	properties: {
		title: nonEmpty,
		locator: nonEmpty,
		kind: nonEmpty,
		excerpt: nonEmpty,
	},
};

const SEED_SCHEMA = {
	type: "object",
	required: ["lens", "primarySources", "mechanismHint", "avoidMidTail", "whyRare"],
	additionalProperties: false,
	properties: {
		lens: nonEmpty,
		primarySources: { type: "array", minItems: 1, maxItems: 5, items: SOURCE_SCHEMA },
		mechanismHint: nonEmpty,
		avoidMidTail: nonEmpty,
		whyRare: nonEmpty,
	},
};

const assignments = lenses.map((lens, index) => ({
	lens,
	peerLenses: lenses.filter((_, other) => other !== index),
	model: modelAt(index),
	label: ("seed-" + (index + 1)).slice(0, 60),
}));

phase("scout");
const scouted = await parallel(assignments.map((item) => () => agent([
	"Collect one primary-source seed packet for Stage 0 of a competitive search.",
	"Goal: " + goal,
	"Assigned search lens (stay inside this source slice): " + item.lens,
	...(item.peerLenses.length ? ["Peer lenses covered by other scouts (do not duplicate these): " + item.peerLenses.join("; ")] : []),
	...(avoid.length ? ["Mid-tail defaults to reject: " + avoid.join("; ")] : []),
	...(localPaths.length ? ["Local repository paths to inspect alongside web search: " + localPaths.join(", ")] : []),
	"Use narrow search operators, filetype filters (such as filetype:pdf), date bounds, and citation chaining.",
	"Read primary sources directly. Reject generic blog summaries, SEO listicles, and recycled web tutorials.",
	"Return JSON with your lens, 1 to 5 primarySources (title, locator URL or local path, kind such as manual, paper, rfc, errata, trace, mailing-list, commit-log, or local-doc, and a concrete excerpt), one specific mechanismHint, one avoidMidTail note, and whyRare.",
].join("\n"), {
	schema: SEED_SCHEMA,
	label: item.label,
	...(item.model ? { model: item.model } : {}),
})));

const validSource = (source) => {
	if (!source || typeof source !== "object" || Array.isArray(source)) return null;
	const title = clean(source.title);
	const locator = clean(source.locator);
	const kind = clean(source.kind);
	const excerpt = clean(source.excerpt);
	return title && locator && kind && excerpt ? { title, locator, kind, excerpt } : null;
};

const candidates = [];
const rejected = [];
const seenHints = new Set();

for (let index = 0; index < assignments.length; index++) {
	const item = assignments[index];
	const raw = scouted[index];
	const model = item.model || "default";
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		rejected.push({ lens: item.lens, model, reason: "scout failed", seed: null, screen: null });
		continue;
	}
	const primarySources = Array.isArray(raw.primarySources) ? raw.primarySources.map(validSource).filter(Boolean) : [];
	const mechanismHint = clean(raw.mechanismHint);
	const avoidMidTail = clean(raw.avoidMidTail);
	const whyRare = clean(raw.whyRare);
	const lens = clean(raw.lens) || item.lens;
	if (primarySources.length === 0 || !mechanismHint || !avoidMidTail || !whyRare) {
		rejected.push({ lens, model, reason: "missing required primary-source fields", seed: raw, screen: null });
		continue;
	}
	const hintKey = normalizeKey(mechanismHint);
	if (seenHints.has(hintKey)) {
		rejected.push({ lens, model, reason: "duplicate mechanism hint", seed: { lens, primarySources, mechanismHint, avoidMidTail, whyRare }, screen: null });
		continue;
	}
	seenHints.add(hintKey);
	candidates.push({ index, lens, model, primarySources, mechanismHint, avoidMidTail, whyRare });
}

let screened = candidates.map(() => null);
if (verify && candidates.length > 0) {
	phase("screen");
	const angles = [
		"Check that every cited source is a primary source with a concrete locator and excerpt, not a generic blog summary or SEO tutorial.",
		"Check that mechanismHint is specific, actionable, and avoids the listed mid-tail defaults.",
		"Check that this seed proposes a distinct mechanism that does not collapse onto peer seeds.",
	];
	screened = await parallel(candidates.map((item, cIndex) => () => {
		const peerSummaries = candidates
			.filter((_, other) => other !== cIndex)
			.map((other) => other.lens + ": " + other.mechanismHint);
		const voters = angles.map((angle, vIndex) => {
			const vModel = modelAt(item.index + vIndex);
			return vModel ? { angle, model: vModel } : { angle };
		});
		return vote(VOTERS, [
			"Screen Stage 0 seed " + (item.index + 1) + " before Wave 1 begins.",
			"Goal: " + goal,
			"Assigned lens: " + item.lens,
			...(avoid.length ? ["Mid-tail defaults to reject: " + avoid.join("; ")] : []),
			...(peerSummaries.length ? ["Peer candidate seeds (this seed must stay distinct): " + peerSummaries.join("; ")] : []),
			"Seed packet: " + JSON.stringify({
				lens: item.lens,
				primarySources: item.primarySources,
				mechanismHint: item.mechanismHint,
				avoidMidTail: item.avoidMidTail,
				whyRare: item.whyRare,
			}),
			"Reply verdict true only if the seed cites concrete primary sources, avoids mid-tail boilerplate, and offers a mechanism distinct from peer seeds.",
		].join("\n"), { voters, label: ("screen-seed-" + (item.index + 1)).slice(0, 50) });
	}));
}

const seeds = [];
for (let index = 0; index < candidates.length; index++) {
	const item = candidates[index];
	const screenResult = screened[index];
	const packet = {
		lens: item.lens,
		model: item.model,
		primarySources: item.primarySources,
		mechanismHint: item.mechanismHint,
		avoidMidTail: item.avoidMidTail,
		whyRare: item.whyRare,
		screen: screenResult,
	};
	if (verify && (!screenResult || screenResult.verdict !== true)) {
		const reasons = screenResult && Array.isArray(screenResult.votes)
			? screenResult.votes.filter((voteItem) => voteItem && voteItem.verdict === false && clean(voteItem.reason)).map((voteItem) => clean(voteItem.reason))
			: [];
		rejected.push({
			lens: item.lens,
			model: item.model,
			reason: reasons.length ? reasons.join("; ") : "screen vote did not approve seed",
			seed: packet,
			screen: screenResult,
		});
		continue;
	}
	seeds.push(packet);
}

return {
	goal,
	seeds,
	rejected,
};
