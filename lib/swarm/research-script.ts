/**
 * The script of the bundled /swarm-research (M3), as text. It plans a few
 * search angles, researches each on a flash worker with the web tools
 * (meta web: true), cross-checks every claim with vote(), and returns a
 * cited report: claims the check refuted are gone, claims no voter could
 * check are marked unverified. A summary by the main session's model
 * (synth) leads it, written only from the claims that stayed.
 */

/** Its most agents: the plan, 4 angles, 16 claims with 3 voters each, and the summary. */
export const RESEARCH_AGENTS = 1 + 4 + 16 * 3 + 1;

export const RESEARCH_SCRIPT = String.raw`export const meta = {
	name: "swarm-research",
	description: "Research one question on the web: several angles on flash workers, each claim cross-checked by three voters, a cited report",
	phases: ["plan", "search", "verify", "report"],
	web: true,
};

const MAX_ANGLES = 4, MAX_CLAIMS = 16, VOTERS = 3;
const question = args && typeof args.question === "string" ? args.question.trim() : "";
if (!question) throw new Error("swarm-research needs a question: args.question.");

const text = (max) => ({ type: "string", minLength: 1, maxLength: max });
const ANGLES = { type: "object", required: ["angles"], additionalProperties: false, properties: {
	angles: { type: "array", minItems: 1, maxItems: MAX_ANGLES, items: { type: "object", required: ["angle", "queries"], additionalProperties: false, properties: {
		angle: text(200), queries: { type: "array", minItems: 1, maxItems: 3, items: text(200) } } } } } };
const CLAIMS = { type: "object", required: ["claims"], additionalProperties: false, properties: {
	claims: { type: "array", maxItems: 6, items: { type: "object", required: ["claim", "sources"], additionalProperties: false, properties: {
		claim: text(400),
		sources: { type: "array", minItems: 1, maxItems: 3, items: { type: "object", required: ["url", "quote"], additionalProperties: false, properties: { url: text(500), quote: text(500) } } } } } } } };

phase("plan");
const plan = await agent([
	"Plan web research for the question below. Give at most " + MAX_ANGLES + " distinct angles that together answer it, each with one to three search queries. Do not search yet.",
	"Question: " + question,
].join("\n"), { model: "flash", schema: ANGLES, label: "plan", maxTurns: 2 });
const angles = plan && plan.angles.length ? plan.angles.slice(0, MAX_ANGLES) : [{ angle: question, queries: [question] }];

phase("search");
const found = await pipeline(angles, (angle, index) => agent([
	"Research one angle of a question on the web.",
	"Question: " + question,
	"Angle: " + angle.angle,
	"Queries to start with: " + angle.queries.join(" | "),
	"Search with your web search tool, then read the two or three best pages with your fetch or link tool.",
	"Return at most 6 claims that help answer the question from this angle. Each claim is one sentence of fact. Each source is a page you read: its URL and an exact quote from it that supports the claim. Use only what the pages say, and leave out what you could not confirm on a page.",
].join("\n"), { model: "flash", schema: CLAIMS, label: "angle " + (index + 1), maxTurns: 10 }));

// One claim once: the same words (case, spaces and punctuation aside) from two angles are one claim.
const key = (claim) => claim.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const claims = [];
const seen = new Set();
let duplicates = 0;
for (const result of found) {
	for (const claim of result ? result.claims : []) {
		const id = key(claim.claim);
		if (!id) continue;
		if (seen.has(id)) { duplicates++; continue; }
		seen.add(id);
		claims.push(claim);
	}
}
const checked = claims.slice(0, MAX_CLAIMS);

phase("verify");
const votes = await pipeline(checked, (claim, index) => vote(VOTERS, [
	"Check one claim against the sources cited for it.",
	"Claim: " + claim.claim,
	"Sources:",
	...claim.sources.map((source) => "- " + source.url + " (quote: " + JSON.stringify(source.quote) + ")"),
	"Open each URL with your fetch or link tool. Do not search for other sources.",
	"verdict true: a cited page clearly supports the claim as written. verdict false: the pages contradict it, the quote is not on the page, or it does not support the claim.",
	"If no cited page opens, reply verdict false with a reason that starts with UNVERIFIABLE:.",
].join("\n"), { model: "flash", label: "claim " + (index + 1), maxTurns: 6 }));

// A voter that could not open a page neither confirms nor refutes. Verified needs a majority of all the voters, so one page that
// steers one voter is not enough; more refutes than confirms removes the claim; anything else leaves it unverified.
const MAJORITY = Math.floor(VOTERS / 2) + 1;
const status = votes.map((result) => {
	const counted = (result ? result.votes : []).filter((one) => one && !(one.verdict === false && /^\s*UNVERIFIABLE/i.test(one.reason)));
	const yes = counted.filter((one) => one.verdict === true).length;
	const no = counted.length - yes;
	return yes >= MAJORITY && yes > no ? "verified" : no > yes ? "removed" : "unverified";
});

phase("report");
const kept = checked.map((claim, index) => ({ claim: claim.claim, sources: claim.sources, status: status[index] })).filter((claim) => claim.status !== "removed");
const urls = [];
// Each claim with its source numbers; the summary sees them with no claim numbers, so its brackets can only cite sources.
const cited = kept.map((claim) => {
	const refs = [];
	for (const source of claim.sources) {
		if (!urls.includes(source.url)) urls.push(source.url);
		const n = urls.indexOf(source.url) + 1;
		if (!refs.includes(n)) refs.push(n);
	}
	return claim.claim + " " + refs.map((n) => "[" + n + "]").join("") + " (" + claim.status + ")";
});
const lines = cited.map((line, index) => (index + 1) + ". " + line);
const count = (word) => status.filter((one) => one === word).length;
const summary = kept.length === 0 ? null : await agent([
	"Answer the question in at most 200 words, using only the claims below.",
	"Cite each fact with the source numbers in brackets that its claim shows, for example [2]. Use no other numbers in brackets.",
	"Write (unverified) after each fact that comes from a claim marked unverified. Add no other facts.",
	"Question: " + question,
	"",
	"Claims:",
	...cited.map((line) => "- " + line),
].join("\n"), { label: "summary", model: "synth", maxTurns: 1 });

const removed = count("removed");
const dropped = duplicates ? " (" + duplicates + " duplicate" + (duplicates === 1 ? "" : "s") + " dropped)" : "";
const unchecked = claims.length > checked.length ? " " + (claims.length - checked.length) + " more claims were not checked: the limit is " + MAX_CLAIMS + "." : "";
const answer = typeof summary === "string" && summary.trim() ? summary.trim() : kept.length ? "(The summary worker gave no answer; the checked claims follow.)" : "No claim survived the cross-check.";
return [
	"# " + question,
	"",
	answer,
	"",
	"## Claims",
	...(lines.length ? lines : ["(none)"]),
	"",
	"## Sources",
	...urls.map((url, index) => "[" + (index + 1) + "] " + url),
	"",
	"Cross-check: " + checked.length + " claims checked by " + VOTERS + " voters each" + dropped + ": " + count("verified") + " verified, " + count("unverified") + " unverified, " + removed + " removed because the check refuted " + (removed === 1 ? "it" : "them") + "." + unchecked,
].join("\n");
`;
