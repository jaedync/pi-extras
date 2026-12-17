/**
 * One process that contends for the machine's local slots (tests/swarm-local-slots.test.ts):
 * it takes a slot `times` times, holds it a moment, and prints when it got
 * in and when it left, on the monotonic clock every process shares.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { LocalSlots } from "../../lib/swarm/local-slots.ts";

const [dir = "", name = "0", times = "10"] = process.argv.slice(2);
const slots = new LocalSlots(dir, 2);
for (let round = 0; round < Number(times); round++) {
	const key = `${name}:${round}`;
	while (!slots.ask(key)) await sleep(1 + Math.random() * 3);
	process.stdout.write(`in ${process.hrtime.bigint()}\n`);
	await sleep(Math.random() * 4);
	process.stdout.write(`out ${process.hrtime.bigint()}\n`);
	slots.release(key);
}
