import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate as tick, setTimeout as sleep } from "node:timers/promises";

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check() && Date.now() < deadline) {
		await sleep(5);
	}
	if (!check()) {
		throw new Error(`waitFor timed out after ${timeoutMs}ms`);
	}
}
import type { HostState, ParkedHost } from "../lib/subagents/contract.ts";
import { HOST_VERSION } from "../lib/subagents/contract.ts";
import { closingHost, parkHost, takeParked } from "../lib/subagents/host.ts";
import { serveSession } from "../lib/subagents/serve.ts";
import type { IndexIO } from "../lib/subagents/restore.ts";
import { hostHarness } from "./support/host-harness.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function setup() {
	const h = hostHarness();
	cleanups.push(h.cleanup);
	return h;
}

const index = (file: string) => JSON.parse(readFileSync(file, "utf8")) as { shutdown?: string; shutdownOwner?: string; records: Array<{ name: string; state: string; interruptedBy?: string; report?: string; restored?: boolean }> };

test("while Pi reloads, a report waits for the next module and reaches main once", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const h = setup();
	const first = h.portsFor("first");
	const host = h.open(first);
	cleanups.push(() => host.close());
	const name = h.spawn(host, "Count files");
	await tick();
	host.park();
	h.call(name).finish("Counted 3.");
	await host.team.whenDone(name);
	t.mock.timers.tick(20);
	assert.deepEqual(h.reports(first, name), [], "nothing goes to the module Pi is replacing");
	assert.equal(host.quiet(), false, "the report has not reached main");
	const second = h.portsFor("second");
	host.rebind(second.ports);
	t.mock.timers.tick(20);
	assert.equal(h.reports(second, name).length, 1);
	assert.equal(h.reports(first, name).length, 0);
});

test("a launch while Pi reloads waits for the next module's launcher", async () => {
	const h = setup();
	const first = h.portsFor("first");
	const host = h.open(first);
	cleanups.push(() => host.close());
	host.park();
	const name = h.spawn(host, "Start during the gap");
	await waitFor(() => host.team.get(name)?.state === "starting");
	assert.equal(host.team.get(name)?.state, "starting", "waiting for a launcher");
	assert.deepEqual(first.launched, [], "the old module's code does not start it");
	const second = h.portsFor("second");
	host.rebind(second.ports);
	await tick(); await tick();
	assert.deepEqual(second.launched, [name]);
	assert.equal(h.call(name).launcher, "second");
});

test("a child's question to main crosses the reload: main's answer through the next module reaches it", async () => {
	const h = setup();
	const first = h.portsFor("first");
	const host = h.open(first);
	cleanups.push(() => host.close());
	const name = h.spawn(host, "Ask main something");
	await tick();
	const asked = host.team.send(name, "main", "Which branch?", { expectReply: true });
	await waitFor(() => host.team.get(name)?.state === "asking");
	assert.equal(host.team.get(name)?.state, "asking");
	host.park();
	const second = h.portsFor("second");
	host.rebind(second.ports);
	assert.deepEqual(await host.team.send("main", name, "release/2.0"), { ok: true, delivered: "replied" });
	assert.deepEqual(await asked, { ok: true, delivered: "replied", reply: "release/2.0" });
	assert.equal(host.team.get(name)?.state, "running");
	assert.equal(first.sent.filter(({ message }) => message.customType === "subagent-message").length, 1, "the question went out before the reload");
});

test("notices while Pi reloads are kept for the next module, up to a limit, and the rest are counted", async () => {
	const h = setup();
	const first = h.portsFor("first");
	const host = h.open(first);
	cleanups.push(() => host.close());
	host.park();
	for (let i = 0; i < 25; i++) host.ports.notify(`notice ${i}`, "warning");
	assert.deepEqual(first.notices, []);
	const second = h.portsFor("second");
	host.rebind(second.ports);
	assert.equal(second.notices.length, 21);
	assert.equal(second.notices[0], "notice 0");
	assert.match(second.notices.at(-1)!, /5 more notices came during \/reload and were dropped/);
});

test("a session is not current while parked, so a child that pauses then lets it go at once", async () => {
	const h = setup();
	const first = h.portsFor("first");
	const host = h.open(first);
	cleanups.push(() => host.close());
	const name = h.spawn(host, "Work across the reload");
	await tick();
	host.park();
	h.call(name).finish("Done.");
	await host.team.whenDone(name);
	await tick();
	assert.deepEqual(h.disposed, [name], "its next run starts on the next module's code");
});

test("a resume reads the scope at that moment: a model that left it continues on the current default", async () => {
	const h = setup();
	const first = h.portsFor("first");
	const choice = (id: string) => ({ ref: `faux/${id}`, model: { id, provider: "faux" } });
	let scope = { allowed: [choice("cheap")], fallbackModel: "faux/cheap" };
	Object.assign(first.ports, { models: () => scope });
	const host = h.open(first);
	const name = h.spawn(host, "Look");
	await tick();
	h.call(name).finish("Seen.");
	await host.team.whenDone(name);
	// A host from the index holds no session, so the next message resumes the child from its file.
	await host.close("quit");
	const reopened = h.open(first);
	cleanups.push(() => reopened.close());
	// /scoped-models took faux/cheap out after the host opened.
	scope = { allowed: [choice("other")], fallbackModel: "faux/other" };
	const sent = await reopened.team.send("main", name, "Look again.");
	assert.equal(sent.ok && sent.delivered, "resumed");
	assert.equal(reopened.team.get(name)?.model, "faux/other");
	assert.match(first.notices.join("\n"), /Model faux\/cheap is not available now, running on faux\/other/);
});

test("the host is quiet only when nothing is live and all mail has reached main, been seen and been replied to", async () => {
	const h = setup();
	const first = h.portsFor("first");
	const host = h.open(first);
	cleanups.push(() => host.close());
	assert.equal(host.quiet(), true);
	const name = h.spawn(host, "Look");
	assert.equal(host.quiet(), false, "queued");
	await tick();
	assert.equal(host.quiet(), false, "running");
	h.call(name).finish("Seen.");
	await host.team.whenDone(name);
	assert.equal(host.quiet(), false, "its report is batched");
	await waitFor(() => h.reports(first, name).length >= 1);
	const [report] = h.reports(first, name);
	assert.ok(report);
	assert.equal(host.quiet(), false, "sent, but main has not shown it yet");
	const id = (report.message.details as { id: string }).id;
	// message_end: the report started main's turn, so main owes it a reply (formal/subagents-mail, F1).
	host.mail.acknowledge(id);
	assert.equal(host.quiet(), false, "main has not replied after it yet");
	// turn_end: main's reply comes after the report.
	host.mail.answered([
		{ type: "custom_message", customType: report.message.customType, details: report.message.details },
		{ type: "message", message: { role: "assistant", stopReason: "stop" } },
	]);
	assert.equal(host.quiet(), true);
});

test("a parked host nobody claims closes as a reload did before: interrupted, saved, and resumed by the next start", async () => {
	const h = setup();
	const first = h.portsFor("first");
	const host = h.open(first);
	const name = h.spawn(host, "Keep working");
	await tick();
	const session = {};
	const logs: string[] = [];
	host.park();
	parkHost(session, host, { timeoutMs: 20, log: (message) => logs.push(message) });
	await waitFor(() => logs.length > 0);
	await closingHost(session);
	assert.equal(takeParked(session), undefined, "it is off the shelf");
	assert.match(logs.join("\n"), /no module took over the subagents within 0\.02 s/);
	const saved = index(h.indexFile);
	assert.equal(saved.shutdown, "reload");
	assert.equal(saved.records[0]?.state, "interrupted");
	assert.equal(saved.records[0]?.interruptedBy, "reload");
	const next = h.portsFor("next");
	const reopened = h.open(next);
	cleanups.push(() => reopened.close());
	await reopened.restore("reload");
	await tick(); await tick();
	assert.deepEqual(next.launched, [name], "the next start resumes it, as after any reload before");
	assert.match(h.call(name).text, /Continue your interrupted task/);
});

test("claiming a parked host ends its timeout and exit watch", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const h = setup();
	const host = h.open(h.portsFor("first"));
	cleanups.push(() => host.close());
	const session = {};
	const exits = process.listenerCount("exit");
	parkHost(session, host, { timeoutMs: 20, log: () => assert.fail("claimed in time") });
	assert.equal(process.listenerCount("exit"), exits + 1);
	const parked = takeParked(session)!;
	assert.equal(parked.version, HOST_VERSION);
	assert.equal(parked.claim(), host);
	assert.equal(process.listenerCount("exit"), exits);
	t.mock.timers.tick(40);
	assert.equal(host.quiet(), true, "still open");
});

test("an exit while parked interrupts the children and saves the index before anything is awaited", async () => {
	const h = setup();
	const host = h.open(h.portsFor("first"));
	h.spawn(host, "Still working");
	await tick();
	const session = {};
	const before = new Set(process.listeners("exit"));
	parkHost(session, host, { log: () => undefined });
	const onExit = process.listeners("exit").find((listener) => !before.has(listener))!;
	(onExit as () => void)();
	const saved = index(h.indexFile);
	assert.equal(saved.shutdown, "quit");
	assert.equal(saved.records[0]?.state, "interrupted");
	assert.equal(process.listenerCount("exit"), before.size, "it watches only once");
	assert.equal(takeParked(session), undefined);
});

test("a signal while parked records the interrupted runs, and the host can't be taken over after it", async () => {
	const h = setup();
	const host = h.open(h.portsFor("first"));
	cleanups.push(() => host.close());
	h.spawn(host, "Working when the signal comes");
	await tick();
	host.park();
	// Another listener, as Pi has one, so the recorder does not end this process.
	const keep = () => undefined;
	process.on("SIGTERM", keep);
	try { process.emit("SIGTERM"); } finally { process.off("SIGTERM", keep); }
	const saved = index(h.indexFile);
	assert.equal(saved.shutdown, "SIGTERM");
	assert.equal(saved.records[0]?.state, "interrupted");
	assert.equal(saved.records[0]?.interruptedBy, "signal");
	assert.throws(() => host.rebind(h.portsFor("second").ports), /closed/);
});

test("a host the next module can't use is closed with its own code", async () => {
	const h = setup();
	const host = h.open(h.portsFor("first"));
	h.spawn(host, "Old work");
	await tick();
	const session = {};
	parkHost(session, host, { log: () => undefined });
	const parked: ParkedHost = takeParked(session)!;
	await parked.close("reload");
	assert.equal(index(h.indexFile).records[0]?.interruptedBy, "reload");
	assert.equal((parked.claim() as HostState).quiet(), false, "closed");
});

test("a session start that fails before it takes over a parked host interrupts its children at once, not at the timeout", async () => {
	const closes: string[] = [];
	const parked: ParkedHost = { version: HOST_VERSION, claim: () => assert.fail("nothing is taken over"), close: async (reason) => { closes.push(reason); } };
	const ctx = { cwd: process.cwd(), get scopedModels(): never { throw new Error("no scoped models"); } };
	const sdk = { getAgentDir: () => process.cwd() };
	await assert.rejects(serveSession({ sdk, pi: {}, ctx, generation: 1, parked, route: () => "hold", teamChanged() {}, mailChanged() {}, currentGroup: () => "run-1-0" } as never), /no scoped models/);
	assert.deepEqual(closes, ["reload"]);
});

/** A child finishes while its host is parked, so its report waits for a module that never takes the host over. */
async function reportWhileParked(h: ReturnType<typeof setup>, t: { mock: { timers: { enable: (opts: { apis: ["setTimeout"] }) => void; tick: (ms: number) => void } } }, timeoutMs?: number) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const first = h.portsFor("first");
	const host = h.open(first);
	const name = h.spawn(host, "Count files");
	await tick();
	host.park();
	const session = {};
	const logs: string[] = [];
	parkHost(session, host, { log: (message) => logs.push(message), ...(timeoutMs ? { timeoutMs } : {}) });
	h.call(name).finish("Counted 3.");
	await host.team.whenDone(name);
	// Advance past batchMs (1ms) so MainMail's batch timer fires while parked, proving park() holds it.
	t.mock.timers.tick(5);
	assert.deepEqual(h.reports(first, name), [], "held while parked");
	return { first, host, name, session, logs };
}

/** The next start of the session, as after a fallback: it opens the index and restores; its mail is `module`'s. */
async function nextStart(
	h: ReturnType<typeof setup>,
	label: string,
	t?: { mock: { timers: { tick: (ms: number) => void } } },
	waitForReport?: string,
) {
	const module = h.portsFor(label);
	const host = h.open(module);
	await host.restore("reload");
	if (t) {
		t.mock.timers.tick(20);
	} else if (waitForReport) {
		await waitFor(() => h.reports(module, waitForReport).length > 0);
	} else {
		for (let i = 0; i < 4; i++) await tick();
	}
	await host.close();
	return module;
}

for (const [fallback, end] of [
	["a closing fallback (version mismatch, failed takeover, failed start)", async (_host: HostState, session: object) => { await takeParked(session)!.close("reload"); }],
	["an exit", async () => { (process.listeners("exit").at(-1) as () => void)(); await tick(); }],
] as const) {
	test(`mail held while parked reaches main once after ${fallback}`, async (t) => {
		const h = setup();
		const { name, host, session } = await reportWhileParked(h, t);
		await end(host, session);
		const next = await nextStart(h, "next", t, name);
		assert.equal(h.reports(next, name).length, 1, "the next start posts it");
		assert.equal(h.reports(next, name)[0]!.options.triggerTurn, true, "and wakes main, as the report would have");
		const later = await nextStart(h, "later", t);
		assert.equal(h.reports(later, name).length, 0, "only once");
	});
}

test("mail held while parked reaches main once after the parked host times out", async (t) => {
	const h = setup();
	const { name, session, logs } = await reportWhileParked(h, t, 10);
	t.mock.timers.tick(10);
	assert.ok(logs.length > 0, "parked host timeout should fire after 10ms");
	await closingHost(session);
	const next = await nextStart(h, "next", t, name);
	assert.equal(h.reports(next, name).length, 1);
	assert.equal(h.reports(await nextStart(h, "later", t), name).length, 0);
});

test("a host that closes while bound hands main the mail it still holds, without waking it, and keeps none of it", async () => {
	const h = hostHarness({ batchMs: 60_000 });
	cleanups.push(h.cleanup);
	const first = h.portsFor("first");
	const host = h.open(first);
	const name = h.spawn(host, "Count files");
	await tick();
	h.call(name).finish("Counted 3.");
	await host.team.whenDone(name);
	assert.equal(h.reports(first, name).length, 0, "still batched");
	await host.close("quit");
	assert.equal(h.reports(first, name).length, 1);
	assert.deepEqual(h.reports(first, name)[0]!.options, { triggerTurn: false }, "a session that ends starts no turn");
	assert.equal(h.reports(await nextStart(h, "next"), name).length, 0);
});

/** A Pi that restarts takes no mail (serve.ts), so its close keeps the report of `name`. */
async function reportKeptForRestart() {
	const h = hostHarness({ batchMs: 60_000 });
	cleanups.push(h.cleanup);
	const first = h.portsFor("first");
	first.ports.send = () => { throw new Error("Pi restarts"); };
	const host = h.open(first);
	const name = h.spawn(host, "Count files");
	await tick();
	h.call(name).finish("Counted 3.");
	await host.team.whenDone(name);
	await host.close("quit");
	return { h, name };
}

test("a kept report wakes main in the Pi that comes soon after, and is a quiet note in one that comes much later", async (t) => {
	for (const [minutes, wakes] of [[9, true], [11, false]] as const) {
		const { h, name } = await reportKeptForRestart();
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() + minutes * 60_000 });
		const next = await nextStart(h, "next");
		t.mock.timers.reset();
		assert.deepEqual(h.reports(next, name).map(({ options }) => options.triggerTurn), [wakes], `after ${minutes} min`);
	}
});

test("a kept report stays on disk until main's session has it, so a Pi that is killed first does not lose it", async () => {
	const { h, name } = await reportKeptForRestart();
	const killed = h.portsFor("killed");
	const branch: unknown[] = [];
	const release = () => undefined;
	await h.open(killed, { lease: release, branch }).restore("startup");
	const next = h.portsFor("next");
	await h.open(next, { lease: release, branch }).restore("startup");
	assert.equal(h.reports(next, name).length, 1, "the killed Pi had not saved it");
	branch.push({ type: "custom_message", customType: "subagent-report", details: h.reports(killed, name)[0]!.message.details });
	const last = h.portsFor("last");
	await h.open(last, { lease: release, branch }).restore("startup");
	assert.equal(h.reports(last, name).length, 0, "the session has it");
});

test("a start after a parked host timed out waits for its close to let go of the lease, so it can open the index", async () => {
	const h = setup();
	const first = h.portsFor("first");
	// A child whose abort waits on an explicit gate, as a tool that cleans up does.
	let releaseAbort!: () => void;
	const abortGate = new Promise<void>((resolve) => { releaseAbort = resolve; });
	const launch = first.ports.launcher.launch;
	const slow = { ...first.ports, launcher: { ...first.ports.launcher, launch: async (...args: Parameters<typeof launch>) => ({ ...(await launch(...args)), abort: () => abortGate }) } };
	const host = h.open({ ...first, ports: slow });
	h.spawn(host, "Slow to stop");
	await tick();
	host.park();
	const session = {};
	let timedOut = false;
	parkHost(session, host, { timeoutMs: 10, log: () => { timedOut = true; } });
	await waitFor(() => timedOut);
	assert.equal(takeParked(session), undefined, "the timeout took it off the shelf");
	assert.throws(() => h.open(h.portsFor("too-soon")), /already owned/, "its close still holds the lease");
	releaseAbort();
	await closingHost(session);
	const next = h.open(h.portsFor("next"));
	cleanups.push(() => next.close());
	assert.equal(next.team.list()[0]?.state, "interrupted");
});

/**
 * A child asks main while its host is parked, and the takeover falls back:
 * the child is interrupted with its question unanswered, and the next start
 * (`reason`) restores it under `policy` and posts the question it kept.
 */
async function questionAcrossFallback(policy: "notify" | "reload" | "always", reason: string) {
	const h = hostHarness({ resumePolicy: policy });
	cleanups.push(h.cleanup);
	const host = h.open(h.portsFor("first"));
	const name = h.spawn(host, "Ask main something");
	await tick();
	host.park();
	const session = {};
	parkHost(session, host, { log: () => undefined });
	const asked = host.team.send(name, "main", "Which branch?", { expectReply: true });
	await waitFor(() => host.team.get(name)?.state === "asking");
	await takeParked(session)!.close("reload");
	assert.equal((await asked).ok, false, "its wait ended with the interruption");
	const next = h.portsFor("next");
	const reopened = h.open(next);
	cleanups.push(() => reopened.close());
	await reopened.restore(reason);
	await waitFor(() => next.sent.some(({ message }) => (message.details as { kind?: string }).kind === "question"));
	const posted = next.sent.map(({ message, options }) => ({ type: message.customType, kind: (message.details as { kind?: string }).kind, content: message.content, wakes: options.triggerTurn }));
	const question = posted.find((item) => item.kind === "question");
	assert.ok(question, "the kept question is posted");
	assert.deepEqual(posted.map((item) => item.type), ["subagent-restore", "subagent-message"], "after the restore notice");
	assert.match(question.content, /Which branch\?/);
	assert.match(question.content, /asked this before it was interrupted/);
	return { h, name, reopened, question };
}

test("under resumePolicy notify, a kept question from a paused child does not wake main, and main's answer waits in its inbox", async () => {
	const { name, reopened, question } = await questionAcrossFallback("notify", "reload");
	assert.equal(question.wakes, false);
	assert.match(question.content, /paused/);
	const answer = await reopened.team.send("main", name, "release/2.0");
	assert.equal(answer.ok && answer.delivered, "inbox");
	assert.equal(reopened.team.get(name)?.state, "interrupted", "the answer resumes nothing");
	assert.match(reopened.team.get(name)?.inbox?.join("\n") ?? "", /release\/2\.0/);
	const again = await reopened.team.send("main", name, "Go on now.");
	assert.equal(again.ok && again.delivered, "resumed", "a later message from main resumes it, as for any paused child");
});

test("under resumePolicy reload, a child a /reload paused resumes, and its kept question reaches main with the answer going to its new run", async () => {
	const { name, reopened, question } = await questionAcrossFallback("reload", "reload");
	assert.equal(question.wakes, true);
	assert.match(question.content, /resumed/);
	await waitFor(() => ["queued", "starting", "running"].includes(reopened.team.get(name)?.state ?? ""));
	assert.ok(["queued", "starting", "running"].includes(reopened.team.get(name)!.state));
	const answer = await reopened.team.send("main", name, "release/2.0");
	assert.equal(answer.ok && answer.delivered, "steered");
});

test("under resumePolicy reload, after a restart the child stays paused: its kept question does not wake main, and an answer resumes it", async () => {
	const { name, reopened, question } = await questionAcrossFallback("reload", "startup");
	assert.equal(question.wakes, false);
	assert.match(question.content, /paused/);
	const answer = await reopened.team.send("main", name, "release/2.0");
	assert.equal(answer.ok && answer.delivered, "resumed");
});

test("under resumePolicy always, the child resumes after a restart, and its kept question reaches main with the answer going to its new run", async () => {
	const { name, reopened, question } = await questionAcrossFallback("always", "startup");
	assert.equal(question.wakes, true);
	await waitFor(() => reopened.team.get(name)?.state === "running");
	const answer = await reopened.team.send("main", name, "release/2.0");
	assert.equal(answer.ok && answer.delivered, "steered");
});

/** A run log that can't be written, so the interruptions a close records each give a warning. */
function brokenRunLog(h: ReturnType<typeof setup>): void {
	mkdirSync(join(h.dir, "agent", "subagents", "runs.jsonl"), { recursive: true });
}

test("warnings while a bound host closes still reach the module that serves it", async () => {
	const h = setup();
	const first = h.portsFor("first");
	const host = h.open(first);
	h.spawn(host, "Working at the quit");
	await tick();
	brokenRunLog(h);
	await host.close("quit");
	assert.match(first.notices.join("\n"), /could not write the run log/);
});

test("warnings while a parked host closes go to its log, and an index it can't save does not fail the close", async () => {
	const h = setup();
	const host = h.open(h.portsFor("first"));
	h.spawn(host, "Working at the fallback");
	await tick();
	const logged: string[] = [];
	host.park((message) => logged.push(message));
	const session = {};
	parkHost(session, host, { log: (message) => logged.push(message) });
	brokenRunLog(h);
	// The index can't be replaced: its path is a directory now.
	rmSync(h.indexFile, { force: true });
	mkdirSync(h.indexFile);
	await takeParked(session)!.close("reload");
	assert.match(logged.join("\n"), /could not write the run log/);
	assert.match(logged.join("\n"), /could not save/);
});

test("under resumePolicy notify, an answer is held only while the child is still interrupted: once the user resumed it, main's message starts a run", async () => {
	const { h, name, reopened } = await questionAcrossFallback("notify", "reload");
	const resumed = await reopened.team.send("user", name, "Carry on.");
	assert.equal(resumed.ok && resumed.delivered, "resumed");
	await waitFor(() => reopened.team.get(name)?.state === "running");
	h.call(name).finish("Carried on.");
	await reopened.team.whenDone(name);
	assert.equal(reopened.team.get(name)?.state, "idle");
	const later = await reopened.team.send("main", name, "One more thing.");
	assert.equal(later.ok && later.delivered, "resumed", "not held in its inbox as if it were still paused");
	assert.equal(later.ok && later.notice, undefined);
});

/** A spawn that waits for impl, both interrupted by a /reload, with the index listing them in `order` and impl's record changed by `impl`. */
async function heldAcrossReload(order: "spawn first" | "impl first", impl: Record<string, unknown> = {}) {
	const h = setup();
	const host = h.open(h.portsFor("first"));
	h.spawn(host, "Implement", { name: "impl" });
	h.spawn(host, "Review", { name: "review", after: ["impl"] });
	await tick();
	await host.close("reload");
	const saved = JSON.parse(readFileSync(h.indexFile, "utf8"));
	const records = saved.records.map((record: { name: string }) => (record.name === "impl" ? { ...record, ...impl } : record));
	writeFileSync(h.indexFile, JSON.stringify({ ...saved, records: order === "spawn first" ? records.reverse() : records }));
	const next = h.portsFor("next");
	const reopened = h.open(next);
	cleanups.push(() => reopened.close());
	await reopened.restore("reload");
	await waitFor(() => next.launched.length > 0);
	return { h, next, reopened };
}

for (const order of ["spawn first", "impl first"] as const) {
	test(`after a restore, a spawn waits for an after agent that resumes too, in whatever order the index lists them (${order})`, async () => {
		const { h, next, reopened } = await heldAcrossReload(order);
		assert.deepEqual(next.launched, ["impl"], "only impl starts");
		assert.equal(reopened.team.get("review")?.state, "queued");
		assert.equal(reopened.team.get("review")?.activity, "after impl");
		const notice = next.sent.find(({ message }) => message.customType === "subagent-restore")!.message.content;
		assert.match(notice, order === "spawn first" ? /review: task Review[\s\S]*impl: task Implement/ : /impl: task Implement[\s\S]*review: task Review/, "the notice keeps the index's order");
		h.call("impl").finish("Implemented.");
		await waitFor(() => next.launched.includes("review"));
		assert.deepEqual(next.launched, ["impl", "review"]);
		assert.match(h.call("review").text, /- impl finished\./);
	});
}

test("after a restore, an after agent that stays paused still counts as ended", async () => {
	const { h, next, reopened } = await heldAcrossReload("spawn first", { autoResumeAttempts: 1 });
	assert.equal(reopened.team.get("impl")?.state, "interrupted", "its one automatic resume was used");
	assert.deepEqual(next.launched, ["review"]);
	assert.match(h.call("review").text, /- impl was interrupted; that counts as ended/);
});

test("a close waits for a background index write, so no write outlives the host", async () => {
	const h = setup();
	const host = h.open(h.portsFor("only"));
	h.spawn(host, "Count files");
	const writes = (globalThis as Record<symbol, { inFlight: Set<string> } | undefined>)[Symbol.for("pi-extras.subagents.index-writes.v1")];
	assert.ok(writes && writes.inFlight.size > 0, "the spawn started a background write");
	await host.close();
	assert.equal(writes.inFlight.size, 0, "the close ended with a write still in flight");
	assert.equal(index(h.indexFile).shutdown, "quit");
});

/** An index write that ends only when the test says so. */
function heldIndexWrites() {
	const held: Array<() => void> = [];
	const io: IndexIO = {
		writeDurable: (file, text) => new Promise<void>((resolve) => { held.push(() => { writeFileSync(file, text, { flag: "wx", mode: 0o600 }); resolve(); }); }),
	};
	return { io, held };
}

test("a close that saved lets go of the lease at once, not after a background write that can no longer land", async () => {
	const h = setup();
	const writes = heldIndexWrites();
	let released = false;
	const host = h.open(h.portsFor("only"), { lease: () => { released = true; }, indexIO: writes.io });
	h.spawn(host, "Count files");
	assert.ok(writes.held.length > 0, "the spawn started a background write");
	const closed = host.close();
	// The team's close takes a few turns of the loop; the held write never ends on its own.
	for (let turn = 0; turn < 200 && !released; turn++) await tick();
	assert.ok(writes.held.length > 0, "the lease went before the write ended");
	for (const finish of writes.held.splice(0)) finish();
	await closed;
	assert.equal(index(h.indexFile).shutdown, "quit");
});

test("a close whose save failed keeps the lease until the background write of newer state ends", async (t) => {
	if (process.getuid?.() === 0) return t.skip("root ignores directory permissions");
	const h = setup();
	const writes = heldIndexWrites();
	let released = false;
	const host = h.open(h.portsFor("only"), { lease: () => { released = true; }, indexIO: writes.io });
	h.spawn(host, "Count files");
	const dir = dirname(h.indexFile);
	chmodSync(dir, 0o500);
	let closed: Promise<void>;
	try { closed = host.close(); }
	finally { chmodSync(dir, 0o700); }
	for (let turn = 0; turn < 50; turn++) await tick();
	assert.equal(released, false, "the lease is kept while the write that holds the newest state runs");
	while (writes.held.length > 0) {
		for (const finish of writes.held.splice(0)) finish();
		for (let turn = 0; turn < 10; turn++) await tick();
	}
	await closed;
	assert.equal(released, true);
});

test("a swarm worker that goes on keeps the model its swarm chose, which main's scope need not have", async () => {
	const h = setup();
	const main = h.portsFor("main");
	const host = h.open(main);
	cleanups.push(() => host.close());
	const worker = h.spawn(host, "Audit a.ts", { model: "workp/worker", swarm: "audit-0001" });
	const helper = h.spawn(host, "Audit b.ts", { model: "workp/worker" });
	await tick();
	for (const name of [worker, helper]) await host.team.stop(name);
	for (const name of [worker, helper]) assert.ok((await host.team.send("main", name, "Go on.", { swarmRuntime: true })).ok);
	assert.equal(host.team.get(worker)?.model, "workp/worker");
	assert.equal(host.team.get(helper)?.model, "faux/cheap", "a subagent's model follows the scope");
	assert.deepEqual(main.notices.filter((notice) => notice.includes("not available")), ["Model workp/worker is not available now, running on faux/cheap."]);
});
