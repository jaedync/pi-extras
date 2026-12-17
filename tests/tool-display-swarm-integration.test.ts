import assert from "node:assert/strict";
import test from "node:test";
import { rowKind, swarmSource } from "../lib/tool-row.ts";
import { swarmSpec } from "../lib/tool-display/swarm.ts";
import { toolRenderers } from "../lib/tool-display/tool.ts";
import { setup, until } from "./support/swarm-ext-harness.ts";
import { harness, row } from "./support/tool-rows.ts";

test("installSwarm marks the swarm tool and shares a live SwarmRun source for tool-display", async () => {
	const env = setup({ runSuffix: () => "abcd" });
	try {
		const def = env.tools.find((t) => t.name === "swarm");
		assert.ok(def, "swarm tool must be registered");
		assert.equal(rowKind(def), "swarm", "swarm tool must carry the swarm rowKind mark");
		const src = swarmSource();
		assert.ok(src, "installSwarm must publish a swarmSource");

		const script = [
			"export const meta = { name: 'wire-check', phases: ['Scan'] };",
			"phase('Scan');",
			"const a = await agent('check file a', { label: 'file-a' });",
			"return { a };",
		].join("\n");

		const startResult = await def.execute("tc-1", { script, agents: 1 }, new AbortController().signal, undefined, env.ctx) as { content: Array<{ text: string }>; details?: { id?: string } };
		const id = startResult.details?.id;
		assert.ok(typeof id === "string" && id.includes("wire-check"), `expected run id, got ${JSON.stringify(startResult.details)}`);
		assert.ok(src.runOf(id), "swarmSource().runOf(id) must return the live SwarmRun");

		await until(() => env.workers().length === 1, "worker running");
		const workerName = env.workers()[0]!.name;

		const h = harness();
		const spec = swarmSpec(def as never, { runOf: (runId) => swarmSource()?.runOf(runId), rateOf: (runId) => swarmSource()?.rateOf?.(runId) ?? 0 });
		const r = row(toolRenderers(h.kit, spec), { script, agents: 1 }, "tc-1");
		r.update({ executionStarted: true });
		r.update({ executionStarted: true, isPartial: false, isError: false, result: startResult });

		const liveLines = r.lines(100).join("\n");
		assert.match(liveLines, /swarm wire-check/, `missing swarm header:\n${liveLines}`);
		assert.match(liveLines, /Scan/, `missing Scan phase:\n${liveLines}`);
		assert.match(liveLines, /file-a/, `missing live agent row:\n${liveLines}`);

		// Finish the worker and verify the run finishes and renders as done.
		await until(() => Boolean(env.h.lastCall(workerName)), "worker prompt call");
		env.h.lastCall(workerName).finish("ok-a");
		await until(() => src.runOf(id)?.state === "done", "run done");
		h.advance(120);
		h.tick();
		const doneLines = r.lines(100).join("\n");
		assert.match(doneLines, /swarm wire-check/);
		assert.match(doneLines, /1\/1/);

		// Reload race: a second installSwarm replaces the source; closing the first must NOT wipe the second.
		const next = setup({ runSuffix: () => "ef01" });
		try {
			const nextSrc = swarmSource();
			assert.ok(nextSrc && nextSrc !== src, "second installSwarm must replace swarmSource");
			await env.swarm.close("reload");
			assert.equal(swarmSource(), nextSrc, "closing an older swarm must not clear a newer swarmSource");
			await next.swarm.close("shutdown");
			assert.equal(swarmSource(), undefined, "closing the active swarm clears swarmSource");
		} finally {
			await next.cleanup();
		}
	} finally {
		await env.cleanup();
	}
});

test("action stop falls back to foreign text instead of rendering a duplicate swarm run", async () => {
	const env = setup({ runSuffix: () => "st01" });
	try {
		const def = env.tools.find((t) => t.name === "swarm")!;
		const script = "export const meta = { name: 'demo-stop', phases: ['Scan'] }; phase('Scan'); await agent('work', { label: 'worker-1' }); return 'ok';";
		const started = await def.execute("tc-run", { script, agents: 1 }, new AbortController().signal, undefined, env.ctx) as { details?: { id?: string } };
		const id = started.details!.id!;
		await until(() => env.workers().length === 1, "worker live");

		const stopRes = await def.execute("tc-stop", { action: "stop", id }, new AbortController().signal, undefined, env.ctx) as { content: Array<{ text: string }>; details?: Record<string, unknown> };
		const h = harness();
		const spec = swarmSpec(def as never, { runOf: (runId) => swarmSource()?.runOf(runId), rateOf: (runId) => swarmSource()?.rateOf?.(runId) ?? 0 });
		const r = row(toolRenderers(h.kit, spec), { action: "stop", id }, "tc-stop");
		r.update({ executionStarted: true });
		r.update({ executionStarted: true, isPartial: false, isError: false, result: stopRes });
		const rendered = r.lines(100).join("\n");
		assert.match(rendered, /Stopped swarm demo-stop-st01/, `stop row must show its own output:\n${rendered}`);
		assert.doesNotMatch(rendered, /worker-1/, `stop row must not duplicate live run agents:\n${rendered}`);
	} finally {
		await env.cleanup();
	}
});

test("a real failed SwarmRun shows its script error below the swarm row", async () => {
	const env = setup({ runSuffix: () => "err1" });
	try {
		const def = env.tools.find((t) => t.name === "swarm")!;
		const script = "export const meta = { name: 'boom', phases: ['Check'] }; phase('Check'); throw new TypeError('findings.map is not a function');";
		const started = await def.execute("tc-err", { script, agents: 1 }, new AbortController().signal, undefined, env.ctx) as { content: Array<{ text: string }>; details?: { id?: string } };
		const id = started.details!.id!;
		await until(() => env.swarm.registry.get(id)?.state === "failed", "run failed");

		const h = harness();
		const spec = swarmSpec(def as never, { runOf: (runId) => swarmSource()?.runOf(runId), rateOf: (runId) => swarmSource()?.rateOf?.(runId) ?? 0 });
		const r = row(toolRenderers(h.kit, spec), { script, agents: 1 }, "tc-err");
		r.update({ executionStarted: true });
		r.update({ executionStarted: true, isPartial: false, isError: false, result: started });
		const rendered = r.lines(100).join("\n");
		assert.match(rendered, /findings\.map is not a function/, `failed SwarmRun must show script error:\n${rendered}`);
	} finally {
		await env.cleanup();
	}
});

test("swarm.close still clears swarmSource even if registry.stopAll rejects", async () => {
	const env = setup({ runSuffix: () => "cl01" });
	try {
		assert.ok(swarmSource());
		const orig = env.swarm.registry.stopAll.bind(env.swarm.registry);
		env.swarm.registry.stopAll = async () => { throw new Error("stopAll failed"); };
		try {
			await assert.rejects(() => env.swarm.close("shutdown"), /stopAll failed/);
			assert.equal(swarmSource(), undefined, "swarmSource must be cleared in finally");
		} finally {
			env.swarm.registry.stopAll = orig;
		}
	} finally {
		await env.cleanup();
	}
});

test("swarm.open opens the /swarm overlay for a known run id and returns false for an unknown id", async () => {
	const env = setup({ runSuffix: () => "dr01" });
	try {
		const def = env.tools.find((t) => t.name === "swarm")!;
		const script = "export const meta = { name: 'drill-run', phases: ['Scan'] }; phase('Scan'); await agent('work', { label: 'w1' }); return 'ok';";
		const started = await def.execute("tc-open", { script, agents: 1 }, new AbortController().signal, undefined, env.ctx) as { details?: { id?: string } };
		const id = started.details!.id!;
		assert.equal(env.swarm.open(env.ctx.ui as never, "missing-id"), false);
		assert.equal(env.swarm.open(env.ctx.ui as never, id), true);
		assert.ok(env.screens.length >= 1, "swarm.open must open the overlay");
	} finally {
		await env.cleanup();
	}
});
