/**
 * The new, complete lines of a session file, and what of each goes into the
 * index. A session file can be over 100 MB, most of it tool output, so lines
 * are told apart by their first bytes, and only those that matter are parsed.
 */
import { createHash } from "node:crypto";
import { readSync } from "node:fs";

/** The bytes before the place where the reading stopped, which tell a file that grew from one that was written again. */
const TAIL_BYTES = 4_096;
const CHUNK_BYTES = 4 * 1024 * 1024;
const NEWLINE = 10;

export const NO_BYTES = Buffer.alloc(0);

const lastBytes = (...parts: readonly Buffer[]): Buffer => Buffer.from(Buffer.concat(parts).subarray(-TAIL_BYTES));

/** The tail before `end` in the open file. */
export function readTail(fd: number, end: number): Buffer {
	const tail = Buffer.alloc(Math.min(TAIL_BYTES, end));
	const read = tail.length > 0 ? readSync(fd, tail, 0, tail.length, end - tail.length) : 0;
	return tail.subarray(0, read);
}

export const hashTail = (tail: Buffer): string => createHash("sha256").update(tail).digest("hex").slice(0, 32);

export interface Reading {
	/** After the last complete line: where the next reading starts. */
	readonly end: number;
	readonly tail: Buffer;
}

/** Gives `each` the complete lines from `from` (whose tail is `before`) up to `to`, until it returns false. */
export function readLines(fd: number, from: number, to: number, before: Buffer, each: (line: Buffer) => boolean): Reading {
	const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(1, to - from)));
	let held: Buffer[] = [];
	let recent = before;
	let done: Reading = { end: from, tail: before };
	for (let at = from; at < to;) {
		const size = readSync(fd, buffer, 0, Math.min(buffer.length, to - at), at);
		// The file got shorter meanwhile; the next refresh sees that.
		if (size === 0) break;
		const chunk = buffer.subarray(0, size);
		let begin = 0;
		for (let newline = chunk.indexOf(NEWLINE); newline >= 0; newline = chunk.indexOf(NEWLINE, begin)) {
			const part = chunk.subarray(begin, newline);
			const line = held.length > 0 ? Buffer.concat([...held, part]) : part;
			held = [];
			begin = newline + 1;
			if (!each(line)) return { end: at + begin, tail: lastBytes(recent, chunk.subarray(0, begin)) };
		}
		if (begin > 0) done = { end: at + begin, tail: lastBytes(recent, chunk.subarray(0, begin)) };
		// The buffer is used again, so what is left of it is copied.
		if (begin < size) held.push(Buffer.from(chunk.subarray(begin)));
		recent = lastBytes(recent, chunk);
		at += size;
	}
	return done;
}

/** More than any header that Pi writes. */
const HEADER_BYTES = 64 * 1024;

/** The first complete line of the file, or undefined when it has none yet. */
export function firstLine(fd: number, size: number): Buffer | undefined {
	for (let to = Math.min(HEADER_BYTES, size); ; to = size) {
		let first: Buffer | undefined;
		readLines(fd, 0, to, NO_BYTES, (line) => { first = Buffer.from(line); return false; });
		if (first || to === size) return first;
	}
}

export type Entry =
	| { readonly type: "header"; readonly session: string; readonly started: string; readonly cwd: string; readonly parentSession?: string }
	| { readonly type: "name"; readonly name: string }
	/** Too long to be read, so it is counted. */
	| { readonly type: "skipped" }
	| { readonly type: "message"; readonly id: string; readonly time: string; readonly role: string; readonly text: string };

/** Enough bytes for the type and the role as Pi writes them. */
const HEAD_BYTES = 320;
const HEAD = /^\{"type":"([a-z_]+)"(?:,"id":"[^"\\]*","parentId":(?:null|"[^"\\]*"),"timestamp":"[^"\\]*","message":\{"role":"([A-Za-z]+)"(,"content":\[)?)?/;
/** Parsing a longer line could take more memory than the helper may have. */
export const MAX_LINE_MB = 32;
const TYPES = new Set(["session", "message", "custom_message", "session_info"]);
const ROLES = new Set(["user", "assistant"]);
/** Messages of this package that hold tool output: a job's last lines and a page that Pull Link read. */
const OUTPUT_TYPES = new Set(["shell-job-complete", "pull-link-auto"]);

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);
const stringOf = (value: unknown): string => (typeof value === "string" ? value : "");

/** The parsed line, or undefined when it is not a JSON object. The error is not passed on: its message quotes the line. */
function parsed(line: Buffer): Json | undefined {
	try {
		const value: unknown = JSON.parse(line.toString("utf8"));
		return isObject(value) ? value : undefined;
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
}

/** The text blocks; thinking, tool calls and images stay out. */
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.flatMap((block: unknown) => (isObject(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [])).join("\n");
}

function messageOf(entry: Json, role: string, content: unknown): Entry | undefined {
	const text = textOf(content);
	return text.trim() ? { type: "message", id: stringOf(entry.id), time: stringOf(entry.timestamp), role, text } : undefined;
}

/** What `line` adds to the index, or undefined for nothing. */
export function entryOf(line: Buffer): Entry | undefined {
	const [, headType, headRole, headBlocks] = HEAD.exec(line.toString("latin1", 0, HEAD_BYTES)) ?? [];
	if (headType !== undefined && !TYPES.has(headType)) return undefined;
	if (headRole !== undefined && !ROLES.has(headRole)) return undefined;
	// Most replies are only thinking and tool calls, which can be long.
	if (headBlocks !== undefined && !line.includes('"type":"text"')) return undefined;
	if (line.length > MAX_LINE_MB * 1024 * 1024) return { type: "skipped" };
	const entry = parsed(line);
	switch (entry?.type) {
		case "session": {
			const parentSession = stringOf(entry.parentSession);
			return { type: "header", session: stringOf(entry.id), started: stringOf(entry.timestamp), cwd: stringOf(entry.cwd), ...(parentSession ? { parentSession } : {}) };
		}
		case "session_info": return { type: "name", name: stringOf(entry.name) };
		case "message": {
			const message = isObject(entry.message) ? entry.message : {};
			const role = stringOf(message.role);
			return ROLES.has(role) ? messageOf(entry, role, message.content) : undefined;
		}
		case "custom_message": {
			const type = stringOf(entry.customType);
			return type && entry.display !== false && !OUTPUT_TYPES.has(type) ? messageOf(entry, type, entry.content) : undefined;
		}
		default: return undefined;
	}
}
