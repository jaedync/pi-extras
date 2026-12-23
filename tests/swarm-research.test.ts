/**
 * The bundled /swarm-research (M3): a script with meta web: true that plans
 * angles, researches each on flash workers, cross-checks every claim with
 * vote(), and returns a cited report without the claims that failed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { RESEARCH_AGENTS, RESEARCH_SCRIPT } from "../lib/swarm/research-script.ts";
import { runScript, type ScriptHost } from "../lib/swarm/sandbox.ts";
import { parseScript } from "../lib/swarm/script.ts";
import { setup, until } from "./support/swarm-ext-harness.ts";

test("the bundled script reads as a swarm script: its name, phases, web on, no clock", () => {
	const parsed = parseScript(RESEARCH_SCRIPT);
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	assert.equal(parsed.script.name, "swarm-research");
	assert.equal(parsed.script.web, true);
	assert.deepEqual(parsed.script.phases, ["plan", "search", "verify", "report"]);
	assert.ok(RESEARCH_AGENTS <= 64);
});

interface Call { kind: "agent" | "vote"; prompt: string; options: Record<string, unknown> }

/** A host with workers that answer by the kind of call: the plan, each angle, each claim's voters, the summary. */
function researchHost(verdicts: Record<string, Array<{ verdict: boolean; reason: string } | null>>) {
	const calls: Call[] = [];
	const value: ScriptHost = {
		agent: async (request) => {
			calls.push({ kind: "agent", prompt: request.prompt, options: request.options });
			const label = String(request.options.label ?? "");
			if (label === "plan") return { angles: [{ angle: "history", queries: ["when"] }, { angle: "flags", queries: ["which flag"] }] };
			if (label === "angle 1") return { claims: [
				{ claim: "The feature became stable in release 9.", sources: [{ url: "https://example.org/a", quote: "stable in 9" }] },
				{ claim: "It was added in release 2.", sources: [{ url: "https://example.org/b", quote: "added in 2" }] },
			] };
			if (label === "angle 2") return { claims: [
				{ claim: "The feature became  STABLE in release 9!", sources: [{ url: "https://example.org/c", quote: "dup" }] },
				{ claim: "The flag is --guard.", sources: [{ url: "https://example.org/a", quote: "--guard" }, { url: "https://example.org/d", quote: "use --guard" }] },
				{ claim: "Nobody can check this.", sources: [{ url: "https://example.org/e", quote: "x" }] },
				{ claim: "Only one voter saw it.", sources: [{ url: "https://example.org/f", quote: "y" }] },
			] };
			if (label === "summary") return "It became stable in release 9 [1], and the flag is --guard [1][2].";
			throw new Error(`unexpected agent ${label}`);
		},
		vote: async (request) => {
			calls.push({ kind: "vote", prompt: request.prompt, options: request.options });
			const claim = /Claim: (.*)/.exec(request.prompt)?.[1] ?? "";
			const votes = verdicts[claim] ?? [null, null, null];
			const counted = votes.filter((vote) => vote !== null);
			const yes = counted.filter((vote) => vote?.verdict).length;
			return { verdict: yes > counted.length - yes ? true : yes < counted.length - yes ? false : null, votes, unverified: votes.length - counted.length };
		},
		phase: () => undefined,
		log: () => undefined,
	};
	return { value, calls };
}

test("claims that fail the cross-check are removed, unverifiable ones are marked, and sources are numbered; verified needs a majority of the voters", async () => {
	const yes = { verdict: true, reason: "the page says so" };
	const no = { verdict: false, reason: "the page says release 3" };
	const blocked = { verdict: false, reason: "UNVERIFIABLE: the page did not load" };
	const h = researchHost({
		"The feature became stable in release 9.": [yes, yes, null],
		"It was added in release 2.": [no, no, yes],
		"The flag is --guard.": [yes, no, yes],
		"Nobody can check this.": [blocked, blocked, null],
		"Only one voter saw it.": [yes, blocked, null],
	});
	const parsed = parseScript(RESEARCH_SCRIPT);
	assert.ok(parsed.ok);
	const outcome = await runScript(parsed.script.body, { question: "When did the feature become stable, and which flag turns it on?" }, h.value).done;
	assert.ok(outcome.ok, outcome.ok ? "" : outcome.error);
	const report = String(outcome.value);
	assert.match(report, /^# When did the feature become stable, and which flag turns it on\?/);
	assert.match(report, /It became stable in release 9 \[1\]/);
	assert.match(report, /1\. The feature became stable in release 9\. \[1\] \(verified\)/);
	assert.match(report, /2\. The flag is --guard\. \[1\]\[2\] \(verified\)/);
	assert.match(report, /3\. Nobody can check this\. \[3\] \(unverified\)/);
	assert.match(report, /4\. Only one voter saw it\. \[4\] \(unverified\)/, "one yes of three is no majority (review M3 round 1, M3)");
	assert.doesNotMatch(report, /added in release 2/);
	assert.match(report, /\[1\] https:\/\/example\.org\/a\n\[2\] https:\/\/example\.org\/d\n\[3\] https:\/\/example\.org\/e\n\[4\] https:\/\/example\.org\/f/);
	assert.match(report, /Cross-check: 5 claims checked by 3 voters each \(1 duplicate dropped\): 2 verified, 2 unverified, 1 removed because the check refuted it\./);
	const votes = h.calls.filter((call) => call.kind === "vote");
	assert.equal(votes.length, 5);
	assert.ok(votes.every((call) => call.options.model === "flash"));
	assert.match(votes[0]?.prompt ?? "", /https:\/\/example\.org\/a/);
	const summary = h.calls.find((call) => call.options.label === "summary");
	assert.doesNotMatch(summary?.prompt ?? "", /added in release 2/, "a refuted claim never reaches the summary");
	assert.match(summary?.prompt ?? "", /^- Nobody can check this\. \[3\] \(unverified\)$/m);
	assert.doesNotMatch(summary?.prompt ?? "", /^\d+\. /m, "the summary sees no claim numbers, so its brackets can only be source numbers");
});

test("a question is required", async () => {
	const parsed = parseScript(RESEARCH_SCRIPT);
	assert.ok(parsed.ok);
	const outcome = await runScript(parsed.script.body, { question: "  " }, researchHost({}).value).done;
	assert.equal(outcome.ok, false);
	assert.match(outcome.ok ? "" : outcome.error, /needs a question/);
});

test("/swarm-research <question> starts the bundled script at once with web on", async () => {
	const s = setup();
	try {
		s.swarm.attach(s.ctx as never);
		const command = s.commands.get("swarm-research");
		assert.ok(command);
		await command.handler("   ", s.ctx);
		assert.match(s.notes.at(-1) ?? "", /Usage: \/swarm-research <question>/);
		await command.handler("Which flag turns the guard on?", s.ctx);
		const plan = s.plans().at(-1) ?? "";
		assert.match(plan, /^Swarm swarm-research: /);
		assert.match(plan, /Script: bundled \/swarm-research/);
		assert.match(plan, /Web: on: workers may search and fetch web pages/);
		assert.match(plan, /Agents: at most 54 \(what the script can start\), cap 128/);
		await until(() => s.workers().length === 1, "the plan worker");
		assert.match(s.workers()[0]?.task ?? "", /Which flag turns the guard on\?/);
		await s.swarm.registry.stopAll("the test ended", 50);
	} finally { await s.cleanup(); }
});
