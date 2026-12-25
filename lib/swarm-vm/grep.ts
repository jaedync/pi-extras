/**
 * Pi's grep for a worker in the swarm's VM. Pi's own always runs ripgrep on
 * the host, so this one takes its name, its parameters and its row, runs
 * ripgrep in the VM, and writes the result in the same form.
 */
import { posix } from "node:path";
import { DEFAULT_MAX_BYTES, formatSize, type ToolDefinition, truncateLine } from "@earendil-works/pi-coding-agent";
import type { MachineWorker } from "./machine.ts";
import { lsOperations } from "./tools.ts";

const DEFAULT_LIMIT = 100;
/** What ripgrep may say of one line, which the worker can make as long as it likes and Pi has to hold. */
const MAX_EVENT = 64 * 1024 * 1024;
interface Params { pattern: string; path?: string; glob?: string; ignoreCase?: boolean; literal?: boolean; context?: number; limit?: number }
interface Text { text?: string; bytes?: string }
interface Event { type: string; data?: { path?: Text; line_number?: number; lines?: Text } }

const decode = (value: Text | undefined): string => value?.text ?? (value?.bytes === undefined ? "" : Buffer.from(value.bytes, "base64").toString());

function rgArgs(params: Params, target: string): string[] {
	return [
		"--no-config", "--json", "--line-number", "--color=never", "--hidden", ...(params.ignoreCase ? ["--ignore-case"] : []), ...(params.literal ? ["--fixed-strings"] : []),
		...(params.glob ? ["--glob", params.glob.replace(/^(!?)(?:\.\/)+/, "$1")] : []), ...(params.context && params.context > 0 ? ["--context", String(Math.floor(params.context))] : []),
		"--", params.pattern, target,
	];
}

/** Takes ripgrep's events and keeps the lines to show; `full` once no later event can add one. */
class Lines {
	readonly out: string[] = [];
	matches = 0;
	/** Whether another match proved that the limit left some out. */
	more = false;
	cutLines = false;
	private bytes = 0;
	private done = false;
	private last: { path: string; until: number } | undefined;
	private readonly limit: number;
	private readonly context: number;
	private readonly nameOf: (path: string) => string;
	constructor(limit: number, context: number, nameOf: (path: string) => string) { this.limit = limit; this.context = context; this.nameOf = nameOf; }
	get tooLong(): boolean { return this.bytes > DEFAULT_MAX_BYTES; }
	get full(): boolean { return this.done || this.tooLong; }
	take(event: Event): void {
		const match = event.type === "match", line = event.data?.line_number;
		if (this.full || line === undefined || (!match && event.type !== "context")) return;
		const path = decode(event.data?.path);
		if (!this.last) {
			this.add(event, match);
			if (match && ++this.matches === this.limit) this.last = { path, until: line + this.context };
			return;
		}
		// After the last match only the lines behind it are shown, a match among them as one of those.
		const behind = path === this.last.path && line <= this.last.until;
		if (behind) this.add(event, false);
		this.more ||= match;
		this.done = this.more && !(behind && line < this.last.until);
	}
	private add(event: Event, match: boolean): void {
		const { text, wasTruncated } = truncateLine(decode(event.data?.lines).replace(/\r?\n?$/, ""));
		this.cutLines ||= wasTruncated;
		const mark = match ? ":" : "-";
		const line = `${this.nameOf(decode(event.data?.path))}${mark}${event.data?.line_number}${mark} ${text}`;
		this.bytes += Buffer.byteLength(line) + 1;
		if (!this.tooLong) this.out.push(line);
	}
}

/** Runs ripgrep and gives each event to `lines`, until it ends or `lines` is full. */
async function search(worker: MachineWorker, argv: string[], cwd: string, lines: Lines, signal: AbortSignal | undefined): Promise<void> {
	const enough = new AbortController();
	const errors: Buffer[] = [];
	// A long line comes in many pieces: they are joined once, at its end.
	let rest: Buffer[] = [], restBytes = 0;
	let oversized = false;
	const onData = (data: Buffer): void => {
		if (lines.full || oversized) return;
		const end = data.lastIndexOf(0x0a) + 1;
		if (end === 0) {
			restBytes += data.length;
			if (restBytes > MAX_EVENT) {
				oversized = true;
				enough.abort();
			} else {
				rest.push(data);
			}
			return;
		}
		const trailing = data.length - end;
		const firstNl = data.indexOf(0x0a);
		if (restBytes + firstNl + 1 > MAX_EVENT || trailing > MAX_EVENT) {
			oversized = true;
			enough.abort();
			return;
		}
		// Check each intermediate line when data contains multiple newlines.
		for (let pos = firstNl + 1; pos < end; ) {
			const nextNl = data.indexOf(0x0a, pos);
			if (nextNl < 0 || nextNl >= end) break;
			if (nextNl - pos + 1 > MAX_EVENT) {
				oversized = true;
				enough.abort();
				return;
			}
			pos = nextNl + 1;
		}
		const whole = Buffer.concat([...rest, data.subarray(0, end)]);
		rest = trailing > 0 ? [data.subarray(end)] : [];
		restBytes = trailing;
		for (const line of whole.toString().split("\n")) if (line) lines.take(JSON.parse(line) as Event);
		if (lines.full) enough.abort();
	};
	let caught: unknown;
	try {
		const { exitCode } = await worker.run(["rg", ...argv], { cwd, onData, onError: (data) => errors.push(data), signal: signal ? AbortSignal.any([signal, enough.signal]) : enough.signal });
		// rg ends with 1 when nothing matches.
		if (exitCode > 1 && !lines.full && !oversized) throw new Error(Buffer.concat(errors).toString().trim() || `ripgrep exited with code ${exitCode}`);
	} catch (error) {
		if (signal?.aborted) throw new Error("Operation aborted", { cause: error });
		if (!enough.signal.aborted) throw error;
		caught = error;
	}
	if (oversized) throw new Error("A line that matches is too long for this tool. Use rg in bash, for example with -o.", caught ? { cause: caught } : undefined);
}

/** The path that a call names; as in Pi, an `@` before it counts only when a file has that name. */
async function placeOf(worker: MachineWorker, cwd: string, raw: string): Promise<{ path: string; folder: boolean }> {
	const ls = lsOperations(worker);
	for (const path of [raw, raw.replace(/^@/, "")].map((each) => posix.resolve(cwd, each))) {
		if (await ls.exists(path)) return { path, folder: (await ls.stat(path)).isDirectory() };
	}
	throw new Error(`Path not found: ${posix.resolve(cwd, raw)}`);
}

export function grepInVm(definition: ToolDefinition, worker: MachineWorker, cwd: string): ToolDefinition {
	return {
		...definition,
		async execute(_id, raw, signal) {
			const params = raw as Params;
			const { path, folder } = await placeOf(worker, cwd, params.path ?? ".");
			const limit = Math.max(1, Math.floor(params.limit ?? DEFAULT_LIMIT));
			const lines = new Lines(limit, Math.max(0, Math.floor(params.context ?? 0)), (name) => (folder ? posix.normalize(name) : posix.basename(name)));
			await search(worker, rgArgs(params, folder ? "." : path), folder ? path : cwd, lines, signal);
			const notes = [
				...(lines.more ? [`${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`] : []),
				...(lines.tooLong ? [`${formatSize(DEFAULT_MAX_BYTES)} limit reached`] : []),
				...(lines.cutLines ? ["Some lines truncated. Use read tool to see full lines"] : []),
			];
			const text = lines.out.length === 0 ? "No matches found" : lines.out.join("\n");
			return { content: [{ type: "text", text: notes.length > 0 ? `${text}\n\n[${notes.join(". ")}]` : text }], details: lines.more ? { matchLimitReached: limit } : undefined };
		},
	};
}
