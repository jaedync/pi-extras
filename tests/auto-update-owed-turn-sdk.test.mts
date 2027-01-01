/**
 * A message of another package that comes while Pi restarts for an update,
 * with Pi's own session: the process that ends sends no request for it, and
 * the next Pi gives it one turn.
 */
import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { OWED_TURN_MS, OWED_TURN_TYPE } from "../lib/auto-update/owed-turn.ts";
import { removeScratch, until } from "./support/reload-harness.mts";
import { pause, quitLast, startPi, told } from "./support/update-restart.mts";

afterEach(quitLast);
after(removeScratch);

test("a message of another package gets its turn in the next Pi, once, and none in the Pi that ends", async () => {
	const old = await startPi();
	await old.session.prompt("Hello");
	old.decide();
	old.foreign("The build is red.");
	await until("the run of the message ends", () => old.session.isIdle && told(old, "foreign").messages === 1);
	assert.equal(old.requests(), 1, "only the one for the prompt: the run was stopped before its own");
	await old.quit();

	const next = await startPi(old.file);
	assert.equal(next.requests(), 0);
	await until("the next Pi handles it", () => told(next, "foreign").replies === 1, OWED_TURN_MS + 30_000);
	assert.deepEqual([next.requests(), told(next, "foreign").messages, told(next, OWED_TURN_TYPE).messages], [1, 1, 1]);
	await next.quit();

	const third = await startPi(old.file);
	await pause(OWED_TURN_MS + 300);
	assert.equal(third.requests(), 0, "the message has its reply");
	await third.quit();
});
