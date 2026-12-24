/** `after`: a spawn that waits for other agents to end before its first run. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { MainMail } from "../lib/subagents/deliver.ts";
import { afterBlock, busyInGroup, isLinePlace, linePlace } from "../lib/subagents/after.ts";
import { ChildIndex } from "../lib/subagents/restore.ts";
import type { AgentRecord, MainDelivery } from "../lib/subagents/types.ts";
import { teamHarness } from "./support/team-harness.ts";

/** A harness whose children have session files on disk, so their reports are saved and named. */
function onDisk(options: Parameters<typeof teamHarness>[0] = {}) {
	const dir = mkdtempSync(join(tmpdir(), "subagents-after-"));
	const h = teamHarness({ sessionDir: dir, warn: () => undefined, ...options });
	const spawn = (task: string, extra: Parameters<typeof h.spawn>[1] = {}) => {
		const name = h.spawn(task, extra);
		writeFileSync(join(dir, `${name}.jsonl`), "");
		return name;
	};
	return { ...h, spawn, dir, done: async () => { await h.team.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const reports = (main: readonly MainDelivery[]) => main.filter((delivery): delivery is Extract<MainDelivery, { kind: "report" }> => delivery.kind === "report");

test("a spawn after another agent stays queued until it ends, then starts with its report's path", async () => {
	const h = onDisk();
	try {
		const impl = h.spawn("implement it", { name: "impl" });
		const review = h.spawn("review impl's change", { name: "review", after: ["impl"] });
		await tick();
		assert.equal(h.team.get(review)!.state, "queued");
		assert.equal(h.team.get(review)!.activity, "after impl", "the widget shows what it waits for");
		assert.equal(h.calls.get(review), undefined, "nothing launched yet");
		h.lastCall(impl).finish("Implemented.");
		await tick(); await tick();
		assert.equal(h.team.get(review)!.state, "running");
		const prompt = h.lastCall(review).text;
		assert.match(prompt, /^review impl's change\n\n/);
		const file = h.team.get(impl)!.reportFile!;
		assert.ok(file.endsWith("impl.run-1.report.md"), file);
		assert.ok(prompt.includes(`- impl finished. Report: ${file}`), prompt);
		assert.ok(!prompt.includes("Implemented."), "the report text stays out; the child reads what it needs");
	} finally { await h.done(); }
});

test("afterReports: false starts the spawn with the order and how each agent ended, but no report or session path", async () => {
	const h = onDisk();
	try {
		const impl = h.spawn("implement it", { name: "impl" });
		const blind = h.spawn("solve it on your own", { name: "blind", after: ["impl"], afterReports: false });
		assert.equal(h.team.get(blind)!.afterReports, false, "on the record, so a restore keeps it");
		await tick();
		h.lastCall(impl).finish("Implemented.");
		await tick(); await tick();
		const prompt = h.lastCall(blind).text;
		assert.ok(prompt.includes("- impl finished."), prompt);
		assert.doesNotMatch(prompt, /Report:|report\.md|session|\.jsonl|Read their reports/, "no path to read the other agent's work by");
		assert.ok(!prompt.includes("Implemented."));
	} finally { await h.done(); }
});

test("afterReports needs after", () => {
	const h = teamHarness();
	const result = h.team.spawn({ task: "x", parent: "main", model: "m", readOnly: false, fork: false, blocking: false, afterReports: false });
	assert.equal(result.ok, false);
	assert.match(result.ok ? "" : result.error, /afterReports goes with after/);
});

test("after is checked: unknown names, the spawner, and agents the spawner waits on are refused", async () => {
	const h = teamHarness({ maxDepth: 3 });
	const lead = h.spawn("lead the work", { name: "lead" });
	await tick();
	const refused = (parent: string, after: string[]) => {
		const result = h.team.spawn({ task: "x", parent, model: "m", readOnly: false, fork: false, blocking: false, after });
		assert.equal(result.ok, false);
		return result.ok ? "" : result.error;
	};
	assert.match(refused("main", ["ghost"]), /"ghost", which is not an agent\. Agents: main, lead\./);
	assert.match(refused("main", ["main"]), /can't name main: that is you/);
	assert.match(refused(lead, ["main"]), /"main", which is not an agent/);
	assert.match(refused(lead, [lead]), /can't name lead: that is you/);
	assert.ok(h.team.spawn({ name: "helper", task: "help", parent: lead, model: "m", readOnly: false, fork: false, blocking: false }).ok);
	await tick();
	assert.match(refused("helper", ["lead"]), /can't name lead: it waits for you/);
	assert.match(refused("main", Array.from({ length: 17 }, () => "lead")), /at most 16/);
	const twice = h.team.spawn({ name: "twice", task: "x", parent: "main", model: "m", readOnly: false, fork: false, blocking: false, after: [lead, lead] });
	assert.ok(twice.ok);
	assert.deepEqual(twice.record.after, ["lead"], "a name given twice is kept once");
	await h.team.close();
});

test("after is refused when the named agent can't end before the spawner does, through held spawns, subagents or owed answers", async () => {
	const h = teamHarness({ maxDepth: 2 });
	const impl = h.spawn("impl", { name: "impl" });
	h.spawn("review", { name: "review", after: [impl] });
	await tick();
	const docs = h.team.spawn({ name: "docs", task: "docs", parent: impl, model: "m", readOnly: false, fork: false, blocking: false, after: ["review"] });
	assert.match(docs.ok ? "" : docs.error, /after can't name review: it waits for you, directly or through other agents, so neither would end\./);
	const [x, a] = [h.spawn("x", { name: "x" }), h.spawn("a", { name: "a" })];
	h.spawn("q", { name: "q", after: [x] });
	await tick();
	assert.ok((await h.team.send(x, a, "What is the port?", { expectReply: true })).ok);
	const helper = h.team.spawn({ name: "helper", task: "help", parent: a, model: "m", readOnly: false, fork: false, blocking: false, after: ["q"] });
	assert.match(helper.ok ? "" : helper.error, /after can't name q: it waits for you/, "q waits for x, which waits for a's answer");
	assert.ok(h.team.spawn({ name: "fine", task: "f", parent: a, model: "m", readOnly: false, fork: false, blocking: false, after: [impl] }).ok, "impl does not wait for a");
	await h.team.close();
});

test("a failed, stopped or interrupted agent counts as ended, and the block says how each ended", () => {
	const base = { parent: "main", depth: 1, task: "t", model: "m", readOnly: false, fork: false, blocking: false, createdAt: 0, activity: null, toolCalls: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, runs: 1 } as const;
	const records = new Map<string, AgentRecord>([
		["a", { ...base, name: "a", state: "failed", error: "rate limited", reportFile: "/s/a.run-1.report.md" }],
		["b", { ...base, name: "b", state: "stopped", stopReason: "over its 60-minute budget", sessionFile: "/s/b.jsonl" }],
		["c", { ...base, name: "c", state: "interrupted" }],
		["e", { ...base, name: "e", state: "idle", budgetEnd: "over its $2.00 cost budget", sessionFile: "/s/e.jsonl" }],
	]);
	const block = afterBlock({ ...base, name: "d", state: "queued", runs: 0, after: ["a", "b", "c", "e"] }, (name) => records.get(name));
	assert.match(block, /- a failed: rate limited\. Report: \/s\/a\.run-1\.report\.md/);
	assert.match(block, /- b was stopped over its 60-minute budget\. No report; its session: \/s\/b\.jsonl/);
	assert.match(block, /- c was interrupted; that counts as ended, and it may resume later\. No report\./);
	assert.match(block, /- e reached its \$2\.00 cost budget and wrote a wrap-up report; its work may be incomplete\. No report; its session: \/s\/e\.jsonl/);
});

test("the block says when the report it names is an older run's, since the last run saved none", () => {
	const base = { parent: "main", depth: 1, task: "t", model: "m", readOnly: false, fork: false, blocking: false, createdAt: 0, activity: null, toolCalls: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } } as const;
	const records = new Map<string, AgentRecord>([["a", { ...base, name: "a", state: "stopped", runs: 3, reportFile: "/s/a.run-2.report.md" }]]);
	const block = afterBlock({ ...base, name: "d", state: "queued", runs: 0, after: ["a"] }, (name) => records.get(name));
	assert.match(block, /- a was stopped\. Its last run \(run 3\) saved no report; run 2's: \/s\/a\.run-2\.report\.md/);
});

test("an agent waiting for another holds no slot, and a stop while it waits just drops it", async () => {
	const h = teamHarness({ maxConcurrent: 1 });
	const first = h.spawn("first job", { name: "first" });
	const later = h.spawn("after first", { name: "later", after: [first] });
	const other = h.spawn("other job", { name: "other" });
	await tick();
	assert.deepEqual([first, later, other].map((name) => h.team.get(name)!.state), ["running", "queued", "queued"]);
	h.lastCall(first).finish("done");
	await tick(); await tick();
	assert.equal(h.team.get(later)!.state, "running", "it was first in line once its wait ended");
	assert.equal(h.team.get(later)!.activity === "after first", false);
	const third = h.spawn("waits on later", { name: "third", after: [later] });
	const stopped = await h.team.stop(third, { by: "main" });
	assert.equal(stopped?.state, "stopped");
	assert.ok(!h.launched.some((launch) => launch.name === third), "never launched");
	assert.equal(reports(h.main).some((delivery) => delivery.record.name === third), false, "its parent stopped it and has the record");
	await h.team.close();
});

test("the run's time budget starts when it starts, not while it waits", async () => {
	let now = 1_000;
	const h = teamHarness({ now: () => now });
	const first = h.spawn("first", { name: "first" });
	const later = h.spawn("later", { name: "later", after: [first] });
	await tick();
	now = 61_000;
	h.lastCall(first).finish("done");
	await tick(); await tick();
	assert.equal(h.team.get(later)!.createdAt, 1_000);
	assert.equal(h.team.get(later)!.startedAt, 61_000);
	await h.team.close();
});

test("a report that a waiting spawn of the same parent picks up still wakes that parent; so does a failure", async () => {
	const h = teamHarness();
	const impl = h.spawn("impl", { name: "impl" });
	h.spawn("review", { name: "review", after: [impl] });
	await tick();
	h.lastCall(impl).finish("Implemented.");
	await tick();
	// The owner's decision (2026-12-17): a report that starts the next agent is news too; main slept 62 min through one.
	assert.equal(reports(h.main).at(-1)?.record.name, impl);
	assert.equal(reports(h.main).at(-1)?.quiet, undefined, "main wakes; review starts with the report as well");
	const broken = h.spawn("broken", { name: "broken" });
	h.spawn("fix", { name: "fix", after: [broken] });
	await tick();
	h.lastCall(broken).fail(new Error("crashed"));
	await tick();
	assert.equal(reports(h.main).at(-1)?.record.name, broken);
	assert.equal(reports(h.main).at(-1)?.quiet, undefined, "a failure is news");
	await h.team.close();
});

test("no agent can ask a spawn that waits for its after agents a question; a note waits for its start", async () => {
	const h = teamHarness({ maxDepth: 2 });
	const impl = h.spawn("impl", { name: "impl" });
	const other = h.spawn("other", { name: "other" });
	h.spawn("review", { name: "review", after: [impl] });
	await tick();
	assert.ok(h.team.spawn({ name: "helper", task: "help", parent: impl, model: "m", readOnly: false, fork: false, blocking: false }).ok);
	await tick();
	for (const asker of [impl, "helper", other]) {
		const asked = await h.team.send(asker, "review", "Is this right?", { expectReply: true });
		assert.equal(asked.ok, false);
		assert.match(asked.ok ? "" : asked.error, /review has not started: it starts after impl ends\. Send a note instead \(no expectReply\); it reads it when it starts\./);
	}
	assert.deepEqual(await h.team.send(impl, "review", "fyi: see lib/x.ts"), { ok: true, delivered: "queued" });
	assert.deepEqual(await h.team.send("main", "review", "What will you check first?", { expectReply: true }), { ok: true, delivered: "queued" }, "main never waits, so it may ask");
	await h.team.close();
});

test("a question chain through a peer can't end at a waiting spawn, in either order", async () => {
	const h = teamHarness({ maxDepth: 2 });
	const [x, a] = [h.spawn("x", { name: "x" }), h.spawn("a", { name: "a" })];
	h.spawn("q", { name: "q", after: [x] });
	await tick();
	assert.ok((await h.team.send(x, a, "What is the port?", { expectReply: true })).ok);
	assert.equal((await h.team.send(a, "q", "What will you review?", { expectReply: true })).ok, false, "a waits for q, q for x, x for a");
	const b = h.spawn("b", { name: "b" });
	await tick();
	assert.equal((await h.team.send(b, "q", "What will you review?", { expectReply: true })).ok, false, "asked first, then x could ask b");
	await h.team.close();
});

test("a question to an agent that waits for the asker through a held spawn is refused; a note still goes", async () => {
	const h = teamHarness({ maxDepth: 2 });
	const [impl, lead, other] = [h.spawn("impl", { name: "impl" }), h.spawn("lead", { name: "lead" }), h.spawn("other", { name: "other" })];
	await tick();
	assert.ok(h.team.spawn({ name: "docs", task: "docs", parent: lead, model: "m", readOnly: false, fork: false, blocking: false, after: [impl] }).ok);
	await tick();
	const asked = await h.team.send(impl, lead, "Which API do you want?", { expectReply: true });
	assert.equal(asked.ok, false, "lead can't end before docs, docs starts after impl, and impl would wait for lead's answer");
	assert.match(asked.ok ? "" : asked.error, /^lead waits for you: docs, which it waits for, starts after you end\. A question could leave each of you waiting for the other\. Send a note instead \(no expectReply\)\.$/);
	assert.equal(h.team.get(impl)!.owed, undefined, "a refused question is owed nothing");
	assert.deepEqual(await h.team.send(impl, lead, "fyi: the API is v2"), { ok: true, delivered: "steered" });
	assert.ok((await h.team.send(other, lead, "Which API?", { expectReply: true })).ok, "lead does not wait for other");
	assert.ok((await h.team.send(lead, impl, "Which API will you ship?", { expectReply: true })).ok, "impl does not wait for lead");
	assert.equal((await h.team.send(impl, other, "Ask lead for me?", { expectReply: true })).ok, false, "other waits for lead's answer, lead for docs, docs for impl");
	h.lastCall(impl).finish("Done.");
	await tick(); await tick();
	assert.equal(h.team.get("docs")!.state, "running", "impl ended, so docs started");
	await h.team.close();
});

test("a question is not refused for a held spawn under an agent that owes an answer but no longer runs", async () => {
	const h = teamHarness({ maxDepth: 2 });
	const base = { parent: "main", depth: 1, model: "m", readOnly: false, fork: false, blocking: false, createdAt: 1, activity: null, toolCalls: 0,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, runs: 1 } as const;
	// b asked c before a restart; c is paused, so b no longer waits for it (team.ts waitsFor). c's subagent q starts after a ends.
	h.team.restore([
		{ ...base, name: "a", task: "a", state: "running" },
		{ ...base, name: "b", task: "b", state: "running", owed: ["c"] },
		{ ...base, name: "c", task: "c", state: "interrupted" },
		{ ...base, name: "q", task: "q", parent: "c", depth: 2, state: "queued", runs: 0, after: ["a"] },
	]);
	const asked = h.team.send("a", "b", "Which file?", { expectReply: true });
	const early = await Promise.race([asked, new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 50))]);
	assert.ok(early === "waiting" || early.ok, early === "waiting" || early.ok ? "" : early.error);
	await h.team.close();
});

test("a spawn waiting for its after agents does not keep its group's reports waiting", () => {
	const base = { parent: "main", depth: 1, task: "t", model: "m", readOnly: false, fork: false, blocking: false, createdAt: 0, activity: null, toolCalls: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, runs: 0, group: "g" } as const;
	const records: AgentRecord[] = [
		{ ...base, name: "old", state: "running", group: "earlier", runs: 1 },
		{ ...base, name: "done", state: "idle", runs: 1 },
		{ ...base, name: "held", state: "queued", after: ["old"] },
	];
	assert.equal(busyInGroup(records, "g", "done"), false, "held waits for old, so the group has nothing working");
	assert.equal(busyInGroup(records.map((r) => (r.name === "old" ? { ...r, state: "idle" as const } : r)), "g", "done"), true, "once old ended it is about to work");
});

test("a spawn of the group that starts with a report does not keep that report waiting", () => {
	const base = { parent: "main", depth: 1, task: "t", model: "m", readOnly: false, fork: false, blocking: false, createdAt: 0, activity: null, toolCalls: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, runs: 0, group: "g" } as const;
	const impl: AgentRecord = { ...base, name: "impl", state: "idle", runs: 1, endedAt: 100 };
	const review: AgentRecord = { ...base, name: "review", state: "queued", after: ["impl"] };
	// The report would wait for review's whole run (up to groupWaitMs), while review only starts because impl ended.
	assert.equal(busyInGroup([impl, review], "g", "impl"), false, "queued, about to start with impl's report");
	assert.equal(busyInGroup([impl, { ...review, state: "running", runs: 1, startedAt: 100 }], "g", "impl"), false, "its first run started with impl's report");
	assert.equal(busyInGroup([impl, { ...review, state: "running", runs: 2, startedAt: 100 }], "g", "impl"), true, "a later run is other work");
	// Main resumed impl after review started; impl's second report did not start review.
	assert.equal(busyInGroup([{ ...impl, runs: 2, endedAt: 500 }, { ...review, state: "running", runs: 1, startedAt: 100 }], "g", "impl"), true, "a first run that an earlier report started");
	assert.equal(busyInGroup([impl, { ...review, name: "docs", after: ["other"] }, { ...base, name: "other", state: "idle", runs: 1 }], "g", "impl"), true, "a spawn after another agent still counts");
});

test("with a group wait, a report goes out at once when the only busy member is the spawn that it starts", async () => {
	const h = onDisk();
	const wakes: string[] = [];
	const mail = new MainMail({ batchMs: 5, groupWaitMs: 60_000, groupBusy: (group, except) => busyInGroup(h.team.list(), group, except), port: { send: (message, options) => { if (options.triggerTurn) wakes.push(message.content); } } });
	try {
		const impl = h.spawn("implement it", { name: "impl", group: "g" });
		const review = h.spawn("review it", { name: "review", group: "g", after: [impl] });
		await tick();
		h.lastCall(impl).finish("Implemented.");
		await tick();
		await tick();
		const report = reports(h.main).find((delivery) => delivery.record.name === impl)!;
		assert.equal(h.team.get(review)!.state, "running");
		mail.deliver(report);
		// The batch goes out now; a report held for its group would not.
		mail.flush();
		assert.equal(wakes.length, 1, "impl's report does not wait the 60 s group wait for review");
		assert.match(wakes[0]!, /Implemented\./);
	} finally { mail.dispose(); await h.done(); }
});

test("after is kept in the index and a restored spawn that never ran waits again", async () => {
	const dir = mkdtempSync(join(tmpdir(), "subagents-after-index-"));
	try {
		const h = teamHarness({ sessionDir: dir });
		h.spawn("first", { name: "first" });
		h.spawn("later", { name: "later", after: ["first"], afterReports: false });
		await tick();
		const index = new ChildIndex(dir, "parent", dir);
		index.save(h.team.list());
		await h.team.close();
		const loaded = new ChildIndex(dir, "parent", dir).load(() => undefined);
		assert.deepEqual(loaded.find((record) => record.name === "later")?.after, ["first"]);
		assert.equal(loaded.find((record) => record.name === "later")?.afterReports, false, "afterReports is kept too");
		const again = teamHarness();
		again.team.restore([{ ...loaded.find((r) => r.name === "first")!, state: "interrupted" }, { ...loaded.find((r) => r.name === "later")!, state: "interrupted" }]);
		assert.deepEqual(await again.team.send("main", "first", "Continue"), { ok: true, delivered: "resumed" });
		assert.deepEqual(await again.team.send("main", "later", "Continue"), { ok: true, delivered: "resumed" });
		await tick(); await tick();
		assert.equal(again.team.get("later")!.state, "queued", "first runs again, so later waits");
		again.lastCall("first").finish("done");
		await tick(); await tick();
		assert.match(again.lastCall("later").text, /- first finished\./);
		await again.team.close();
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the subagent tool passes after on and says the spawn waits", async () => {
	const { subagentTool } = await import("../lib/subagents/tools.ts");
	const h = teamHarness();
	const luna = { ref: "openai-codex/gpt-6-luna", model: { provider: "openai-codex", id: "gpt-6-luna", name: "GPT-6 Luna" } };
	const tool = subagentTool({ team: h.team, allowed: [luna as never], fallbackModel: luna.ref, thinking: {}, modelTable: "", guide: "", replyTimeoutMs: 60_000, now: Date.now }, "main");
	const properties = (tool.parameters as { properties: Record<string, { description?: string }> }).properties;
	assert.match(properties.after?.description ?? "", /must end first/);
	h.spawn("impl", { name: "impl" });
	const result = await (tool.execute as any)("id", { task: "Review impl", name: "review", after: ["impl"] }, undefined, undefined);
	assert.match(result.content[0].text, /It waits for impl to end, then starts\./);
	assert.deepEqual(h.team.get("review")?.after, ["impl"]);
	await assert.rejects((tool.execute as any)("id", { task: "x", after: ["nobody"] }, undefined, undefined), /"nobody", which is not an agent/);
	await h.team.close();
});

test("wait: true with after is refused: the caller could not answer a question from an agent the spawn waits for", async () => {
	const { subagentTool } = await import("../lib/subagents/tools.ts");
	const h = teamHarness();
	const luna = { ref: "openai-codex/gpt-6-luna", model: { provider: "openai-codex", id: "gpt-6-luna", name: "GPT-6 Luna" } };
	const tool = subagentTool({ team: h.team, allowed: [luna as never], fallbackModel: luna.ref, thinking: {}, modelTable: "", guide: "", replyTimeoutMs: 60_000, now: Date.now }, "main");
	h.spawn("impl", { name: "impl" });
	await assert.rejects((tool.execute as any)("id", { task: "Check impl", name: "check", after: ["impl"], wait: true }, undefined, undefined),
		/wait: true can't go with after: the agents it waits for may need an answer from you first\. Leave out wait; its report arrives as a message\./);
	assert.equal(h.team.get("check"), undefined, "nothing was recorded");
	await h.team.close();
});

test("a place in line reads as one, and only that does", () => {
	assert.equal(linePlace(1), "next in line for a slot");
	assert.equal(linePlace(2), "2nd in line for a slot");
	assert.equal(linePlace(13), "13th in line for a slot");
	assert.equal(linePlace(22), "22nd in line for a slot");
	assert.equal(isLinePlace(linePlace(3)), true);
	assert.equal(isLinePlace("switching to anthropic/claude-opus-5-5"), false);
});
