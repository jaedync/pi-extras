/**
 * Resume (M3) as a person and the model reach it: /swarm resume <id> and the
 * tool's action resume, both start at once with no approval card (owner
 * decision, 2026-12-16); runs stopped at a session end or a reload are
 * interrupted and offer it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { markChildSession } from "../lib/child-session.ts";
import { join } from "node:path";
import { setup, until } from "./support/swarm-ext-harness.ts";

const FOUR = 'export const meta = { name: "audit" }\nreturn await pipeline(["a", "b", "c", "d"], (f) => agent("Audit " + f, { label: f }))';
type Setup = ReturnType<typeof setup>;
const text = (delivery: Setup["delivered"][number] | undefined): string => (delivery?.kind === "swarm" ? delivery.text : "");

/** Runs FOUR, finishes a and b, then stops it with /swarm stop; returns its id. */
async function stopped(s: Setup): Promise<string> {
	s.swarm.attach(s.ctx as never);
	const result = await s.tools[0]?.execute("c1", { script: FOUR, agents: 4 }, undefined, undefined, s.ctx);
	const id = /^Started swarm (\S+)\./.exec(result?.content[0]?.text ?? "")?.[1] ?? "";
	await until(() => s.workers().length === 4, "four workers");
	for (const record of s.workers().slice(0, 2)) s.h.lastCall(record.name).finish(`clean: ${record.task}`);
	await until(() => s.workers().length === 2, "two left");
	await s.commands.get("swarm")?.handler(`stop ${id}`, s.ctx);
	await until(() => s.delivered.length === 1, "the stop report");
	return id;
}

async function finishResume(s: Setup): Promise<string> {
	await until(() => s.workers().length === 2, "the two stopped agents again");
	await until(() => s.swarm.registry.list().at(-1)?.agents.length === 4, "all four calls of the resumed run");
	assert.equal(s.workers().length, 2);
	for (const record of s.workers()) s.h.lastCall(record.name).finish(`again: ${record.task}`);
	await until(() => s.delivered.length === 2, "the resumed run's report");
	return text(s.delivered[1]);
}

test("/swarm resume <id> starts at once, says in its plan what it reuses, and runs only the stopped agents", async () => {
	const s = setup();
	try {
		const id = await stopped(s);
		assert.match(text(s.delivered[0]), new RegExp(`To go on, run /swarm resume ${id}`));
		await s.commands.get("swarm")?.handler(`resume ${id}`, s.ctx);
		assert.match(s.plans().at(-1) ?? "", /^Swarm audit\n/);
		assert.match(s.plans().at(-1) ?? "", new RegExp(`Agents: about 4 \\(as many as ${id} asked for\\), cap 128`));
		assert.match(s.plans().at(-1) ?? "", new RegExp(`Resume: of ${id} \\(stopped\\): up to 2 saved agent results are reused where their calls are the same; 2 that stopped or failed run again`));
		assert.match(s.notes.at(-1) ?? "", /^Swarm audit-[0-9a-f]{4} started\. .*\nSwarm audit\nResume: of /s, "the person sees the plan in the notice");
		const report = await finishResume(s);
		assert.match(report, new RegExp(`Resumed from ${id}: 2 agent results reused from its journal; 2 agents ran live`));
		assert.match(report, /clean: Audit a/);
		assert.match(report, /again: Audit c/);
	} finally { await s.cleanup(); }
});

test("the tool's action resume starts at once too, and returns the plan", async () => {
	const s = setup();
	try {
		const id = await stopped(s);
		const result = await s.tools[0]?.execute("c2", { action: "resume", id }, undefined, undefined, s.ctx);
		assert.match(result?.content[0]?.text ?? "", /^Started swarm audit-[0-9a-f]{4}\./);
		assert.match(s.plans().at(-1) ?? "", /Resume: of/);
		assert.match(await finishResume(s), /2 agent results reused/);
	} finally { await s.cleanup(); }
});

test("resume refuses a live run, an unknown id and a path; completions list this session's journals", async () => {
	const s = setup();
	try {
		const id = await stopped(s);
		await s.commands.get("swarm")?.handler("resume ../../etc/passwd", s.ctx);
		assert.match(s.notes.at(-1) ?? "", /No swarm run \.\.\/\.\.\/etc\/passwd to resume in this session/);
		await s.commands.get("swarm")?.handler("resume audit-ffff", s.ctx);
		assert.match(s.notes.at(-1) ?? "", /No swarm run audit-ffff to resume in this session/);
		await s.commands.get("swarm")?.handler("resume", s.ctx);
		assert.match(s.notes.at(-1) ?? "", /Usage: \/swarm resume <id>/);
		const command = s.commands.get("swarm") as unknown as { getArgumentCompletions: (prefix: string) => Array<{ value: string }> | null };
		assert.deepEqual(command.getArgumentCompletions("resume ")?.map((item) => item.value), [`resume ${id}`]);
		assert.ok(command.getArgumentCompletions("re")?.some((item) => item.value === "resume"));
		const resumed = s.tools[0]?.execute("c3", { action: "resume", id }, undefined, undefined, s.ctx);
		await until(() => s.workers().length === 2, "the resumed workers");
		const runs = s.swarm.registry.list();
		const live = runs.find((run) => run.state === "running")?.id ?? "";
		await assert.rejects(s.tools[0]?.execute("c4", { action: "resume", id: live }, undefined, undefined, s.ctx) ?? Promise.resolve(), /still running/);
		await assert.rejects(s.tools[0]?.execute("c5", { action: "resume", id }, undefined, undefined, s.ctx) ?? Promise.resolve(), new RegExp(`Swarm ${live} is already resuming ${id}`), "review M3 round 1, L5: one live resume of a journal at a time");
		await s.commands.get("swarm")?.handler(`resume ${id}`, s.ctx);
		assert.match(s.notes.at(-1) ?? "", new RegExp(`Swarm ${live} is already resuming ${id}`));
		assert.equal(s.swarm.registry.list().length, 2);
		for (const record of s.workers()) s.h.lastCall(record.name).finish("ok");
		await resumed;
	} finally { await s.cleanup(); }
});

test("a journal is read only as a regular file of its own id (review M3 round 1, L1, L2)", async () => {
	const s = setup();
	try {
		const id = await stopped(s);
		const file = join(s.dir, `main.swarm-${id}.json`);
		const text = readFileSync(file, "utf8");
		const other = "audit-0000";
		writeFileSync(join(s.dir, `main.swarm-${other}.json`), text);
		await s.commands.get("swarm")?.handler(`resume ${other}`, s.ctx);
		assert.match(s.notes.at(-1) ?? "", new RegExp(`The journal of ${other} is the journal of run ${id}`));
		const fifo = "audit-1111";
		const made = spawnSync("mkfifo", [join(s.dir, `main.swarm-${fifo}.json`)]);
		if (made.status === 0) {
			await s.commands.get("swarm")?.handler(`resume ${fifo}`, s.ctx);
			assert.match(s.notes.at(-1) ?? "", /is not a regular file/, "a FIFO is refused, and does not hang Pi");
		}
		assert.equal(s.swarm.registry.list().length, 1);
	} finally { await s.cleanup(); }
});

test("a session end or a reload interrupts a live run, and its report offers /swarm resume", async () => {
	for (const [reason, why] of [["quit", "the session ended"], ["reload", "Pi reloaded"]] as const) {
		const s = setup();
		try {
			s.swarm.attach(s.ctx as never);
			const result = await s.tools[0]?.execute("c1", { script: 'return await agent("Wait for me")' }, undefined, undefined, s.ctx);
			const id = /^Started swarm (\S+)\./.exec(result?.content[0]?.text ?? "")?.[1] ?? "";
			await until(() => s.workers().length === 1, "the worker");
			await s.swarm.close(reason);
			const report = text(s.delivered[0]);
			assert.match(report, new RegExp(`was interrupted after .*: ${why}`), reason);
			assert.match(report, new RegExp(`To go on, run /swarm resume ${id}`), reason);
		} finally { await s.cleanup(); }
	}
});

test("two resume calls of one journal in the same reply start one run (review M3 round 2, L1)", async () => {
	const s = setup();
	try {
		const id = await stopped(s);
		const both = await Promise.allSettled([1, 2].map((n) => s.tools[0]?.execute(`p${n}`, { action: "resume", id }, undefined, undefined, s.ctx) ?? Promise.reject(new Error("no tool"))));
		assert.deepEqual(both.map((one) => one.status).sort(), ["fulfilled", "rejected"]);
		const refused = both.find((one) => one.status === "rejected");
		assert.match(String(refused?.status === "rejected" ? refused.reason : ""), new RegExp(`is already resuming ${id}`));
		assert.equal(s.swarm.registry.list().length, 2);
		await until(() => s.workers().length === 2, "the resumed workers");
		for (const record of s.workers()) s.h.lastCall(record.name).finish("ok");
		await until(() => s.delivered.length === 2, "the resumed run's report");
	} finally { await s.cleanup(); }
});

/** A saved swarm "w" with one agent, in the harness's agent folder. */
function saveOne(s: Setup): void {
	mkdirSync(join(s.dir, "swarms"), { recursive: true });
	writeFileSync(join(s.dir, "swarms", "w.js"), 'export const meta = { name: "w" }\nreturn await agent("a")');
}

test("in print and JSON mode a swarm command returns only after its run ended, its report left the mail, and main's turn read it (review M4 round 3, M1)", async () => {
	for (const mode of ["print", "json"]) {
		const s = setup();
		try {
			saveOne(s);
			const order: string[] = [];
			let held = 3;
			s.mail.waiting = () => s.delivered.length > 0 && held-- > 0;
			const ctx = { ...s.ctx, hasUI: false, mode, waitForIdle: async () => { order.push(`idle after ${s.delivered.length} report, ${held} looks held`); } };
			let returned = false;
			const handled = (s.commands.get("swarm")?.handler("run w", ctx) ?? Promise.resolve()).then(() => { returned = true; });
			await until(() => s.workers().length === 1, "the worker");
			// Let every settled promise run: a command that does not wait returns in these turns.
			for (let tick = 0; tick < 20; tick++) await setImmediate();
			assert.equal(returned, false, `${mode}: the command waits for its run`);
			s.h.lastCall(s.workers()[0]?.name ?? "").finish("done");
			await handled;
			assert.equal(s.delivered.length, 1);
			assert.deepEqual(order, ["idle after 1 report, -1 looks held"], mode);
		} finally { await s.cleanup(); }
	}
});

test("in the terminal a swarm command returns at once, and the run goes on (review M4 round 3, M1)", async () => {
	const s = setup();
	try {
		saveOne(s);
		let idled = false;
		await s.commands.get("swarm")?.handler("run w", { ...s.ctx, waitForIdle: async () => { idled = true; } });
		assert.equal(s.swarm.registry.live().length, 1);
		assert.equal(idled, false);
	} finally { await s.cleanup(); }
});

test("a subagent's /swarm run, /swarm resume and /swarm-research are refused before anything is read (review M4 round 3, L3)", async () => {
	const s = setup();
	try {
		saveOne(s);
		markChildSession(s.ctx.sessionManager);
		for (const [name, args] of [["swarm", "run w"], ["swarm", "resume audit-ffff"], ["swarm-research", "what is X"]] as const) {
			await s.commands.get(name)?.handler(args, s.ctx);
			assert.match(s.notes.at(-1) ?? "", /^A subagent cannot start a swarm/, `${name} ${args}`);
		}
		assert.equal(s.swarm.registry.list().length, 0);
	} finally { await s.cleanup(); }
});

test("a report that comes after the session closed is told with its journal, not dropped (review M4 round 3, L5)", async () => {
	const s = setup();
	try {
		s.swarm.attach(s.ctx as never);
		const result = await s.tools[0]?.execute("c1", { script: 'return await agent("Wait for me")' }, undefined, undefined, s.ctx);
		const id = /^Started swarm (\S+)\./.exec(result?.content[0]?.text ?? "")?.[1] ?? "";
		await until(() => s.workers().length === 1, "the worker");
		const name = s.workers()[0]?.name ?? "";
		s.h.team.stop = async () => ({ ok: true }) as never;
		await s.swarm.close("quit");
		assert.equal(s.delivered.length, 0, "the worker did not end within the grace");
		s.h.lastCall(name).finish("late");
		await until(() => s.warnings.some((line) => line.includes(`swarm ${id}: `)), "the warning");
		assert.equal(s.delivered.length, 0, "a closed session's mail gets nothing");
		assert.match(s.warnings.find((line) => line.includes(`swarm ${id}: `)) ?? "", /closed before its report reached main; it is in .*\.swarm-.*\.json/);
	} finally { await s.cleanup(); }
});
