/**
 * The message boards of a swarm run. Agents whose calls name the same board
 * read each other's posts while they work: a post is steered into each
 * teammate it is for, as any message to a running subagent
 * (subagents/routing.ts), and one that has not started reads it with its task.
 *
 * A board is one list of posts, and each member has read up to some place in
 * it. A post joins the list and goes to every member at work in the same step,
 * so all read one order. A member that waits, for its turn or for a provider,
 * keeps its place, and gets the rest once it works. A new worker for the same
 * agent has an empty chat, so it starts at the top. A member that ended reads
 * no more, and nothing wakes it.
 *
 * A post gives its reader nothing but text: the tools, the folders and the
 * model of a worker come from its call.
 */
import { randomUUID } from "node:crypto";
import type { HostTeam } from "../subagents/contract.ts";
import { MAX_POST_CHARS, type Post, postText, type Seat, type SentPost } from "./posts.ts";
import type { AgentEntry } from "./report.ts";
import { oneLine } from "./text.ts";

/** Whom the team names as the sender. No agent's name has a space, so it is never an agent (subagents/names.ts). */
const SENDER = "swarm board";
/** Teammates that a worker's instructions and a refusal name, and the length of each one's task there. */
const MAX_NAMED = 30, TASK_CHARS = 140;

interface Member {
	readonly entry: AgentEntry;
	readonly seat: Seat;
	readonly task: string;
	/** How many posts of the board went to its worker, or were not for it. */
	read: number;
	/** What the worker `worker` was told of its board: a relaunch says the same, so that its prompt cache holds. */
	told?: { readonly worker: string; readonly intro: BoardIntro };
}

export interface BoardIntro {
	readonly board: string;
	/** The worker's own name there. */
	readonly name: string;
	readonly mates: ReadonlyArray<{ readonly name: string; readonly task: string }>;
	/** Teammates past MAX_NAMED. */
	readonly more: number;
}

export interface BoardDeps {
	readonly team: () => HostTeam | null;
	readonly now: () => number;
	/** The largest `n` of the posts in the journal that a resume reads. */
	readonly after?: number;
	/** Whether an agent of that journal, which may still take its place again, has this name on this board. */
	readonly reserved?: (board: string, name: string) => boolean;
	/** A post joined a board. */
	readonly posted: (board: string, post: SentPost) => void;
	readonly log: (text: string) => void;
}

const isOpen = ({ state }: AgentEntry): boolean => state === "live" || state === "queued";
const quoted = (names: readonly string[]): string => `${names.slice(0, MAX_NAMED).map((name) => JSON.stringify(name)).join(", ")}${names.length > MAX_NAMED ? ` and ${names.length - MAX_NAMED} more` : ""}`;

export class Board {
	readonly id = randomUUID();
	readonly name: string;
	readonly members: Member[] = [];
	private readonly log: SentPost[] = [];
	private readonly deps: BoardDeps & { readonly next: () => number };

	constructor(name: string, deps: Board["deps"]) {
		this.name = name;
		this.deps = deps;
	}

	/** One post of the team's worker `worker`; returns who gets it, or throws why it was refused and what to do. */
	post(worker: string, { text, to }: { readonly text: string; readonly to?: string | undefined }): string {
		const member = this.members.find(({ entry }) => entry.name === worker && isOpen(entry));
		if (!member || !OPEN.has(this.id)) throw new Error("Your swarm run has ended your task, so this board takes no more posts from you. Put it in your reply.");
		const body = text.trim(), name = to?.trim() || undefined;
		if (!body) throw new Error("A post needs text: what you found, and where to look.");
		if (body.length > MAX_POST_CHARS) throw new Error(`This post has ${body.length} characters, and the most is ${MAX_POST_CHARS}. Post the finding and where to look, such as file:line; the rest goes in your reply.`);
		if (name !== undefined) this.checkReader(member, name);
		const post: Post = { n: this.deps.next(), at: this.deps.now(), ...(name === undefined ? {} : { to: name }), text: body };
		member.seat.posts.push(post);
		this.add(member.seat, post);
		if (name !== undefined) return `Posted to ${JSON.stringify(name)}.`;
		const readers = this.members.filter((mate) => mate !== member && isOpen(mate.entry)).length;
		return readers === 0 ? "Posted to the whole board. No teammate is at work now; those that join later read it." : `Posted to the whole board: ${readers} ${readers === 1 ? "teammate reads" : "teammates read"} it.`;
	}

	/** Refuses a post to one teammate that no one would read. */
	private checkReader(member: Member, to: string): void {
		const mates = this.members.filter((mate) => mate !== member);
		if (to === member.seat.name) throw new Error("That is your own name. Leave out to, and the post goes to the whole board.");
		const reader = mates.find(({ seat }) => seat.name === to);
		if (reader && isOpen(reader.entry)) return;
		const open = mates.filter(({ entry }) => isOpen(entry)).map(({ seat }) => seat.name);
		const others = open.length > 0 ? `Teammates who read posts now: ${quoted(open)}.` : "No teammate reads posts now.";
		throw new Error(`${reader ? `${JSON.stringify(to)} has ended and reads no more posts` : `This board has no teammate ${JSON.stringify(to)}`}. ${others} Leave out to, and the post goes to the whole board, also to those that join later.`);
	}

	join(member: Member): void {
		this.members.push(member);
		for (const post of member.seat.posts) this.add(member.seat, post);
	}

	private add(seat: Seat, post: Post): void {
		const sent = { from: seat.name, ...post };
		// A resumed run can bring an older post after a newer one: it goes before that one, but never before a post that someone read.
		const read = Math.max(0, ...this.members.map((member) => member.read));
		let at = this.log.length;
		while (at > read && (this.log[at - 1]?.n ?? 0) > post.n) at--;
		this.log.splice(at, 0, sent);
		this.deps.posted(this.name, sent);
		for (const member of this.members) this.hand(member);
	}

	/** Hands a member at work the posts that it did not get yet, as one message. */
	hand(member: Member): void {
		const { entry, seat } = member;
		const team = this.deps.team();
		const state = isOpen(entry) && entry.name !== undefined ? team?.get(entry.name)?.state : undefined;
		// One that has no worker yet, or whose worker broke and may go on in its chat (worker.ts), gets them then.
		if (!team || entry.name === undefined || state === undefined || state === "failed" || state === "stopped") return;
		const posts = this.log.slice(member.read).filter(({ from, to }) => from !== seat.name && (to === undefined || to === seat.name));
		member.read = this.log.length;
		if (posts.length === 0) return;
		// The team steers or stores it before its first await, so what this step sends stays in order.
		void team.send(SENDER, entry.name, posts.map(postText).join("\n\n"), { swarmRuntime: true })
			.then((sent) => { if (!sent.ok) this.deps.log(`posts did not reach ${seat.name}: ${sent.error}`); });
	}

	/** What the team's worker `worker` is told of its board as it starts. */
	intro(worker: string): BoardIntro | undefined {
		const member = this.members.find(({ entry }) => entry.name === worker);
		if (!member) return undefined;
		if (member.told?.worker === worker) return member.told.intro;
		const mates = this.members.filter((mate) => mate !== member);
		const intro = { board: this.name, name: member.seat.name, mates: mates.slice(0, MAX_NAMED).map(({ seat, task }) => ({ name: seat.name, task })), more: Math.max(0, mates.length - MAX_NAMED) };
		member.told = { worker, intro };
		return intro;
	}
}

/** The boards of the runs that go on, by an id that only the board's own workers carry: no other run or session finds one. */
const OPEN = new Map<string, Board>();

/** The board with this id (subagents/types.ts `swarmBoard`), while its run goes on. */
export const boardOf = (id: string | undefined): Board | undefined => (id === undefined ? undefined : OPEN.get(id));

/** One run's boards. */
export class Boards {
	private readonly boards = new Map<string, Board>();
	private readonly deps: BoardDeps;
	private last: number;

	constructor(deps: BoardDeps) {
		this.deps = deps;
		this.last = deps.after ?? 0;
	}

	/** Gives an agent its place on the board `name`; `saved` is the one it had in the run that this one resumes, with the posts to bring back. */
	join(entry: AgentEntry, name: string, prompt: string, saved?: Seat): void {
		const board = this.boards.get(name) ?? this.open(name);
		const seat = { board: name, name: saved?.name ?? this.freeName(board, entry.label), posts: [...(saved?.posts ?? [])] };
		entry.board = seat;
		board.join({ entry, seat, task: oneLine(prompt.slice(0, 4 * TASK_CHARS)).slice(0, TASK_CHARS), read: 0 });
	}

	private open(name: string): Board {
		const board = new Board(name, { ...this.deps, next: () => ++this.last });
		this.boards.set(name, board);
		OPEN.set(board.id, board);
		return board;
	}

	/** The label, or the label with the first number that no teammate has. */
	private freeName(board: Board, label: string): string {
		const taken = (name: string): boolean => board.members.some(({ seat }) => seat.name === name) || this.deps.reserved?.(board.name, name) === true;
		if (!taken(label)) return label;
		for (let at = 2; ; at++) if (!taken(`${label}-${at}`)) return `${label}-${at}`;
	}

	/** The agent's board, as its worker needs it (worker.ts). */
	of(entry: AgentEntry): { readonly id: string; hand(fresh: boolean): void } | undefined {
		const board = entry.board && this.boards.get(entry.board.board);
		const member = board?.members.find((each) => each.entry === entry);
		if (!board || !member) return undefined;
		return { id: board.id, hand: (fresh) => { if (fresh) member.read = 0; board.hand(member); } };
	}

	/** The run ended: its boards take no more posts. */
	close(): void {
		for (const { id } of this.boards.values()) OPEN.delete(id);
	}
}
