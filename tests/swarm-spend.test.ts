import { test } from "node:test";
import assert from "node:assert/strict";
import { goShareText, nearCapText, spendText } from "../lib/swarm/spend.ts";

const agent = (cost: number, input: number, output: number) => ({ usage: { input, output, cacheRead: 1_000, cacheWrite: 0, cost } });

test("a run's spend is list dollars and all its tokens, cached ones too", () => {
	assert.equal(spendText([agent(0.2, 5_000_000, 100_000), agent(0.13, 2_000_000, 98_000)]), "$0.33 · 7.2M tok");
	assert.equal(spendText([agent(0.0012, 900, 100)]), "$0.0012 · 2.0k tok");
	assert.equal(spendText([{ usage: { input: 0, output: 0, cost: 0 } }, {}]), undefined);
});

test("Go allowance shows as a share of a 5-hour window, and its cap once it is near", () => {
	assert.equal(goShareText({ units: 0.2, cap: 3, window: 12 }), "Go: 1.7% of a 5-hour window, stops at 25%");
	assert.equal(goShareText({ units: 2.4, window: 12 }), "Go: 20% of a 5-hour window");
	assert.equal(goShareText({ units: 0, cap: 3, window: 12 }), undefined, "no Go agent ran");
	assert.equal(goShareText({ units: 1, cap: 3 }), undefined);
	assert.equal(nearCapText({ units: 2.39, cap: 3 }), undefined);
	assert.equal(nearCapText({ units: 2.56, cap: 3 }), "85% of its Go cap");
	assert.equal(nearCapText({ units: 2.999, cap: 3 }), "99% of its Go cap");
	assert.equal(nearCapText({ units: 5 }), undefined);
});
