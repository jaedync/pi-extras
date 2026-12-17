/**
 * Where a child's report goes when its run ends (team.ts `finish`): to a
 * question its parent waits on, to its parent, or to main. Agents it owed an
 * answer get how its run ended; anyone else waiting on its answer stops
 * waiting. A peer's run that ended quietly does not wake its parent.
 */
import { checkFailed } from "./checks.ts";
import { panelText, reportText } from "./format.ts";
import { MAIN } from "./names.ts";
import { heldForPanel, panelBusy, panelOf } from "./panel.ts";
import type { OpenQuestions } from "./questions.ts";
import type { Routing } from "./routing.ts";
import { type AgentRecord, LIVE_STATES, type MainDelivery } from "./types.ts";
import { footerTree, sourceCheckout, worktreeFooter } from "./worktree.ts";

export interface HandUpHost {
	readonly questions: OpenQuestions;
	readonly routing: Routing;
	list(): AgentRecord[];
	get(name: string): AgentRecord | undefined;
	deliverToMain(delivery: MainDelivery): void;
	now(): number;
	/** Marks the panel's message as sent, so the members' later runs report on their own. */
	panelDone(names: readonly string[]): void;
}

/** Hands `record`'s report on; `silent` when its parent stopped it and has the record from that call. */
export function handUp(host: HandUpHost, record: AgentRecord, silent: boolean): void {
	const { name } = record;
	// The report answers anything main was waiting on.
	const { owedMain, peerRun } = host.routing.ended(name);
	const { parentAsked, unanswered } = payOwed(host, record);
	// A peer's run that ended quietly is news for the parent's next turn, unless it answers the parent or main.
	// A check that did not pass is news either way, and so is any report to a parent whose run waits on its subagents.
	// A report that a spawn of the same parent waits for wakes the parent too (owner's decision, 2026-12-17): main
	// slept through one for an hour. Its still-working line names the spawn it starts (status.ts).
	const parentWaits = host.get(record.parent)?.state === "waiting";
	// So is a report written at the budget: the work may be incomplete.
	const quiet = peerRun && record.state === "idle" && !record.budgetEnd && !checkFailed(record) && !parentAsked && !owedMain && !parentWaits;
	// A parent waiting on this child's answer gets the report as that answer.
	const asked = parentQuestion(host, record);
	if (asked) asked.resolve(reportText(record, host.now()));
	// A panel member's report waits for the others, also one its parent stopped: the last to end sends them all.
	// Also one whose report answered a question, or the others' reports would wait for it forever.
	if (heldForPanel(record)) panelUp(host, record);
	else if (!asked && !silent) reportUp(host, record, quiet);
	// Its parent has the report; anyone else it owed an answer gets how its run ended instead.
	tellUnanswered(host, name, unanswered, reportText(record, host.now()));
	endOtherQuestions(host, record);
}

/**
 * A resume that could not launch: its parent, and main when main asked it,
 * get the failure; anyone else it owed an answer hears that none will come.
 */
export function handUpFailure(host: HandUpHost, failure: AgentRecord, owedMain: boolean): void {
	const text = reportText(failure, host.now());
	const { unanswered } = payOwed(host, failure);
	const asked = parentQuestion(host, failure);
	if (asked) asked.resolve(text);
	else if (failure.swarm !== undefined) return;
	else if (failure.parent === MAIN) host.deliverToMain({ kind: "report", record: failure });
	else host.routing.deliver(failure.name, failure.parent, text, true);
	if (owedMain && failure.parent !== MAIN) host.deliverToMain({ kind: "report", record: failure });
	tellUnanswered(host, failure.name, unanswered, text);
	endOtherQuestions(host, failure);
}

/** Anyone but its parent waiting on `record` would wait out the whole timeout for an answer that can't come. */
function endOtherQuestions(host: HandUpHost, record: AgentRecord): void {
	for (const [asker, questions] of host.questions.entries()) {
		if (asker === record.parent) continue;
		for (const question of questions.filter((open) => open.to === record.name)) question.reject(new Error(`${record.name} ended without answering (${record.state}). Continue without its answer, or message it again: a finished agent resumes to handle a message.`));
	}
}

/** The question its parent waits on it for, if any; the report is its answer. */
const parentQuestion = (host: HandUpHost, record: AgentRecord) => host.questions.of(record.parent).find((question) => question.to === record.name);

/** Tells each agent that `name` owed an answer that its run ended, with its report. */
function tellUnanswered(host: HandUpHost, name: string, unanswered: readonly string[], report: string): void {
	for (const asker of unanswered) host.routing.deliver(name, asker, `${name} ended without answering you. ${report}`, true, `Report from ${name}`);
}

/** Settles what `record` owed: whether its parent asked it, and who else did. */
function payOwed(host: HandUpHost, record: AgentRecord): { parentAsked: boolean; unanswered: string[] } {
	const unanswered: string[] = [];
	let parentAsked = false;
	for (const asker of host.list().filter((entry) => entry.owed?.includes(record.name)).map((entry) => entry.name)) {
		if (!host.routing.payOwed(asker, record.name)) continue;
		if (asker === record.parent) parentAsked = true;
		else unanswered.push(asker);
	}
	return { parentAsked, unanswered };
}

/**
 * The report to its parent, which a blocking parent gets from its wait
 * instead. A parent that failed or was stopped can't read it, so it goes to
 * the nearest live ancestor, or main: no report is lost.
 */
function reportUp(host: HandUpHost, record: AgentRecord, quiet: boolean): void {
	// A swarm worker's result is its run's to read (team.ts `whenDone`); main gets the run's one report.
	if (record.swarm !== undefined) return;
	const to = reportTarget(host, record);
	const orphan = to !== record.parent;
	if (record.blocking && !orphan) return;
	const sent = orphan ? orphanFooter(host, record, to) : record;
	if (to === MAIN) return host.deliverToMain({ kind: "report", record: sent, ...(quiet && !orphan ? { quiet } : {}) });
	const why = orphan ? `${record.name}'s parent ${record.parent} has ended, so its report comes to you.\n` : "";
	host.routing.deliver(record.name, to, `${why}${reportText(sent, host.now())}`, !quiet || orphan, `Report from ${record.name}`);
}

/** The panel's message, once no other member works; it goes where `record`'s report would. */
export function panelUp(host: HandUpHost, record: AgentRecord): void {
	const members = panelOf(record, host.list());
	if (panelBusy(members, record.name)) return;
	host.panelDone(members.map((member) => member.name));
	const to = reportTarget(host, record);
	if (to === MAIN) return host.deliverToMain({ kind: "panel", panel: record.panel!, records: members });
	host.routing.deliver(record.name, to, panelText(record.panel!, members, host.now()), true, `Report from the panel ${record.panel}`);
}

/**
 * The Apply line of a report whose worktree an ended agent owns or made: that
 * agent's own Apply line is a tree written when it ended. A helper in its
 * worktree applies what changed since; a worktree made from it applies to
 * that agent's own source checkout.
 */
function orphanFooter(host: HandUpHost, record: AgentRecord, to: string): AgentRecord {
	const { worktree } = record;
	if (!worktree || host.get(to)?.worktree?.path === worktree.path) return record;
	if (record.sharesWorktree) {
		let owner = host.get(record.parent);
		while (owner?.sharesWorktree) owner = host.get(owner.parent);
		const since = owner?.worktreeReport ? footerTree(owner.worktreeReport) : undefined;
		return { ...record, sharesWorktree: undefined, worktreeReport: worktreeFooter(worktree, since ? { since } : {}) };
	}
	const parent = host.get(record.parent);
	const source = sourceCheckout(worktree.path);
	// A receiver that works in the worktree this one was made from (a live lead whose helper made it) applies there, as the line says.
	if (!parent?.worktree || source !== parent.worktree.path || host.get(to)?.worktree?.path === source) return record;
	return { ...record, worktreeReport: worktreeFooter(worktree, { into: sourceCheckout(source) }) };
}

function reportTarget(host: HandUpHost, record: AgentRecord): string {
	const parent = host.get(record.parent);
	if (!parent || (parent.state !== "failed" && parent.state !== "stopped")) return record.parent;
	for (let above = host.get(parent.parent); above; above = host.get(above.parent)) if (LIVE_STATES.has(above.state)) return above.name;
	return MAIN;
}
