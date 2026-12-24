/** A few synthetic sessions, an index place beside them, and questions to real helper processes. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { ask, type AskOptions, stopBuild } from "../../lib/session-log/client.ts";
import type { Answer, Job } from "../../lib/session-log/protocol.ts";
import { assistant, header, type SessionPlace, sessionPlace, user } from "./session-files.ts";

export interface HelperPlace extends SessionPlace {
	readonly place: Pick<Job, "index" | "source">;
	query(sql: string, options?: AskOptions): Promise<Answer>;
	op(op: "build" | "status" | "delete", options?: AskOptions): Promise<Answer>;
}

export function helperPlace(t: { after(done: () => Promise<void>): void }, files = 3): HelperPlace {
	const world = sessionPlace();
	const place = { index: join(world.dir, "cache", "session-log", "index.db"), source: { root: world.root, exclude: [] } };
	for (let i = 0; i < files; i++) world.write(`--work-app--/2026_s${i}.jsonl`, header(`s${i}`, i) + user(`u${i}`, 10 + i, `question ${i} about op01-host`) + assistant(`a${i}`, 20 + i, `answer ${i}`));
	t.after(async () => { await stopBuild(place.index); world.done(); });
	return { ...world, place, query: (sql, options) => ask({ ...place, op: "query", sql }, options), op: (op, options) => ask({ ...place, op }, options) };
}

export function rowsOf(answer: Answer) {
	if (answer.kind !== "rows") return assert.fail(JSON.stringify(answer));
	return answer.rows;
}
export const errorOf = (answer: Answer): string => (answer.kind === "error" ? answer.message : assert.fail(JSON.stringify(answer)));

/** Asks until the build in the background is done. */
export async function untilRows(work: () => Promise<Answer>): Promise<Answer> {
	for (;;) {
		const answer = await work();
		if (answer.kind !== "building") return answer;
	}
}
