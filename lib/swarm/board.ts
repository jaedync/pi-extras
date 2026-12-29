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
 * A worker posts until its first final reply. A later post still lets it
 * reply again, so could it answer with a post, two workers would keep each
 * other at work with no end.
 *
 * A post gives its reader nothing but text: the tools, the folders and the
 * model of a worker come from its call.
 */
import { randomUUID } from "node:crypto";
import type { HostTeam } from "../subagents/contract.ts";
import { cleanPost, dataEnd, MAX_POST_CHARS, type Post, postText, type Seat, type SentPost } from "./posts.ts";
import type { Replay } from "./replay.ts";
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
	/** The number of each post that its worker got, by the line that ends it there: no other text has that line. */
	readonly handed: Map<string, number>;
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
	/** What the journal of the run that this one resumes says of its boards. */
	readonly replay?: Pick<Replay, "lastPost" | "nameOf" | "hadName"> | undefined;
	/** Whether a person stopped agent `seq`: its entry says so only once its worker ended. */
	readonly stopped: (seq: number) => boolean;
	/** A post joined the list of a board, at place `at`. */
	readonly posted: (board: string, post: SentPost, at: number) => void;
	readonly log: (text: string) => void;
}

/** An agent's place on its board, as the run of its worker needs it (worker.ts). */
export interface BoardSeat {
	/** The board's id. */
	readonly id: string;
	/** Hands its worker the posts that it did not get; a `fresh` one gets them all. */
	hand(fresh: boolean): void;
	/** Its reply counts: notes the posts that its worker had no turn left to read. */
	noteUnread(): void;
}

const isOpen = ({ state }: AgentEntry): boolean => state === "live" || state === "queued";
const quoted = (names: readonly string[]): string => `${names.slice(0, MAX_NAMED).map((name) => JSON.stringify(name)).join(", ")}${names.length > MAX_NAMED ? ` and ${names.length - MAX_NAMED} more` : ""}`;

export class Board {
	readonly id = randomUUID();
	readonly name: string;
	private readonly members: Member[] = [];
	private readonly names = new Set<string>();
	/** The number that the next agent with a label tries first. */
	private readonly tries = new Map<string, number>();
	private readonly log: SentPost[] = [];
	private readonly deps: BoardDeps & { readonly next: () => number };

	constructor(name: string, deps: Board["deps"]) {
		this.name = name;
		this.deps = deps;
	}

	/** One post of the team's worker `worker`; returns who gets it, or throws why it was refused and what to do. */
	post(worker: string, { text, to }: { readonly text: string; readonly to?: string | undefined }): string {
		const member = this.members.find(({ entry }) => entry.name === worker);
		const record = this.deps.team()?.get(worker);
		if (!member || !this.reads(member) || record?.state !== "running" || !OPEN.has(this.id)) throw new Error("Your swarm run has ended your task, so this board takes no more posts from you. Put it in your reply.");
		if (record.replied) throw new Error("You gave your final reply, and after it a worker posts no more. If this changes your result, reply again with the whole result.");
		const body = cleanPost(text), name = to?.trim();
		if (!body) throw new Error("A post needs text: what you found, and where to look.");
		if (body.length > MAX_POST_CHARS) throw new Error(`This post has ${body.length} characters, and the most is ${MAX_POST_CHARS}. Post the finding and where to look, such as file:line; the rest goes in your reply.`);
		if (name !== undefined) this.checkReader(member, name);
		const post: Post = { n: this.deps.next(), at: this.deps.now(), ...(name === undefined ? {} : { to: name }), text: body };
		member.seat.posts.push(post);
		this.add(member.seat, post);
		if (name !== undefined) return `Posted to ${JSON.stringify(name)}.`;
		const readers = this.members.filter((mate) => mate !== member && this.reads(mate)).length;
		return readers === 0 ? "Posted to the whole board. No teammate is at work now; those that join later read it." : `Posted to the whole board, for ${readers} ${readers === 1 ? "teammate" : "teammates"} at work.`;
	}

	/** Whether an agent is at work, or will be. */
	private reads({ entry }: Member): boolean {
		return isOpen(entry) && !this.deps.stopped(entry.seq);
	}

	/** Refuses a post to one teammate that no one would read. */
	private checkReader(member: Member, to: string): void {
		const mates = this.members.filter((mate) => mate !== member);
		if (to === member.seat.name) throw new Error("That is your own name. Leave out to, and the post goes to the whole board.");
		const reader = mates.find(({ seat }) => seat.name === to);
		if (reader && this.reads(reader)) return;
		const open = mates.filter((mate) => this.reads(mate)).map(({ seat }) => seat.name);
		const others = open.length > 0 ? `Teammates who read posts now: ${quoted(open)}.` : "No teammate reads posts now.";
		throw new Error(`${reader ? `${JSON.stringify(to)} has ended and reads no more posts` : to ? `This board has no teammate ${JSON.stringify(to)}` : "to is blank"}. ${others} Leave out to, and the post goes to the whole board, also to those that join later.`);
	}

	/** An agent's place; `saved` is the one that the journal of an earlier run has of it, when its result is reused. */
	join(entry: AgentEntry, task: string, saved?: Seat): Member {
		const own = this.deps.replay?.nameOf(entry.key, this.name, entry.label);
		const name = own !== undefined && !this.names.has(own) ? own : this.freeName(entry.label);
		this.names.add(name);
		const member: Member = { entry, seat: { ...saved, board: this.name, name, posts: [...(saved?.posts ?? [])] }, task, read: 0, handed: new Map() };
		entry.board = member.seat;
		this.members.push(member);
		for (const post of member.seat.posts) this.add(member.seat, post);
		return member;
	}

	/** The label, or the label with the first number that no agent has, here or in the run that this one resumes: a saved post may name that one. */
	private freeName(label: string): string {
		for (let at = this.tries.get(label) ?? 1; ; at++) {
			const name = at === 1 ? label : `${label}-${at}`;
			if (this.names.has(name) || this.deps.replay?.hadName(this.name, name)) continue;
			this.tries.set(label, at + 1);
			return name;
		}
	}

	private add(seat: Seat, post: Post): void {
		const sent = { from: seat.name, ...post };
		// A resumed run can bring an older post after a newer one: it goes before that one, but never before a post that someone read.
		const read = Math.max(0, ...this.members.map((member) => member.read));
		let at = this.log.length;
		while (at > read && (this.log[at - 1]?.n ?? 0) > post.n) at--;
		this.log.splice(at, 0, sent);
		this.deps.posted(this.name, sent, at);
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
		void team.send(SENDER, entry.name, posts.map((post) => this.textFor(member, post)).join("\n\n"), { swarmRuntime: true })
			.then((sent) => { if (!sent.ok) this.deps.log(`posts did not reach ${seat.name}: ${sent.error}`); });
	}

	private textFor({ handed }: Member, post: SentPost): string {
		const end = dataEnd();
		handed.set(end, post.n);
		return postText(post, end);
	}

	/** Notes the posts that a member's worker did not read: when it ended, the team kept them as its mail. */
	noteUnread({ entry, seat, handed }: Member): void {
		const mail = this.deps.team()?.get(entry.name ?? "")?.inbox?.join("\n") ?? "";
		const unread = [...handed].filter(([end]) => mail.includes(end)).map(([, n]) => n);
		if (unread.length > 0) seat.unread = unread;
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
	private readonly seats = new Map<AgentEntry, BoardSeat>();
	private readonly deps: BoardDeps;
	private last: number;

	constructor(deps: BoardDeps) {
		this.deps = deps;
		this.last = deps.replay?.lastPost() ?? 0;
	}

	/** Gives an agent its place on the board `name`, as `saved` has it when a resumed run reuses its result. */
	join(entry: AgentEntry, name: string, prompt: string, saved?: Seat): void {
		const board = this.boards.get(name) ?? this.open(name);
		const member = board.join(entry, oneLine(prompt.slice(0, 4 * TASK_CHARS)).slice(0, TASK_CHARS), saved);
		this.seats.set(entry, {
			id: board.id, noteUnread: () => board.noteUnread(member),
			hand: (fresh) => {
				if (fresh) { member.read = 0; member.handed.clear(); }
				board.hand(member);
			},
		});
	}

	private open(name: string): Board {
		const board = new Board(name, { ...this.deps, next: () => ++this.last });
		this.boards.set(name, board);
		OPEN.set(board.id, board);
		return board;
	}

	of(entry: AgentEntry): BoardSeat | undefined {
		return this.seats.get(entry);
	}

	/** The run ended: its boards take no more posts. */
	close(): void {
		for (const { id } of this.boards.values()) OPEN.delete(id);
	}
}
