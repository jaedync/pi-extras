import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick, setTimeout as sleep } from "node:timers/promises";
import { Team } from "../lib/subagents/team.ts";
import type { AgentRecord, ChildHandle, ChildHooks, MainDelivery, SpawnRequest } from "../lib/subagents/types.ts";

interface Call { text: string; finish(result: string): void; fail(error: Error): void }

/** A launcher whose children finish only when the test says so, counting launches and disposals. */
function harness(options: { idleReleaseMs?: number; maxDepth?: number } = {}) {
	const calls = new Map<string, Call[]>();
	const launches = new Map<string, number>();
	const disposed: string[] = [];
	const main: MainDelivery[] = [];
	const team = new Team({
		maxConcurrent: 4,
		maxDepth: options.maxDepth ?? 2,
		replyTimeoutMs: 60_000,
		...(options.idleReleaseMs !== undefined ? { idleReleaseMs: options.idleReleaseMs } : {}),
		deliverToMain: (delivery) => main.push(delivery),
		launcher: {
			async launch(record: AgentRecord, _hooks: ChildHooks): Promise<ChildHandle> {
				launches.set(record.name, (launches.get(record.name) ?? 0) + 1);
				const transcript: unknown[] = [];
				return {
					sessionFile: `/sessions/${record.name}.jsonl`,
					prompt: (text) => new Promise<void>((resolve, reject) => {
						calls.set(record.name, [...(calls.get(record.name) ?? []), {
							text,
							finish: (result) => { transcript.push({ role: "assistant", content: [{ type: "text", text: result }] }); resolve(); },
							fail: reject,
						}]);
					}),
					steer: () => undefined,
					abort: async () => undefined,
					lastText: () => undefined,
					messages: () => transcript,
					takeQueued: () => [],
					dispose: async () => { disposed.push(record.name); },
				};
			},
		},
	});
	const spawn = (task: string, extra: Partial<SpawnRequest> = {}) => {
		const result = team.spawn({ task, parent: "main", model: "openai-codex/gpt-6-luna", readOnly: false, fork: false, blocking: false, ...extra });
		assert.ok(result.ok, !result.ok ? result.error : "");
		return result.record.name;
	};
	const lastCall = (name: string) => calls.get(name)!.at(-1)!;
	return { team, calls, launches, disposed, main, spawn, lastCall };
}

test("its parent stopping a child gets the stopped record back, and no report follows", async () => {
	const h = harness();
	const name = h.spawn("Survey everything");
	await tick();
	h.lastCall(name); // running
	const stopped = await h.team.stop(name, { by: "main" });
	assert.equal(stopped?.state, "stopped");
	assert.deepEqual(h.main, [], "main asked for it, so no stopped report wakes or reaches it");
});

test("the user stopping a child still reports it to main", async () => {
	const h = harness();
	const name = h.spawn("Survey everything");
	await tick();
	await h.team.stop(name);
	assert.deepEqual(h.main.map((d) => d.kind), ["report"]);
});

test("stopping a child that has already ended does nothing", async () => {
	const h = harness();
	const name = h.spawn("Quick look");
	await tick();
	h.lastCall(name).finish("Done.");
	await h.team.whenDone(name);
	assert.equal(await h.team.stop(name, { by: "main" }), undefined);
	assert.equal(h.team.get(name)?.state, "idle");
});

test("a stopped or failed child's session is released at once", async () => {
	const h = harness();
	const stopped = h.spawn("Stop me");
	const failed = h.spawn("Fail me");
	await tick();
	await h.team.stop(stopped, { by: "main" });
	h.lastCall(failed).fail(new Error("boom"));
	await h.team.whenDone(failed);
	await tick();
	assert.deepEqual(h.disposed.sort(), [failed, stopped].sort());
});

test("a finished child's session is released after a quiet spell, and a message relaunches it from its file", async () => {
	const h = harness({ idleReleaseMs: 20 });
	const name = h.spawn("Look once");
	await tick();
	h.lastCall(name).finish("First report.");
	await h.team.whenDone(name);
	assert.deepEqual(h.disposed, [], "not released at once: a follow-up often comes quickly");
	await sleep(40);
	assert.deepEqual(h.disposed, [name]);
	const sent = await h.team.send("main", name, "One more thing.");
	assert.ok(sent.ok && sent.delivered === "resumed");
	await tick(); await tick();
	assert.equal(h.launches.get(name), 2, "relaunched from its session file");
	assert.match(h.lastCall(name).text, /One more thing\./);
});

test("a message before the quiet spell ends keeps the session and cancels the release", async () => {
	const h = harness({ idleReleaseMs: 30 });
	const name = h.spawn("Look once");
	await tick();
	h.lastCall(name).finish("First report.");
	await h.team.whenDone(name);
	await h.team.send("main", name, "Follow up.");
	await sleep(50);
	assert.deepEqual(h.disposed, [], "still running, so still held");
	assert.equal(h.launches.get(name), 1);
});

test("a question to a peer returns at once, and the peer's answer wakes the asker", async () => {
	const h = harness();
	const asker = h.spawn("Asker", { name: "asker" });
	const target = h.spawn("Target", { name: "target" });
	await tick();
	const asked = await h.team.send(asker, target, "Which file?", { expectReply: true });
	assert.deepEqual(asked, { ok: true, delivered: "steered" }, "no reply in the result: it never waited");
	assert.equal(h.team.get(asker)?.state, "running");
	h.lastCall(asker).finish("Asked target; nothing else to do.");
	await tick();
	assert.equal(h.team.get(asker)?.state, "waiting", "it owes no report until its question is answered");
	assert.match(h.team.get(asker)?.activity ?? "", /waiting for target to answer/);
	assert.equal(h.main.filter((delivery) => delivery.kind === "report").length, 0);
	await h.team.send(target, asker, "lib/x.ts");
	await tick();
	assert.equal(h.team.get(asker)?.state, "running", "the answer resumes it");
	assert.match(h.lastCall(asker).text, /Message from target:\nlib\/x\.ts/);
	h.lastCall(asker).finish("The file is lib/x.ts.");
	await tick();
	assert.equal(h.team.get(asker)?.state, "idle");
	await h.team.close();
});

test("a peer that ends without answering hands the asker how its run ended", async () => {
	const h = harness();
	const asker = h.spawn("Asker", { name: "asker" });
	const target = h.spawn("Target", { name: "target" });
	await tick();
	await h.team.send(asker, target, "Which file?", { expectReply: true });
	h.lastCall(asker).finish("Waiting on target.");
	await tick();
	h.lastCall(target).finish("Never saw the question.");
	await tick();
	assert.equal(h.team.get(asker)?.state, "running");
	assert.match(h.lastCall(asker).text, /target ended without answering you[\s\S]*Never saw the question\./);
	await h.team.close();
});

test("a parent's question to its own subagent doesn't block it either", async () => {
	const h = harness();
	const lead = h.spawn("Lead", { name: "lead" });
	await tick();
	const helper = h.spawn("Helper", { name: "helper", parent: lead });
	await tick();
	assert.deepEqual(await h.team.send(lead, helper, "Done yet?", { expectReply: true }), { ok: true, delivered: "steered" });
	h.lastCall(lead).finish("Asked helper.");
	await tick();
	assert.equal(h.team.get(lead)?.state, "waiting");
	h.lastCall(helper).finish("helper: 3 files");
	await tick();
	assert.match(h.lastCall(lead).text, /helper: 3 files/, "its report is the answer");
	await h.team.close();
});

test("a question up the tree still waits for the answer", async () => {
	const h = harness();
	const lead = h.spawn("Lead", { name: "lead" });
	await tick();
	const helper = h.spawn("Helper", { name: "helper", parent: lead });
	await tick();
	const asked = h.team.send(helper, lead, "npm or pnpm?", { expectReply: true });
	await tick();
	assert.equal(h.team.get(helper)?.state, "asking");
	await h.team.send(lead, helper, "npm");
	assert.deepEqual(await asked, { ok: true, delivered: "replied", reply: "npm" });
	await h.team.close();
});

test("a failed child resumes from its session when its parent messages it, told how the last run ended", async () => {
	const h = harness();
	const name = h.spawn("Fragile work");
	await tick();
	h.lastCall(name).fail(new Error("provider overloaded"));
	await h.team.whenDone(name);
	const sent = await h.team.send("main", name, "Try again, please.");
	assert.ok(sent.ok && sent.delivered === "resumed");
	await tick(); await tick();
	assert.equal(h.launches.get(name), 2, "relaunched from its session file");
	assert.match(h.lastCall(name).text, /Your previous run failed: provider overloaded\./);
	assert.match(h.lastCall(name).text, /Try again, please\./);
	assert.equal(h.team.get(name)?.error, undefined, "the old error is cleared for the new run");
	h.lastCall(name).finish("Worked this time.");
	assert.equal((await h.team.whenDone(name)).state, "idle");
});

test("a child its parent stopped resumes when the parent messages it again", async () => {
	const h = harness();
	const name = h.spawn("Long survey");
	await tick();
	await h.team.stop(name, { by: "main" });
	const sent = await h.team.send("main", name, "Only do the lib folder.");
	assert.ok(sent.ok && sent.delivered === "resumed");
	await tick(); await tick();
	assert.match(h.lastCall(name).text, /Your previous run was stopped\./);
	await h.team.close();
});

test("a sibling's note can't resume a failed child; it says who can", async () => {
	const h = harness();
	const failed = h.spawn("Fails", { name: "fails" });
	const peer = h.spawn("Peer", { name: "peer" });
	await tick();
	h.lastCall(failed).fail(new Error("boom"));
	await h.team.whenDone(failed);
	const note = await h.team.send(peer, failed, "FYI");
	assert.equal(note.ok, false);
	assert.match(!note.ok ? note.error : "", /fails has failed; only main or the user can resume it/);
	await h.team.close();
});

test("the team says a stop is under way until the stopped child's report is handed up", async () => {
	const h = harness();
	const name = h.spawn("Survey everything");
	await tick();
	const stopping = h.team.stop(name);
	assert.equal(h.team.get(name)?.state, "stopped");
	assert.equal(h.team.stopping(), true, "its abort is still running");
	await stopping;
	assert.equal(h.team.stopping(), false);
	assert.equal(h.main.filter((delivery) => delivery.kind === "report").length, 1);
	await h.team.close();
});

function deferred() {
	let resolve: () => void = () => {};
	const promise = new Promise<void>((res) => { resolve = res; });
	return { promise, resolve };
}

test("open waits for in-flight session disposal across fallback, swap, stop, quiet, and close", async () => {
	const calls = new Map<string, Call[]>();
	const hooksByHandle = new Map<ChildHandle, ChildHooks>();
	const launches = new Map<string, number>();
	const staleHandles = new WeakSet<ChildHandle>();
	const disposeGates = new Map<string, Array<{ started: boolean; finish: () => void }>>();
	const team = new Team({
		maxConcurrent: 4,
		maxDepth: 2,
		replyTimeoutMs: 60_000,
		fallbackModels: ["openai-codex/gpt-6-fallback"],
		deliverToMain: () => undefined,
		warn: () => undefined,
		launcher: {
			current: (handle) => !staleHandles.has(handle),
			async launch(record: AgentRecord, hooks: ChildHooks): Promise<ChildHandle> {
				launches.set(record.name, (launches.get(record.name) ?? 0) + 1);
				const transcript: unknown[] = [];
				const gate = deferred();
				const slot = { started: false, finish: gate.resolve };
				disposeGates.set(record.name, [...(disposeGates.get(record.name) ?? []), slot]);
				const handle: ChildHandle = {
					sessionFile: `/sessions/${record.name}.jsonl`,
					prompt: (text) => new Promise<void>((resolve, reject) => {
						calls.set(record.name, [...(calls.get(record.name) ?? []), {
							text,
							finish: (result) => {
								if (result === "__tool__") {
									transcript.push({ role: "assistant", content: [{ type: "toolCall", name: "read" }] });
								} else {
									transcript.push({ role: "assistant", content: [{ type: "text", text: result }] });
								}
								resolve();
							},
							fail: reject,
						}]);
					}),
					steer: () => undefined,
					abort: async () => undefined,
					lastText: () => undefined,
					messages: () => transcript,
					takeQueued: () => [],
					dispose: () => {
						slot.started = true;
						return gate.promise;
					},
				};
				hooksByHandle.set(handle, hooks);
				return handle;
			},
		},
	});
	const spawn = (name: string) => {
		const res = team.spawn({ name, task: `Work for ${name}`, parent: "main", model: "openai-codex/gpt-6-luna", readOnly: false, fork: false, blocking: false });
		assert.ok(res.ok, !res.ok ? res.error : "");
	};
	const lastCall = (name: string) => {
		const list = calls.get(name);
		assert.ok(list && list.length > 0, `expected call for ${name}`);
		return list[list.length - 1];
	};
	const gateAt = (name: string, index: number) => {
		const list = disposeGates.get(name);
		assert.ok(list && list[index], `expected dispose gate ${index} for ${name}`);
		return list[index];
	};

	// 1) Fallback waits for old handle.dispose() to finish before launcher.launch() runs again.
	spawn("fb");
	await tick();
	assert.equal(launches.get("fb"), 1);
	lastCall("fb").fail(new Error("503 service unavailable"));
	await tick(); await tick();
	assert.equal(gateAt("fb", 0).started, true, "fallback started disposing the old handle");
	assert.equal(launches.get("fb"), 1, "fallback must not launch a second session while dispose() is still in flight");
	assert.equal(team.quiet(), false);
	gateAt("fb", 0).finish();
	await tick(); await tick();
	assert.equal(launches.get("fb"), 2, "fallback launches once the old handle finished disposing");
	lastCall("fb").finish("Recovered.");
	await team.whenDone("fb");
	gateAt("fb", 1).finish();

	// 2) Turn-boundary swap waits for old handle.dispose() before launching the replacement session.
	spawn("sw");
	await tick();
	const swHandles = [...hooksByHandle.keys()];
	const swFirst = swHandles[swHandles.length - 1];
	assert.ok(swFirst);
	staleHandles.add(swFirst);
	assert.equal(hooksByHandle.get(swFirst)?.turnEnded?.(), true, "stale handle requests a turn-boundary swap");
	lastCall("sw").finish("__tool__");
	await tick(); await tick();
	assert.equal(gateAt("sw", 0).started, true, "swap started disposing the stale handle");
	assert.equal(launches.get("sw"), 1, "swap must not launch the replacement while dispose() is in flight");
	gateAt("sw", 0).finish();
	await tick(); await tick();
	assert.equal(launches.get("sw"), 2, "swap launches after old handle disposal resolves");
	lastCall("sw").finish("Swapped cleanly.");
	await team.whenDone("sw");
	gateAt("sw", 1).finish();

	// 3) Stopping a child while relaunch waits in waitReleased() aborts launch cleanly without calling launcher.launch(), and quiet() stays false until disposal settles.
	spawn("re");
	await tick();
	await team.stop("re", { by: "main" });
	assert.equal(gateAt("re", 0).started, true, "stop released the session");
	assert.equal(team.quiet(), false, "quiet() stays false while a disposal is still pending");
	const sent = await team.send("main", "re", "Try again.");
	assert.ok(sent.ok && sent.delivered === "resumed");
	await tick(); await tick();
	assert.equal(launches.get("re"), 1, "relaunch waits for old disposal before launching");
	await team.stop("re", { by: "main" });
	gateAt("re", 0).finish();
	await tick(); await tick();
	assert.equal(launches.get("re"), 1, "stop during waitReleased() cancels launch before launcher.launch() runs");
	assert.equal(team.quiet(), true, "quiet() becomes true once all disposals settle");

	// 4) Team.close() waits for in-flight sessions.release() disposals to settle.
	spawn("cl");
	await tick();
	await team.stop("cl", { by: "main" });
	assert.equal(gateAt("cl", 0).started, true);
	let closed = false;
	const closing = team.close().then(() => { closed = true; });
	await tick(); await tick();
	assert.equal(closed, false, "Team.close() must not resolve while an in-flight release disposal is pending");
	gateAt("cl", 0).finish();
	await closing;
	assert.equal(closed, true);
});

test("team.onChange notifies listeners when deferred release disposal drains so quiet() transitions wake renewers", async () => {
	const disposeGates: Array<{ started: boolean; finish: () => void }> = [];
	const calls: Array<{ finish: (text: string) => void }> = [];
	const team = new Team({
		maxConcurrent: 2,
		maxDepth: 2,
		replyTimeoutMs: 500,
		idleReleaseMs: 1_000_000,
		deliverToMain: () => undefined,
		launcher: {
			async launch() {
				let finishDispose!: () => void;
				const gate = { started: false, finish: () => finishDispose() };
				const disposed = new Promise<void>((resolve) => { finishDispose = resolve; });
				disposeGates.push(gate);
				return {
					sessionFile: undefined,
					messages: () => [],
					lastText: () => undefined,
					steer: () => undefined,
					takeQueued: () => [],
					abort: async () => undefined,
					dispose: async () => {
						gate.started = true;
						await disposed;
					},
					prompt: () => new Promise<void>((resolve) => {
						calls.push({ finish: () => resolve() });
					}),
				};
			},
		},
	});
	const spawned = team.spawn({ name: "kid", task: "Work.", parent: "main", model: "a/1", readOnly: false, fork: false, blocking: false });
	assert.equal(spawned.ok, true);
	await tick();
	await team.stop("kid", { by: "main" });
	assert.equal(disposeGates[0]?.started, true);
	assert.equal(team.quiet(), false, "quiet() stays false until disposal finishes");

	let notifies = 0;
	let sawQuiet = false;
	team.onChange(() => {
		notifies += 1;
		if (team.quiet()) sawQuiet = true;
	});
	disposeGates[0]?.finish();
	await tick();
	await tick();
	assert.equal(team.quiet(), true, "quiet() is true once disposal drains");
	assert.ok(notifies >= 1, "onChange must fire when pending disposals drain");
	assert.equal(sawQuiet, true, "onChange listener must observe team.quiet() === true");
});
