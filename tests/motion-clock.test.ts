import assert from "node:assert/strict";
import test from "node:test";
import { CADENCE_MS, CALM_START, FRAME_MS, everyFrame, lightIsStill, motionTier, motionTime, nextPace, paceSetting, type FrameHealth, type Pace } from "../lib/band/clock.ts";
import { VirtualLoop, seeded } from "./support/virtual-loop.ts";

const SEEDS = Array.from({ length: 60 }, (_, at) => at + 1);

test("no stall sequence of 50 to 2000 ms makes frames come in a burst, and one late frame stands for all it missed", (t) => {
	const loop = new VirtualLoop(t);
	for (const seed of SEEDS) {
		const random = seeded(seed), at: number[] = [];
		const stop = everyFrame(() => at.push(loop.now));
		for (let round = 0; round < 25; round++) {
			loop.run(random() * 900);
			const before = at.length;
			const held = 50 + random() * 1_950;
			loop.stall(held);
			loop.run(1);
			assert.ok(at.length - before <= 1, `seed ${seed}: ${at.length - before} frames as a ${held.toFixed(0)} ms stall ends`);
		}
		stop();
		const gaps = at.slice(1).map((time, index) => time - at[index]!);
		assert.ok(Math.min(...gaps) >= FRAME_MS / 2, `seed ${seed}: two frames ${Math.min(...gaps).toFixed(1)} ms apart`);
	}
});

test("frames stay on one grid: timer lateness never adds up, and a late frame's next one is back on the grid", (t) => {
	const loop = new VirtualLoop(t), random = seeded(5), at: number[] = [], start = loop.now;
	t.after(everyFrame(() => at.push(loop.now)));
	loop.run(60_000, () => random() * 8);
	assert.ok(at.length >= 60_000 / FRAME_MS - 1, `${at.length}: a frame for each line of the grid, none lost to drift`);
	assert.ok(at.every((time) => (time - start) % FRAME_MS <= 9.001), "each within its own lateness of the grid");
	loop.stall(145);
	loop.run(400);
	assert.equal((at.at(-1)! - start) % FRAME_MS, 0);
});

test("a freeze pauses motion instead of throwing it ahead: whatever the stalls, one frame moves it a step and a half at most, and never back", (t) => {
	const loop = new VirtualLoop(t);
	for (const seed of SEEDS) {
		const random = seeded(seed), start = loop.now;
		let last = 0, tier = 0, frames = 0;
		const wrong: string[] = [];
		const draw = (): void => {
			const at = motionTime(loop.now - start), step = at - last;
			if (step < -1e-6) wrong.push(`${step} ms back`);
			// The way back to the grid takes half a step more, and a late frame its own lateness, up to a frame.
			if (step > 1.5 * CADENCE_MS[Math.max(tier, motionTier())]! + FRAME_MS) wrong.push(`${step} ms ahead`);
			last = at;
			tier = motionTier();
			frames++;
		};
		const stop = everyFrame(draw);
		for (let round = 0; round < 40; round++) {
			loop.run(random() * 1_200, () => random() * 6);
			loop.stall(random() * 2_000);
			// Pi may draw for its own reasons before the late timer gets its turn.
			if (random() < 0.5) draw();
		}
		stop();
		// The clock catches what a frame throws, so the frames only take notes.
		assert.deepEqual(wrong, [], `seed ${seed}`);
		assert.ok(frames > 40);
		loop.run(600);
		assert.equal(motionTime(12_345), 12_345, "with nothing moving there is nothing to hold back");
	}
});

test("whoever joins, leaves or draws for long in a stall, motion goes on from where it was", (t) => {
	const loop = new VirtualLoop(t);
	/** What 180 ms becomes at a tier: whole frames of its cadence. */
	const rate = (tier: number): number => Math.ceil(180 / CADENCE_MS[tier]!) * CADENCE_MS[tier]!;
	for (const seed of SEEDS) {
		const random = seeded(seed), start = loop.now, wrong: string[] = [];
		let last = 0, tier = 0;
		const draw = (): void => {
			const step = motionTime(loop.now - start) - last;
			if (step < -1e-3 || step > 1.5 * rate(Math.max(tier, motionTier())) + FRAME_MS) wrong.push(`${step.toFixed(1)} ms at tier ${tier}`);
			last += step;
			tier = motionTier();
			if (random() < 0.05) loop.stall(random() * 800);
		};
		let line = everyFrame(draw), other: (() => void) | undefined;
		for (let round = 0; round < 120; round++) {
			loop.run(random() * 500);
			if (random() < 0.5) loop.stall(random() * 1_500);
			const act = random();
			if (act < 0.3) { other?.(); other = other ? undefined : everyFrame(() => {}, random() < 0.5 ? 60 : 960); }
			// The phase spinner stops its frames and starts them again when its line changes.
			else if (act < 0.6) { line(); line = everyFrame(draw, random() < 0.5 ? 60 : 180); }
			draw();
		}
		line();
		other?.();
		assert.deepEqual(wrong, [], `seed ${seed}`);
		assert.equal(loop.pending, 0);
		loop.run(600);
	}
});

test("between two frames motion holds, so the redraws that Pi makes for its own reasons rewrite no animated row", (t) => {
	const loop = new VirtualLoop(t), start = loop.now, seen = new Set<number>();
	t.after(everyFrame(() => {}));
	for (let at = 0; at < 600; at++) { loop.run(10); seen.add(motionTime(loop.now - start)); }
	assert.ok(seen.size <= 102, `${seen.size} moments in 100 frames`);
	assert.ok([...seen].every((ms) => ms % FRAME_MS === 0), "and each step is one frame, however late the timer is");
});

test("whatever a caller counts from, and whenever it read its clock, motion holds between two frames and never goes back", (t) => {
	const loop = new VirtualLoop(t);
	for (const seed of SEEDS) {
		const random = seeded(seed), wrong: string[] = [];
		loop.readMs = random() * 0.4;
		let frames = 0;
		const stop = everyFrame(() => frames++);
		t.after(stop);
		// Bands and folded lines pass Date.now(), whole milliseconds; tool rows count from their start; the status line from performance.now().
		const starts = Array.from({ length: 12 }, () => { loop.run(random() * 30); return Math.floor(loop.now); }), lineStart = loop.now;
		const read = (): number[] => [() => Math.floor(loop.now), () => loop.now - lineStart, ...starts.map((at) => () => Math.floor(loop.now) - at)].map((clock) => {
			const ms = clock();
			// A row is laid out before its motion is asked for.
			loop.now += random() * 3;
			return motionTime(ms);
		});
		let last = read(), drawnIn = frames;
		for (let round = 0; round < 300; round++) {
			loop.run(4 + random() * 4);
			if (random() < 0.02) loop.stall(random() * 900);
			const before = frames, next = read();
			next.forEach((ms, at) => {
				if (ms < last[at]!) wrong.push(`${(last[at]! - ms).toFixed(2)} ms back`);
				if (before === drawnIn && ms !== last[at]) wrong.push(`${(ms - last[at]!).toFixed(2)} ms between two frames`);
			});
			last = next;
			drawnIn = before;
		}
		stop();
		assert.deepEqual(wrong.slice(0, 5), [], `seed ${seed}: ${wrong.length} wrong`);
		loop.readMs = 0;
		loop.run(600);
	}
});

test("a fast animation that joins a slow one goes on from where motion is, by a frame, whenever it comes", (t) => {
	const loop = new VirtualLoop(t);
	for (const wait of [70, 500, 930]) {
		const stopSlow = everyFrame(() => {}, 960);
		t.after(stopSlow);
		loop.run(wait);
		const from = motionTime(loop.now), moved: number[] = [];
		const stopFast = everyFrame(() => moved.push(motionTime(loop.now) - from));
		t.after(stopFast);
		assert.equal(motionTime(loop.now), from, "to join moves nothing by itself");
		loop.run(400);
		assert.deepEqual(moved.slice(0, 5), [1, 2, 3, 4, 5].map((frames) => frames * FRAME_MS), `joined after ${wait} ms`);
		assert.equal(motionTier(), 0, "a loop that only waited is not slow");
		stopFast();
		stopSlow();
		loop.run(600);
	}
});

test("a stall that a slow timer slept through, or was late for, slows the clock once a fast animation joins", (t) => {
	const loop = new VirtualLoop(t);
	// 500 ms end before the slow frame is due; 1300 ms make it late.
	for (const held of [500, 1_300]) {
		const stopSlow = everyFrame(() => {}, 960), from = motionTime(loop.now), moved: number[] = [];
		t.after(stopSlow);
		loop.stall(held);
		const stopFast = everyFrame(() => moved.push(motionTime(loop.now) - from));
		t.after(stopFast);
		loop.run(130);
		assert.equal(motionTier(), 1, `${held} ms held: one stall, one tier`);
		assert.ok(moved.length > 0 && moved[0]! > 0 && moved[0]! <= CADENCE_MS[1], `${held} ms held: ${moved[0]} ms in the first frame`);
		stopFast();
		stopSlow();
		loop.run(600);
	}
});

test("a stop and a new start in one go keep the pace; after a rest it is new", (t) => {
	const loop = new VirtualLoop(t);
	let stop = everyFrame(() => {});
	for (let at = 0; at < 2; at++) { loop.stall(700); loop.run(200); }
	assert.equal(motionTier(), 2);
	assert.equal(lightIsStill(), true);
	stop();
	assert.equal(motionTier(), 0, "nothing moves");
	stop = everyFrame(() => {});
	assert.equal(motionTier(), 2);
	stop();
	loop.run(1_000);
	t.after(everyFrame(() => {}));
	assert.equal(motionTier(), 0);
});

test("animations that come and go fast never hold up the frames of one that stays", (t) => {
	const loop = new VirtualLoop(t);
	let frames = 0, other: (() => void) | undefined;
	t.after(everyFrame(() => frames++, 120));
	for (let at = 0; at < 80; at++) { loop.run(25); if (other) { other(); other = undefined; } else other = everyFrame(() => {}); }
	other?.();
	assert.ok(frames >= 15 && frames <= 17, `${frames} frames in 2 s`);
});

test("an animation stopped by another in the same frame is not drawn again, nor kept", (t) => {
	const loop = new VirtualLoop(t);
	let drawn = 0, stopOther = (): void => {};
	const stop = everyFrame(() => stopOther());
	stopOther = everyFrame(() => drawn++);
	loop.run(600);
	assert.equal(drawn, 0);
	stop();
	assert.equal(loop.pending, 0);
});

test("without stalls motion is real time, at every cadence", (t) => {
	const loop = new VirtualLoop(t), start = loop.now, apart: number[] = [];
	t.after(everyFrame(() => apart.push(Math.abs(motionTime(loop.now - start) - (loop.now - start)))));
	loop.run(10_000);
	assert.ok(apart.length > 100 && Math.max(...apart) < 1e-6);
});

test("a slow animation keeps real time through stalls: a one-second beat never falls behind by more than a beat", (t) => {
	const loop = new VirtualLoop(t), random = seeded(9);
	let slow = 0;
	t.after(everyFrame(() => slow++, 960));
	t.after(everyFrame(() => {}));
	const start = loop.now;
	while (loop.now - start < 96_000) { loop.run(300 + random() * 700); loop.stall(100 + random() * 300); }
	const beats = (loop.now - start) / 960;
	assert.ok(slow >= beats - 2 && slow <= beats + 1, `${slow} of ${beats.toFixed(1)} beats`);
});

test("animations of one rate fire in the same frame whenever they began, so they cost one redraw", (t) => {
	const loop = new VirtualLoop(t), frames = new Map<number, number>();
	const note = () => { frames.set(loop.now, (frames.get(loop.now) ?? 0) + 1); };
	const stops = [everyFrame(() => {})];
	for (let at = 0; at < 4; at++) { stops.push(everyFrame(note, 240)); loop.run(FRAME_MS); }
	frames.clear();
	loop.run(2_400);
	for (const stop of stops) stop();
	assert.deepEqual([...frames.values()], Array(10).fill(4));
	assert.equal(loop.pending, 0, "no animation, no timer");
});

test("stalls slow the frames at once, a tier for each; calm brings them back a tier at a time", (t) => {
	const loop = new VirtualLoop(t);
	t.after(everyFrame(() => {}));
	loop.run(600);
	assert.equal(motionTier(), 0);
	const tiers: number[] = [];
	for (let at = 0; at < 4; at++) { loop.stall(700); loop.run(200); tiers.push(motionTier()); }
	assert.deepEqual(tiers, [1, 2, 3, 3]);
	const seen = [motionTier()];
	for (let at = 0; at < 200 && motionTier() > 0; at++) { loop.run(480); if (seen.at(-1) !== motionTier()) seen.push(motionTier()); }
	assert.deepEqual(seen, [3, 2, 1, 0]);
});

test("a loop kept busy slows the frames though no timer is late, and tries again ever more seldom while it would be busy again", (t) => {
	const loop = new VirtualLoop(t);
	// Each frame draws for 45 ms: 75% of the loop at 60 ms, 38% at 120 ms.
	t.after(everyFrame(() => loop.stall(45)));
	loop.run(6_000);
	assert.equal(motionTier(), 1);
	const tiers: number[] = [];
	for (let at = 0; at < 1_200; at++) { loop.run(500); tiers.push(motionTier()); }
	// 38% is under the line to slow down, but twice that is over it.
	assert.ok(tiers.every((tier) => tier <= 1));
	assert.ok(tiers.filter((tier) => tier === 0).length <= 0.05 * tiers.length, "it hardly ever tries what is too much");
	const rises = tiers.flatMap((tier, at) => (tier === 0 && tiers[at - 1] === 1 ? [at / 2] : []));
	assert.ok(rises.at(-1)! - rises.at(-2)! >= 60, `a minute between tries: ${rises.join(" ")}`);
});

test("work beside the drawing, a third of the loop, does not keep the light off", () => {
	const slowed = { ...CALM_START, tier: 2 as const };
	const { pace } = walk(slowed, Array.from({ length: 200 }, () => ({ spanMs: 240, lateMs: 1, busy: 0.4 })));
	assert.equal(pace.tier, 0);
});

const calm = (spanMs = 60): FrameHealth => ({ spanMs, lateMs: 2, busy: 0.05 });
const walk = (from: Pace, frames: Iterable<FrameHealth>): { pace: Pace; changes: number } => {
	let pace = from, changes = 0;
	for (const frame of frames) { const next = nextPace(pace, frame); if (next.tier !== pace.tier) changes++; pace = next; }
	return { pace, changes };
};

test("noise under one lost frame never changes the tier", () => {
	for (const seed of SEEDS) {
		const random = seeded(seed);
		const { changes } = walk(CALM_START, Array.from({ length: 2_000 }, () => ({ spanMs: 60, lateMs: random() * 60, busy: random() * 0.5 })));
		assert.equal(changes, 0, `seed ${seed}`);
	}
});

test("whatever the load, the tier never swings: a rise that fails doubles the wait for the next one", () => {
	for (const seed of SEEDS) {
		const random = seeded(seed), stallChance = random() * 0.08;
		let pace = CALM_START, changes = 0, at = 0;
		while (at < 600_000) {
			const cadence = CADENCE_MS[pace.tier], lateMs = random() < stallChance ? 100 + random() * 900 : random() * 12;
			const next = nextPace(pace, { spanMs: cadence + lateMs, lateMs, busy: random() * 0.4 });
			assert.ok(Math.abs(next.tier - pace.tier) <= 1, "one tier at a time");
			if (next.tier < pace.tier) assert.ok(lateMs < 30, "it never speeds up on a late frame");
			if (next.tier !== pace.tier) changes++;
			pace = next;
			at += cadence + lateMs;
		}
		// Ten minutes: each rise needs 2.4 calm seconds, so 500 changes are possible; a swinging clock would use them.
		assert.ok(changes <= 150, `seed ${seed}: ${changes} changes in ten minutes at ${(stallChance * 100).toFixed(1)}% stalled frames`);
	}
});

test("stalls alone never take the last step: when the loop is free between them, an even four frames a second reads better", () => {
	let pace = CALM_START;
	for (let at = 0; at < 50; at++) pace = nextPace(pace, { spanMs: 700, lateMs: 600, busy: 0.4 });
	assert.equal(pace.tier, 2);
	for (let at = 0; at < 50; at++) pace = nextPace(pace, { spanMs: 700, lateMs: 0, busy: 0.95 });
	assert.equal(pace.tier, 3);
});

test("at a slow cadence a frame has slipped only when three quarters of a beat are gone, and less keeps the calm that was gathered", () => {
	for (const tier of [0, 1, 2, 3] as const) {
		const from: Pace = { ...CALM_START, tier, calmMs: 1_000, sinceRiseMs: 500 }, slipMs = [90, 90, 180, 360][tier]!;
		const after = (lateMs: number): Pace => nextPace(from, { spanMs: CADENCE_MS[tier] + lateMs, lateMs, busy: 0.1 });
		for (const lateMs of [60, 90, 120, 179, 180, 240, 359].filter((ms) => ms < slipMs)) {
			assert.equal(after(lateMs).calmMs, 1_000, `tier ${tier}: ${lateMs} ms late is no slip`);
			assert.equal(after(lateMs).holdMs, CALM_START.holdMs);
			assert.equal(after(lateMs).tier, tier);
		}
		assert.equal(after(slipMs).calmMs, 0, `tier ${tier}: ${slipMs} ms late is a slip`);
		assert.equal(after(slipMs).holdMs, 2 * CALM_START.holdMs, "and the rise before it came too early");
	}
});

test("a long calm forgets old trouble", () => {
	const troubled = walk(CALM_START, Array.from({ length: 40 }, (_, at) => (at % 5 ? calm(900) : { spanMs: 900, lateMs: 800, busy: 0.9 }))).pace;
	assert.ok(troubled.holdMs > CALM_START.holdMs);
	const rested = walk(troubled, Array.from({ length: 4_000 }, () => calm(60))).pace;
	assert.equal(rested.tier, 0);
	assert.equal(rested.holdMs, CALM_START.holdMs);
});

test("every cadence is a whole number of the one before it, so a slow frame shows a drawing that a smooth one would", () => {
	assert.equal(CADENCE_MS[0], FRAME_MS);
	CADENCE_MS.slice(1).forEach((ms, at) => assert.equal(ms, 2 * CADENCE_MS[at]!));
});

test("PI_EXTRAS_MOTION_CADENCE holds one cadence; anything else leaves the clock to itself", (t) => {
	assert.deepEqual([undefined, "", "auto", "61", "60", "120", "240", "480"].map(paceSetting), [undefined, undefined, undefined, undefined, 0, 1, 2, 3]);
	const before = process.env.PI_EXTRAS_MOTION_CADENCE;
	process.env.PI_EXTRAS_MOTION_CADENCE = "240";
	t.after(() => { if (before === undefined) delete process.env.PI_EXTRAS_MOTION_CADENCE; else process.env.PI_EXTRAS_MOTION_CADENCE = before; });
	const loop = new VirtualLoop(t), at: number[] = [];
	const stop = everyFrame(() => at.push(loop.now));
	loop.run(1_000);
	loop.stall(900);
	loop.run(5_000);
	assert.equal(motionTier(), 2);
	assert.equal(at[1]! - at[0]!, 240);
	stop();
});

test("a frame that throws costs neither the others nor the timer", (t) => {
	const loop = new VirtualLoop(t);
	let drawn = 0;
	const stops = [everyFrame(() => { throw new Error("a broken row"); }), everyFrame(() => drawn++)];
	loop.run(600);
	for (const stop of stops) stop();
	assert.equal(drawn, 10);
});
