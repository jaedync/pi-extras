/**
 * A parent that starts a looping swarm script and prints its process id, so a
 * test can kill this parent hard and check that the script's process dies too.
 */
import { runScript } from "../../lib/swarm/sandbox.ts";

const run = runScript("while (true) {}", undefined, {
	agent: async () => null,
	vote: async () => null,
	phase: () => undefined,
	log: () => undefined,
});
process.stdout.write(`${run.pid}\n`);
await run.done;
