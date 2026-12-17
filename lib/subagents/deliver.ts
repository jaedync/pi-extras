/**
 * How the team's messages reach the main session.
 *
 * - A note, a question, or the answer to something main asked wakes main:
 *   read at its next turn boundary while it works, a new turn when it is
 *   idle (see `Route` in contract.ts). Children send notes
 *   only when they would change what main is doing, so none may wait for a
 *   report. Notes landing together share the turn the first one started.
 * - What the user said to a child directly is recorded for main without
 *   waking it: the user is there and did it on purpose.
 * - Reports wake main too, batched: reports landing within `batchMs` of each
 *   other become one message and one turn. Children main started in the same
 *   turn form a group, and a report waits (up to `groupWaitMs`) for the rest
 *   of its group, so parallel work lands as one message. A child the user
 *   stopped doesn't wake it, nor does one from a run that began with main's
 *   question, answered it and did no more work. That report still shows its
 *   header, so the run's time, cost and tokens are on screen. A report of a
 *   run that another child's message started, and that ended quietly, is
 *   posted at once without waking main; main reads it at its next turn.
 *
 * Everything sent but not yet in the transcript is kept as pending, so the
 * widget can show it queued until Pi appends it.
 *
 * When main can take it decides how mail goes (`Route`). Mail never waits in
 * Pi's steering queue, which Esc clears to put the user's own queued text
 * back in the editor: while main works, a message lands at its next turn
 * boundary instead, and main is kept from settling until it has replied
 * after it (`owed`). Mail that starts a turn of its own is owed the same way
 * once it lands. While main is idle but compacting, mail waits, since a
 * turn started then would run on the context being summarized. A /compact
 * stops main's turn first, so mail that landed in it gets a reminder that
 * wakes main once the compaction is done (`remind`).
 */
import { type HeldMail, type HostMail, type MailDetails, type MainContext, MESSAGE_TYPE, type OutgoingMessage, type PendingItem, REPORT_TYPE, reportSenders, type ReportSummary, type Route } from "./contract.ts";
import { reportWithCheck } from "./checks.ts";
import { noteText, panelText, questionText, reminderText, reportText } from "./format.ts";
import type { EndedRun } from "./status.ts";
import type { AgentRecord, MainDelivery } from "./types.ts";

/** How far back a reconcile looks; pending messages are always recent. */
export const RECONCILE_WINDOW = 200;
/** How often held mail checks whether main can take it, between the events that say so. */
const HOLD_RETRY_MS = 250;

export interface MainPort {
	send(message: OutgoingMessage, options: { triggerTurn: boolean; deliverAs?: "steer" }): void;
}

export function summarize(record: AgentRecord): ReportSummary {
	const { input, output, cacheRead, cacheWrite } = record.usage;
	const prompt = input + cacheRead + cacheWrite;
	// The user's report row shows the run's check after the agent's words.
	const report = reportWithCheck(record);
	return {
		name: record.name, model: record.model, state: record.state, cost: record.usage.cost, toolCalls: record.toolCalls,
		...(prompt + output > 0 ? { tokens: { input: prompt, output } } : {}),
		...(record.answeredMain ? { answered: true as const } : {}),
		...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
		...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
		...(report !== undefined ? { report } : {}),
		...(record.error !== undefined ? { error: record.error } : {}),
		...(record.stopReason !== undefined ? { stopReason: record.stopReason } : {}),
		...(record.budgetEnd !== undefined ? { budgetEnd: record.budgetEnd } : {}),
		...(record.sessionFile !== undefined ? { sessionFile: record.sessionFile } : {}),
	};
}

/** Who sent mail, as a reminder names them: the sender, or every agent whose report it carries. */
function ownerOf(details: MailDetails): string {
	return details.kind === "report" ? reportSenders(details.reports.map((report) => report.name)) : details.from;
}

/** An assistant message main finished, rather than one that was stopped or failed. */
function isReply(entry: unknown): boolean {
	const e = entry as { type?: string; message?: { role?: string; stopReason?: string } };
	return e.type === "message" && e.message?.role === "assistant" && e.message.stopReason !== "aborted" && e.message.stopReason !== "error";
}

/** The id of a subagent message or report, as Pi holds it; undefined for anything else. */
function mailId(message: unknown): string | undefined {
	const m = message as { role?: string; customType?: string; details?: { id?: unknown } } | undefined;
	const ours = m?.role === "custom" && (m.customType === MESSAGE_TYPE || m.customType === REPORT_TYPE);
	return ours && typeof m.details?.id === "string" ? m.details.id : undefined;
}

export function reportsText(records: readonly AgentRecord[], now: number): string {
	return records.map((record) => reportText(record, now)).join("\n\n---\n\n");
}

export class MainMail implements HostMail {
	private readonly pendingItems = new Map<string, PendingItem>();
	private batch: AgentRecord[] = [];
	private timer: ReturnType<typeof setTimeout> | null = null;
	private readonly held = new Map<string, { records: AgentRecord[]; timer: ReturnType<typeof setTimeout> }>();
	private seq = 0;
	private closed = false;
	/** Mail not yet handed to Pi, oldest first; it waits while main can't take it. */
	private outbox: HeldMail[] = [];
	/** The id of the last reminder that went without a turn: while main owes only it, another would repeat it. */
	private quietReminder: string | undefined;
	private retryTimer: ReturnType<typeof setTimeout> | null = null;
	/** Mail that landed while main worked and that main has not replied after yet: id to who sent it. */
	private readonly owing = new Map<string, string>();
	/**
	 * Mail sent to start a turn of its own, not yet seen landing: id to who sent
	 * it. It is owed once its turn starts with it (`acknowledge`); until then Pi
	 * may still hold it, and a turn Pi fails to start never shows it, so owing
	 * it sooner could keep main from settling for good.
	 */
	private readonly starting = new Map<string, string>();
	private readonly route: () => Route;
	private readonly retryMs: number;
	private readonly port: MainPort;
	private readonly batchMs: number;
	private readonly groupWaitMs: number;
	private readonly groupBusy: (group: string, except: string) => boolean;
	private readonly now: () => number;
	private readonly onChange: () => void;
	private readonly status: (except: readonly string[], ended: readonly EndedRun[]) => string | undefined;

	constructor(options: {
		port: MainPort;
		batchMs: number;
		groupWaitMs?: number;
		/** Whether another member of the group is still working. */
		groupBusy?: (group: string, except: string) => boolean;
		now?: () => number;
		onChange?: () => void;
		/** Where main is now; without it, mail always goes as if main were idle. */
		route?: () => Route;
		retryMs?: number;
		/**
		 * The line each delivery ends with about the live agents besides those it names (status.ts); none without it.
		 * `ended`: the runs whose reports it carries, with their end times from the reports; empty for any other mail.
		 */
		status?: (except: readonly string[], ended: readonly EndedRun[]) => string | undefined;
	}) {
		this.port = options.port;
		this.route = options.route ?? (() => "wake");
		this.retryMs = options.retryMs ?? HOLD_RETRY_MS;
		this.batchMs = options.batchMs;
		this.groupWaitMs = options.groupWaitMs ?? 0;
		this.groupBusy = options.groupBusy ?? (() => false);
		this.now = options.now ?? Date.now;
		this.onChange = options.onChange ?? (() => undefined);
		this.status = options.status ?? (() => undefined);
	}

	deliver(delivery: MainDelivery): void {
		// Children stopped by a shutdown report into a session that is going away.
		if (this.closed) return;
		if (delivery.kind === "report") {
			const { record } = delivery;
			// Nothing waits on it, so it neither joins a batch nor waits for its group.
			if (delivery.quiet) return this.postReports([record], false);
			this.remember({ id: `pending-report-${record.name}`, kind: "report", from: record.name, text: "report", at: this.now() });
			const group = record.group;
			if (group && this.groupWaitMs > 0 && this.groupBusy(group, record.name)) {
				const held = this.held.get(group);
				if (held) held.records.push(record);
				else this.held.set(group, { records: [record], timer: setTimeout(() => this.release(group), this.groupWaitMs) });
				return;
			}
			if (group) this.release(group, false);
			this.batch.push(record);
			this.timer ??= setTimeout(() => this.flush(), this.batchMs);
			return;
		}
		if (delivery.kind === "panel") return this.postReports(delivery.records, true, panelText(delivery.panel, delivery.records, this.now()));
		if (delivery.kind === "swarm") return this.postReports([delivery.record], true, delivery.text);
		const id = this.nextId();
		if (delivery.kind === "relay") {
			const said = delivery.answered ? `The user answered ${delivery.to}'s question directly:` : `The user messaged ${delivery.to} directly:`;
			this.remember({ id, kind: "relay", from: delivery.from, text: `to ${delivery.to}: ${delivery.text}`, at: this.now() });
			this.post({ customType: MESSAGE_TYPE, content: `${said}\n${delivery.text}`, display: true, details: { id, ...delivery } }, false);
			return;
		}
		const content = delivery.kind === "question" ? questionText(delivery.from, delivery.text) : delivery.kind === "reply"
			? `Answer from ${delivery.from}:\n${delivery.text}` : noteText(delivery.from, delivery.text);
		this.remember({ id, kind: delivery.kind, from: delivery.from, text: delivery.text, at: this.now() });
		this.post({ customType: MESSAGE_TYPE, content, display: true, details: { id, kind: delivery.kind, from: delivery.from, text: delivery.text } }, true);
	}

	/** Moves a group's held reports into the batch. */
	private release(group: string, schedule = true): void {
		const held = this.held.get(group);
		if (!held) return;
		clearTimeout(held.timer);
		this.held.delete(group);
		this.batch.push(...held.records);
		if (schedule) this.timer ??= setTimeout(() => this.flush(), this.batchMs);
	}

	/** Sends the batched reports now. */
	flush(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		const records = this.batch;
		this.batch = [];
		if (records.length === 0) return;
		for (const record of records) this.pendingItems.delete(`pending-report-${record.name}`);
		// A stop someone asked for is no news; a run stopped over its budget is.
		this.postReports(records, records.some((record) => (record.state !== "stopped" || record.stopReason !== undefined) && !record.answeredMain));
	}

	/** Reports sent together, as one message. */
	private postReports(records: readonly AgentRecord[], wakes: boolean, content = reportsText(records, this.now())): void {
		const id = this.nextId();
		this.remember({ id, kind: "report", from: reportSenders(records.map((record) => record.name)), text: "report", at: this.now() });
		// Every report shows its header; one that only repeats an answer keeps its text folded.
		this.post({ customType: REPORT_TYPE, content, display: true, details: { id, kind: "report", reports: records.map(summarize) } }, wakes);
	}

	/**
	 * Nothing waits to reach main or to show in its transcript, and main owes
	 * no reply: another mail could take over and lose nothing.
	 */
	idle(): boolean {
		return this.pendingItems.size === 0 && this.batch.length === 0 && this.held.size === 0 && this.outbox.length === 0 && this.owing.size === 0;
	}

	/** Whether mail that wakes main waits to be handed over. */
	waiting(): boolean {
		return this.outbox.some((item) => item.wakes);
	}

	/**
	 * Everything not yet handed to Pi, reports still batched or held included,
	 * taken out to be appended at a boundary instead (headless.ts). `wakes` says
	 * whether any of it asks main for a turn.
	 */
	takeAll(): { messages: OutgoingMessage[]; wakes: boolean } {
		const taken = this.takeOutbox();
		return { messages: taken.map((item) => this.withStatus(item.message)), wakes: taken.some((item) => item.wakes) };
	}

	/**
	 * Everything not yet handed to Pi, item by item, reports still batched or
	 * held included, for a host that closes (host-state.ts); the mail takes
	 * nothing more after. The host first makes its route hold, so a report
	 * flushed here is not sent on its own.
	 */
	drain(): HeldMail[] {
		const taken = this.takeOutbox();
		this.dispose();
		return taken;
	}

	/** Releases every held group, flushes the batch and empties the outbox. */
	private takeOutbox(): HeldMail[] {
		for (const group of [...this.held.keys()]) this.release(group, false);
		this.flush();
		return this.outbox.splice(0);
	}

	/** Mail an earlier host could not hand over, posted again in the order it came (`drain`). */
	resend(items: readonly HeldMail[]): void {
		for (const { message, wakes, owed } of items) {
			const { details } = message;
			if (details.kind !== "reminder") this.remember({ id: details.id, kind: details.kind, from: ownerOf(details), text: "text" in details ? details.text : "report", at: this.now() });
			this.post(message, wakes, owed === true);
		}
	}

	/** Hands Pi what waits, oldest first, for as long as main can take it. */
	retry(): void {
		const waited = this.outbox.length > 0;
		this.sendWaiting();
		// Mail that waited and has now gone can leave the mail idle with nothing else changed, as a reminder that went out does.
		if (waited && this.outbox.length === 0 && !this.closed) this.onChange();
	}

	private sendWaiting(): void {
		if (this.retryTimer) clearTimeout(this.retryTimer);
		this.retryTimer = null;
		while (this.outbox.length > 0 && !this.closed) {
			const route = this.where();
			if (route === "hold") break;
			// A run started: a quiet reminder still waiting has missed the turn after Esc that was to read it. On
			// this route it goes the same way as waking mail, owed; if it can't go now, it wakes main later.
			if (route === "queue") this.outbox = this.outbox.map((held) => (held.owed ? { message: held.message, wakes: true } : held));
			const item = this.outbox.shift()!;
			if (!this.dispatch(item, route)) {
				// A failed send loses nothing: the mail keeps its place for the retry timer.
				this.outbox.unshift(item);
				break;
			}
		}
		if (this.outbox.length > 0 && !this.closed) this.retryTimer = setTimeout(() => this.retry(), this.retryMs);
	}

	/**
	 * Whether main still owes a reply to mail that landed while it worked:
	 * some is still waiting to land, or landed after main's last reply. Main
	 * reads everything before its next reply, so one settles it; mail that is
	 * gone from the context (compacted away) is settled too, so it can't loop.
	 */
	owed(context: MainContext): boolean {
		if (this.owing.size === 0) return false;
		const waiting = new Set(context.pendingMessages.map(mailId));
		const lastReply = context.contextMessages.findLastIndex((message) => (message as { role?: string }).role === "assistant");
		const unread = new Set(context.contextMessages.slice(lastReply + 1).map(mailId));
		this.settle(() => { for (const id of [...this.owing.keys()]) if (!waiting.has(id) && !unread.has(id)) this.owing.delete(id); });
		return this.owing.size > 0;
	}

	/**
	 * Drops owed mail main has replied after, read from the branch as a turn
	 * ends, so a reminder never names mail main already handled. A reply that
	 * was stopped or failed is no reply.
	 */
	answered(entries: readonly unknown[]): void {
		if (this.owing.size === 0) return;
		const recent = entries.slice(-RECONCILE_WINDOW);
		const lastReply = recent.findLastIndex(isReply);
		this.settle(() => {
			for (const entry of recent.slice(0, Math.max(0, lastReply))) {
				const e = entry as { type?: string; customType?: string; details?: unknown };
				if (e.type === "custom_message") {
					const id = mailId({ role: "custom", customType: e.customType, details: e.details });
					if (id) this.owing.delete(id);
				}
			}
		});
	}

	/**
	 * Wakes main for mail it still owes a reply after a /compact stopped the
	 * turn the mail landed in; Pi doesn't continue a turn it stopped. Hidden,
	 * since the user already sees the mail it points at, so it is not kept as
	 * pending for the widget either, and sent once. With `startTurn: false` it
	 * starts no turn and is owed all the same: Pi appends it at once when idle,
	 * so it stays in the session file, and main's next turn reads it; in a run
	 * that already started, it lands at the next turn boundary.
	 */
	remind(options: { startTurn?: boolean } = {}): void {
		if (this.owing.size === 0 || this.closed) return;
		const startTurn = options.startTurn !== false;
		if (!startTurn && this.owing.size === 1 && this.quietReminder !== undefined && this.owing.has(this.quietReminder)) return;
		const from = [...new Set(this.owing.values())].join(", ");
		this.settle(() => this.owing.clear());
		const id = this.nextId();
		this.quietReminder = startTurn ? undefined : id;
		this.post({ customType: MESSAGE_TYPE, content: reminderText(from), display: false, details: { id, kind: "reminder", from } }, startTurn, !startTurn);
	}

	/**
	 * Acknowledges every pending id found among recent transcript entries. Pi
	 * appends a message that doesn't wake it without telling extensions, so the
	 * transcript is the only witness.
	 */
	reconcile(entries: readonly unknown[]): void {
		if (this.pendingItems.size === 0) return;
		for (const entry of entries.slice(-RECONCILE_WINDOW)) {
			const e = entry as { type?: string; customType?: string; details?: { id?: unknown } };
			if (e.type === "custom_message" && (e.customType === MESSAGE_TYPE || e.customType === REPORT_TYPE) && typeof e.details?.id === "string") {
				this.landed(e.details.id);
			}
		}
	}

	/**
	 * Pi appended the message with this id as it went into main's context
	 * (message_end). Mail that started the turn is now owed a reply, so a
	 * /compact that stops this turn reminds main of it.
	 */
	acknowledge(id: string): void {
		const from = this.starting.get(id);
		if (from !== undefined) {
			this.starting.delete(id);
			this.owing.set(id, from);
		}
		this.landed(id);
	}

	/** The transcript holds the message with this id. */
	private landed(id: string): void {
		if (this.pendingItems.delete(id)) this.onChange();
	}

	pending(): PendingItem[] {
		return [...this.pendingItems.values()];
	}

	dispose(): void {
		this.closed = true;
		if (this.retryTimer) clearTimeout(this.retryTimer);
		this.retryTimer = null;
		this.outbox = [];
		this.owing.clear();
		this.starting.clear();
		for (const held of this.held.values()) clearTimeout(held.timer);
		this.held.clear();
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		this.batch = [];
		this.pendingItems.clear();
	}

	/**
	 * Runs `change` to what main owes, and reports it when main owes less: a
	 * host waiting for quiet (serve.ts) has no other event for main's reply.
	 */
	private settle(change: () => void): void {
		const before = this.owing.size;
		change();
		if (this.owing.size < before) this.onChange();
	}

	private remember(item: PendingItem): void {
		this.pendingItems.set(item.id, item);
		this.onChange();
	}

	/** Queues mail behind anything already waiting, so Pi is handed it in the order it came. */
	private post(message: OutgoingMessage, wakes: boolean, owed = false): void {
		this.outbox.push(owed ? { message, wakes, owed } : { message, wakes });
		this.sendWaiting();
	}

	private where(): Route {
		try {
			return this.route();
		} catch {
			// A stale context after session replacement, the one way asking fails; sending then fails the same way and leaves it pending.
			return "wake";
		}
	}

	/** Hands one item to Pi; false when the send failed, so nothing landed. */
	private dispatch({ message, wakes, owed }: HeldMail, route: "wake" | "queue"): boolean {
		// Steered mail would sit in the queue Esc clears; mail sent without a turn lands at Pi's next turn boundary.
		const options = route === "wake" && wakes ? { triggerTurn: true, deliverAs: "steer" as const } : { triggerTurn: false };
		// An owed item that starts no turn is owed on either route: Pi appends it at once when idle, and the
		// settle check then keeps the next run until main replies after it; in a run it lands at the next boundary.
		if (owed) this.owing.set(message.details.id, ownerOf(message.details));
		else if (wakes) (route === "queue" ? this.owing : this.starting).set(message.details.id, ownerOf(message.details));
		try {
			this.port.send(this.withStatus(message), options);
		} catch {
			// A stale context after session replacement; main saw nothing, so it owes nothing either.
			this.owing.delete(message.details.id);
			this.starting.delete(message.details.id);
			return false;
		}
		return true;
	}

	/**
	 * The message as it goes to Pi: a delivery ends with who else still works,
	 * read now rather than when it was queued. A hidden reminder gets none.
	 */
	private withStatus(message: OutgoingMessage): OutgoingMessage {
		const { details } = message;
		if (details.kind === "reminder") return message;
		const about = details.kind === "report" ? details.reports.map((report) => report.name) : details.kind === "relay" ? [details.to] : [details.from];
		let line: string | undefined;
		const ended = details.kind === "report" ? details.reports.map((report): EndedRun => ({ name: report.name, endedAt: report.endedAt })) : [];
		try { line = this.status(about, ended); }
		catch {
			// A team that is going away has nothing to add; the mail goes without the line.
			line = undefined;
		}
		return line ? { ...message, content: `${message.content}\n\n${line}` } : message;
	}

	private nextId(): string {
		return `sa-${this.now().toString(36)}-${(++this.seq).toString(36)}`;
	}
}
