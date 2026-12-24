/**
 * The helper process: `node helper.ts`, one job, one answer. Pi never opens
 * the index itself, since SQLite would hold its event loop, and a thread in Pi
 * would not do: a query that never ends can't be stopped in a thread, and
 * would keep Pi from exiting.
 *
 * This main thread keeps the limits while worker.ts works. It kills the whole
 * process at a limit, and when stdin closes: then Pi is gone, or wants no
 * answer any more. SQLite recovers from that at the next start, and a build
 * goes on after its last commit.
 */
import { isBuiltin } from "node:module";
import { constants, setPriority } from "node:os";
import { createInterface } from "node:readline";
import { Worker } from "node:worker_threads";
import type { Answer, FromWorker, Request } from "./protocol.ts";

const MEMORY_CHECK_MS = 100;

const end = (): void => { process.kill(process.pid, "SIGKILL"); };
let answered = false;

function answer(result: Answer): void {
	if (answered) return;
	answered = true;
	process.stdout.write(`${JSON.stringify(result)}\n`, end);
}

const fail = (message: string): void => answer({ kind: "error", message });

function start({ job, limits }: Request): void {
	if (!isBuiltin("node:sqlite")) {
		fail(`session_log needs Node's own SQLite (node:sqlite), and Node ${process.version} here has none.`);
		return;
	}
	// For the thread too, which takes both over from this one.
	process.umask(0o077);
	const isBuild = job.op === "build";
	if (isBuild) setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
	const seconds = (ms: number): number => Math.round(ms / 100) / 10;
	let limit = isBuild ? undefined : setTimeout(() => fail(`The index was not ready after ${seconds(limits.refreshMs)} seconds. Try again.`), limits.refreshMs);
	setInterval(() => {
		if (process.memoryUsage.rss() > limits.memoryMb * 1024 * 1024) fail(`Stopped: this needed more than ${limits.memoryMb} MB of memory. Select fewer or shorter rows.`);
	}, MEMORY_CHECK_MS);
	const worker = new Worker(new URL("./worker.ts", import.meta.url), { workerData: { job, limits } satisfies Request });
	worker.on("message", (message: FromWorker) => {
		if ("answer" in message) {
			answer(message.answer);
			return;
		}
		clearTimeout(limit);
		limit = setTimeout(() => fail(`The query was stopped after ${seconds(limits.queryMs)} seconds. Narrow it: use messages_fts MATCH in place of LIKE, a time range, or a LIMIT.`), limits.queryMs);
	});
	worker.on("error", (error: Error & { code?: string }) => fail(`The index failed (${error.code ?? error.name}).`));
}

const input = createInterface({ input: process.stdin });
input.once("line", (line) => start(JSON.parse(line)));
input.once("close", end);
