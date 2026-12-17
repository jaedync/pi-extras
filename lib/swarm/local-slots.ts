/**
 * A local model's limit across the machine (M2): at most `slots` of its
 * agents live at once, whatever run or Pi session starts them. Each local
 * model has its own folder (swarm.localModels). Every claim is a file in it:
 *
 *   choosing-<id>        while the claim picks its ticket
 *   ticket-<n>-<id>      its place in line, n one more than the highest seen
 *
 * A claim holds a slot when fewer than `slots` live tickets are ahead of it,
 * as in Lamport's bakery: a claim that is still choosing may get a smaller
 * ticket, so nobody decides while one is choosing. A folder listing is not
 * atomic (a name added or removed during it may be missed), so each check
 * lists twice and uses both: a claim that went from choosing to a ticket
 * during the first listing shows its ticket in the second.
 *
 * Each claim's id also holds the limit its run declared, and each check uses
 * the lowest limit of the live claims it sees, so a lowered limit applies at
 * once, also to runs that started before the change (review local, 4).
 *
 * The id holds the owner's pid and process start time, and a nonce, so each
 * claim has a name of its own: removing the files of a dead owner can never
 * remove a live claim, and a pid that the system reused is a different owner.
 * The protocol is written as generators of folder operations, so a test can
 * interleave many claims one operation at a time.
 */
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type SlotOp = { kind: "create"; name: string } | { kind: "remove"; name: string } | { kind: "list" };
type Steps<T> = Generator<SlotOp, T, unknown>;

/** A failed system call's code, such as ENOENT; undefined for anything else thrown. */
const codeOf = (error: unknown): unknown => (typeof error === "object" && error !== null && "code" in error ? error.code : undefined);

export interface ClaimId { readonly pid: number; readonly start: string; readonly nonce: string; readonly text: string; readonly limit?: number }

const CHOOSING = "choosing-";
const TICKET = /^ticket-(\d+)-(.+)$/;
const ID = /^(\d+)\.([^.]+)\.([^.]+)(?:\.(\d+))?$/;

export const claimId = (pid: number, start: string, nonce: string, limit?: number): ClaimId =>
	({ pid, start, nonce, text: `${pid}.${start}.${nonce}${limit === undefined ? "" : `.${limit}`}`, ...(limit === undefined ? {} : { limit }) });

function parseId(text: string): ClaimId | undefined {
	const match = ID.exec(text);
	if (!match) return undefined;
	const limit = match[4] === undefined ? undefined : Number(match[4]);
	if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) return undefined;
	return claimId(Number(match[1]), match[2] ?? "", match[3] ?? "", limit);
}

/** The claim a file belongs to, and its ticket number if it is a ticket. */
function fileOf(name: string): { id: string; ticket?: number } | undefined {
	if (name.startsWith(CHOOSING)) return { id: name.slice(CHOOSING.length) };
	const match = TICKET.exec(name);
	return match ? { id: match[2] ?? "", ticket: Number(match[1]) } : undefined;
}

const ticketName = (n: number, id: string): string => `ticket-${n}-${id}`;
/** Whether ticket (a, idA) is ahead of ticket (b, idB) in line. */
const ahead = (a: number, idA: string, b: number, idB: string): boolean => a < b || (a === b && idA < idB);

/** The claim's steps, for the drivers below and for tests. */
export const protocol = {
	/** Says it is choosing, takes a ticket one higher than any it sees, and stops choosing; returns the ticket. */
	*begin(id: string): Steps<number> {
		yield { kind: "create", name: `${CHOOSING}${id}` };
		const names = (yield { kind: "list" }) as string[];
		const top = Math.max(0, ...names.map((name) => fileOf(name)?.ticket ?? 0));
		yield { kind: "create", name: ticketName(top + 1, id) };
		yield { kind: "remove", name: `${CHOOSING}${id}` };
		return top + 1;
	},
	/** True when the claim holds a slot now: within `slots` and the lowest limit a live claim declared. Removes the files of dead owners it sees. */
	*check(id: string, ticket: number, slots: number, alive: (owner: ClaimId) => boolean): Steps<boolean> {
		const first = (yield { kind: "list" }) as string[];
		const second = (yield { kind: "list" }) as string[];
		let before = 0;
		let choosing = false;
		let limit = slots;
		for (const name of new Set([...first, ...second])) {
			const file = fileOf(name);
			if (!file || file.id === id) continue;
			const owner = parseId(file.id);
			if (!owner || !alive(owner)) { yield { kind: "remove", name }; continue; }
			if (owner.limit !== undefined) limit = Math.min(limit, owner.limit);
			if (file.ticket === undefined) choosing = true;
			else if (ahead(file.ticket, file.id, ticket, id)) before++;
		}
		return !choosing && before < limit;
	},
	release(id: string, ticket: number | undefined): SlotOp[] {
		return [{ kind: "remove", name: `${CHOOSING}${id}` }, ...(ticket === undefined ? [] : [{ kind: "remove" as const, name: ticketName(ticket, id) }])];
	},
};

/** This process's start time on Linux (clock ticks since boot), so a reused pid reads as another process; undefined elsewhere. */
export function processStart(pid: number): string | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
	} catch (error) {
		// No /proc (the Mac), or no such process: no start time to compare. Anything else is a real fault.
		if (codeOf(error) !== "ENOENT" && codeOf(error) !== "ESRCH") throw error;
	}
	return undefined;
}

/** Whether the claim's owner still runs: its pid answers, and where start times can be read, with the same one. */
export function ownerAlive(owner: ClaimId, startOf: (pid: number) => string | undefined = processStart): boolean {
	try {
		process.kill(owner.pid, 0);
	} catch (error) {
		if (codeOf(error) !== "EPERM") return false;
	}
	const start = startOf(owner.pid);
	return start === undefined || owner.start === "0" || start === owner.start;
}

/** The folder every Pi on this machine shares for local slots. */
export function localSlotsDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
	return join(env.XDG_STATE_HOME || join(home, ".local", "state"), "pi-extras", "swarm", "local-slots");
}

function runSteps<T>(dir: string, steps: Steps<T>, run: ApplyOp = apply): T {
	let input: unknown;
	for (;;) {
		const next = steps.next(input);
		if (next.done) return next.value;
		input = run(dir, next.value);
	}
}

function apply(dir: string, op: SlotOp): unknown {
	if (op.kind === "list") return readdirSync(dir);
	if (op.kind === "remove") {
		try { unlinkSync(join(dir, op.name)); } catch (error) { if (codeOf(error) !== "ENOENT") throw error; }
		return undefined;
	}
	try {
		closeSync(openSync(join(dir, op.name), "wx"));
		return true;
	} catch (error) {
		if (codeOf(error) === "EEXIST") return false;
		throw error;
	}
}

interface Claim { readonly id: string; readonly ticket: number; held: boolean }

export type ApplyOp = (dir: string, op: SlotOp) => unknown;

export interface SlotOwner {
	readonly pid?: number;
	readonly start?: string;
	readonly alive?: (owner: ClaimId) => boolean;
	/** Does one folder operation; tests put faults in front of the real one. */
	readonly apply?: (dir: string, op: SlotOp, real: ApplyOp) => unknown;
}

/** The machine's slots of one local model, with that model's limit (swarm.localModels): one folder for each model. */
export type SlotsFor = (model: string, slots: number) => LocalSlots;

/** A run's view of the machine's slots, by job and model (caps.ts `MachineSlots`): a folder that can't be used refuses the agent, with why. */
export function machineSlots(slotsFor: SlotsFor, run: string, warn: (message: string) => void = () => undefined): { ask(job: number, model?: string, max?: number): boolean | string; release(job: number): void; end(): void } {
	const held = new Map<number, LocalSlots>();
	const used = new Set<LocalSlots>();
	return {
		ask: (job, model = "", max = 1) => {
			let slots: LocalSlots | undefined;
			try {
				slots = slotsFor(model, max);
				used.add(slots);
				held.set(job, slots);
				return slots.ask(`${run}:${job}`);
			} catch (error) { return `the machine's local slot folder ${slots?.dir ?? `for ${model}`} can't be used: ${error instanceof Error ? error.message : String(error)}`; }
		},
		end: () => { for (const slots of used) slots.releaseWhere(`${run}:`); },
		release: (job) => {
			const slots = held.get(job);
			if (!slots) return;
			held.delete(job);
			try { slots.release(`${run}:${job}`); } catch (error) {
				// The claim stays until this Pi ends; then the next check finds its owner gone and frees it.
				warn(`swarm ${run}: could not free a local slot in ${slots.dir} (${error instanceof Error ? error.message : String(error)}); it frees when this Pi ends.`);
			}
		},
	};
}

/** This process's claims on the machine's local slots, each by a key of the caller's (a run and its job). */
export class LocalSlots {
	readonly dir: string;
	readonly slots: number;
	private readonly claims = new Map<string, Claim>();
	private readonly pid: number;
	private readonly start: string;
	private readonly alive: (owner: ClaimId) => boolean;
	private readonly apply: ApplyOp;
	private exitHook = false;

	constructor(dir: string, slots: number, owner: SlotOwner = {}) {
		this.dir = dir;
		this.slots = slots;
		this.pid = owner.pid ?? process.pid;
		this.start = owner.start ?? processStart(this.pid) ?? "0";
		this.alive = owner.alive ?? ((id) => ownerAlive(id));
		const hook = owner.apply;
		this.apply = hook ? (dir, op) => hook(dir, op, apply) : apply;
	}

	/** True once `key` holds a slot. The first ask takes a ticket; later asks check it, so ask again until it holds. */
	ask(key: string): boolean {
		let claim = this.claims.get(key);
		if (claim?.held) return true;
		if (!claim) {
			mkdirSync(this.dir, { recursive: true });
			const id = claimId(this.pid, this.start, randomBytes(4).toString("hex"), this.slots).text;
			claim = { id, ticket: this.begin(id), held: false };
			this.claims.set(key, claim);
			this.hookExit();
		}
		claim.held = runSteps(this.dir, protocol.check(claim.id, claim.ticket, this.slots, this.alive), this.apply);
		return claim.held;
	}

	/**
	 * Takes a ticket for `id`. A failure part way (a full disk) removes what it
	 * made: a choosing file of a live owner makes every claim on the machine
	 * wait while this Pi lives (review M2 round 1, L1).
	 */
	private begin(id: string): number {
		try {
			return runSteps(this.dir, protocol.begin(id), this.apply);
		} catch (error) {
			try {
				for (const name of readdirSync(this.dir)) if (fileOf(name)?.id === id) this.apply(this.dir, { kind: "remove", name });
			} catch (cleanup) {
				throw new Error(`${error instanceof Error ? error.message : String(error)}; its files in ${this.dir} could not be removed either: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`, { cause: error });
			}
			throw error;
		}
	}

	/** Gives up `key`'s claim, held or waiting. */
	release(key: string): void {
		const claim = this.claims.get(key);
		if (!claim) return;
		this.claims.delete(key);
		for (const op of protocol.release(claim.id, claim.ticket)) this.apply(this.dir, op);
	}

	releaseAll(): void {
		this.releaseWhere("");
	}

	/** Gives up every claim whose key starts with `prefix`: a run's, at its end. */
	releaseWhere(prefix: string): void {
		for (const key of [...this.claims.keys()]) if (key.startsWith(prefix)) this.release(key);
	}

	/** Claims go with the process: on a normal exit at once, after a crash when the next check finds the owner gone. */
	private hookExit(): void {
		if (this.exitHook) return;
		this.exitHook = true;
		process.once("exit", () => {
			try {
				this.releaseAll();
			} catch (error) {
				// The next check on the machine frees them, because their owner is gone; say so once.
				process.stderr.write(`swarm: could not free local slots in ${this.dir} at exit (${error instanceof Error ? error.message : String(error)}); the next claim frees them.\n`);
			}
		});
	}
}
