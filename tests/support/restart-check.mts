/**
 * The rules of the restart fuzz (auto-update-restart-fuzz.test.mts says them), read from the ledger of its Pis
 * (restart-life.mts) and from the session at the end.
 */
import assert from "node:assert/strict";
import { type Fact, toldIn } from "./restart-life.mts";

/** Plays the ledger back against the rules above, and fails with each fact that broke one. */
export function check(facts: readonly Fact[], entries: readonly unknown[]): void {
	const messages = entries as ReadonlyArray<{ type: string; customType?: string; details?: { waitsForTurn?: boolean }; message?: { role: string } }>;
	const waits = new Set(messages.filter(({ details }) => details?.waitsForTurn).flatMap((entry) => toldIn(JSON.stringify(entry))));
	const replies = new Set<string>(messages.filter(({ message }) => message?.role === "assistant").flatMap((entry) => JSON.stringify(entry).match(/(?<=Reply )\d+\.\d+/g) ?? []));
	const faults: string[] = [];
	const known = new Set<string>(), asked = new Set<string>(), answered = new Set<string>(), unwritten = new Set<string>(), ended = new Set<string>(), stoppedWith = new Set<string>();
	let jobs: readonly string[] = [], failed = false, decided = false, stopped = false, queued = false, handedOver: readonly string[] = [], last: readonly string[] = [];
	const notIn = (names: Iterable<string>, others: ReadonlySet<string>) => [...names].filter((name) => !others.has(name));
	const story = facts.map((fact) => {
		const wrong: string[] = [];
		if ("known" in fact) known.add(fact.known);
		else if ("started" in fact) jobs = [...jobs, fact.started];
		else if ("ends" in fact) ended.add(fact.ends);
		else if ("decided" in fact) decided = true;
		else if ("fails" in fact && fact.fails === "session") for (const name of fact.of) unwritten.add(name);
		else if ("fails" in fact) failed ||= fact.fails === "hand-over";
		else if ("quit" in fact || "killed" in fact) {
			const restarts = "quit" in fact && decided;
			handedOver = restarts && !failed ? jobs : [];
			queued = stopped && !restarts;
			if ("quit" in fact) unwritten.clear();
		} else if ("start" in fact) {
			jobs = [];
			for (const name of notIn(notIn(known, asked), new Set(fact.told))) if (queued || unwritten.has(name)) known.delete(name);
			for (const name of fact.told) if (stoppedWith.has(name) && !waits.has(name) && !asked.has(name)) { asked.add(name); answered.add(name); }
			unwritten.clear();
			stoppedWith.clear();
			failed = decided = stopped = queued = false;
			// Too late for a turn: what waits in the session stays a quiet note.
			if (fact.late) for (const name of fact.told) if (waits.has(name) && !asked.has(name)) { asked.add(name); answered.add(name); }
		} else if ("jobs" in fact) {
			const lost = notIn(handedOver, new Set(fact.jobs));
			if (lost.length > fact.more) wrong.push(`Pi lost track of ${lost}`);
			jobs = fact.jobs;
			handedOver = [];
		} else if ("request" in fact) {
			stopped = false;
			if (decided && !fact.others) wrong.push("a Pi that restarts asks");
			if (!fact.others && notIn(fact.has, answered).length === 0) wrong.push("a turn with no news");
			if (!decided || replies.has(fact.request)) for (const name of fact.has) asked.add(name);
			if (replies.has(fact.request)) for (const name of fact.has) answered.add(name);
			last = fact.has;
		} else if ("stopped" in fact) {
			stopped = true;
			for (const name of ended) stoppedWith.add(name);
			for (const name of last) answered.add(name);
		} else if ("settled" in fact && !stopped) {
			const unheard = notIn(known, asked);
			if (unheard.length > 0) wrong.push(`no turn for ${unheard}`);
			for (const name of unheard) asked.add(name);
		}
		faults.push(...wrong);
		return [JSON.stringify(fact), ...wrong.map((what) => `^^^ ${what}`)].join("\n");
	});
	for (const name of known) {
		const copies = messages.filter((entry) => (entry.customType === "subagent-report" || entry.customType === "shell-job-complete") && toldIn(JSON.stringify(entry)).includes(name)).length;
		if (copies !== 1) faults.push(`${name} is in the session ${copies} times`);
	}
	assert.ok(faults.length === 0, `${faults.map((fault) => `FAULT ${fault}`).join("\n")}\n${story.join("\n")}\n`);
}
