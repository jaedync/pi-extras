import assert from "node:assert/strict";
import test from "node:test";
import { everyFrame, FRAME_MS, REDUCED_FRAME_MS } from "../lib/band/clock.ts";

test("a faster request (a 40ms word sweep) ticks with the bands on the frame grid, so it adds no redraws", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const ticks: string[] = [];
	const band = everyFrame(() => ticks.push("band"));
	const sweep = everyFrame(() => ticks.push("sweep"), 40);
	t.after(() => { band(); sweep(); });
	t.mock.timers.tick(40);
	assert.deepEqual(ticks, []);
	t.mock.timers.tick(FRAME_MS - 40);
	assert.deepEqual(ticks, ["band", "sweep"]);
});

test("whatever rates are asked, the shared timer fires at most 1000 / FRAME_MS times a second, between 15 and 20", (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"] });
	const fired = new Set<number>();
	const stops = [40, 60, 70, 80, 100, FRAME_MS, 130, 200, REDUCED_FRAME_MS].map((ms) => everyFrame(() => fired.add(Date.now()), ms));
	t.after(() => { for (const stop of stops) stop(); });
	t.mock.timers.tick(3_000);
	assert.ok(FRAME_MS >= 50, "20 redraws a second at most, for the cost");
	assert.ok(FRAME_MS <= 67, "15 at least, or motion looks slow and skips steps");
	assert.ok(fired.size <= Math.ceil(3_000 / FRAME_MS), `${fired.size} distinct frames in 3 s`);
	assert.equal(REDUCED_FRAME_MS % FRAME_MS, 0, "reduced motion ticks on the same grid");
});

test("the timer runs at one frame while any animation is active, and stops when none is",t=>{
 t.mock.timers.enable({apis:["setInterval"]});
 const state=()=> (globalThis as Record<symbol,{period?:number}>)[Symbol.for("pi-extras.frame-ticker.v5")]!;
 const band=everyFrame(()=>{},FRAME_MS-5);assert.equal(state().period,FRAME_MS);
 const wave=everyFrame(()=>{},40);assert.equal(state().period,FRAME_MS);
 wave();assert.equal(state().period,FRAME_MS);band();assert.equal(state().period,undefined);
});

test("animations share one frame timer, tick together at the same rate, and stop it when all are gone", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const ticks: string[] = [];
	const stops = [
		everyFrame(() => ticks.push("band")),
		everyFrame(() => ticks.push("spinner"), FRAME_MS),
		everyFrame(() => { throw new Error("a broken row"); }),
		everyFrame(() => ticks.push("reduced"), REDUCED_FRAME_MS),
	];
	t.after(()=>{for(const stop of stops)stop();});
	t.mock.timers.tick(FRAME_MS);
	assert.deepEqual(ticks, ["band", "spinner"], "same-rate animations fire in one pass, past a failing one");
	t.mock.timers.tick(REDUCED_FRAME_MS - FRAME_MS);
	assert.equal(ticks.filter((tick) => tick === "reduced").length, 1, "a slower rate is a whole number of frames");
	assert.equal(ticks.filter((tick) => tick === "band").length, Math.floor(REDUCED_FRAME_MS / FRAME_MS));
	for (const stop of stops) stop();
	const before = ticks.length;
	t.mock.timers.tick(FRAME_MS * 5);
	assert.equal(ticks.length, before);
});

test("a separately loaded copy of the clock ticks on the same timer", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const copy = (await import(`../lib/band/clock.ts?copy=${Date.now()}`)) as typeof import("../lib/band/clock.ts");
	assert.notEqual(copy.everyFrame, everyFrame, "a distinct module instance");
	const order: string[] = [];
	const stopOne = everyFrame(() => order.push("one"));
	const stopTwo = copy.everyFrame(() => order.push("two"));
	t.mock.timers.tick(FRAME_MS);
	assert.deepEqual(order, ["one", "two"]);
	stopOne();
	stopTwo();
});
