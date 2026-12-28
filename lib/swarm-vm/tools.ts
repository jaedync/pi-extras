/**
 * Pi's bash, read, ls and find tools for a worker in the swarm's VM. Each
 * works as the worker's own user, so the VM's file rights decide what it may
 * do. grep has no such seam in Pi, so it has a file of its own (grep.ts).
 */
import type { BashOperations, FindOperations, LsOperations, ReadOperations } from "@earendil-works/pi-coding-agent";
import { errorCode } from "../subagents/worktree.ts";
import { PassThrough } from "node:stream";
import type { MachineWorker, RunOptions } from "./machine.ts";

/** No page or picture that a model can read is larger; a file that never ends would fill Pi's memory. */
const MAX_WHOLE_FILE = 64 * 1024 * 1024;
const IMAGE = /^image\/(?:jpeg|png|gif|webp)$/;

export function bashOperations(worker: MachineWorker): BashOperations {
	return {
		// The host's environment stays on the host: `env` is left out on purpose.
		async exec(command, cwd, { onData, signal, timeout }) {
			if (signal?.aborted) throw new Error("aborted");
			// The limit is kept here: in the VM, a background process that holds the output open would outlive it.
			const limit = timeout ? AbortSignal.timeout(timeout * 1000) : undefined;
			const stops = [signal, limit].filter((each) => each !== undefined);
			try {
				const { exitCode } = await worker.bash(command, { cwd, onData, ...(stops.length > 0 ? { signal: AbortSignal.any(stops) } : {}) });
				return { exitCode };
			} catch (error) {
				if (signal?.aborted) throw new Error("aborted", { cause: error });
				if (limit?.aborted) throw new Error(`timeout:${timeout}`, { cause: error });
				throw error;
			}
		},
	};
}

/** The output of a program in the VM, as bytes; its failure as an error with a code like the host's. */
async function output(worker: MachineWorker, path: string, argv: readonly string[], options: RunOptions = {}): Promise<Buffer> {
	const parts: Buffer[] = [], errors: Buffer[] = [];
	const full = new AbortController();
	let size = 0;
	const onData = (data: Buffer): void => {
		size += data.length;
		if (size <= MAX_WHOLE_FILE) parts.push(data); else full.abort();
	};
	const { exitCode } = await worker.run(argv, { ...options, signal: full.signal, onData, onError: (data) => errors.push(data) }).catch((error: unknown) => {
		throw full.signal.aborted ? new Error(`${path} is larger than ${MAX_WHOLE_FILE / 1024 / 1024} MB. Read a part of it with bash.`, { cause: error }) : error;
	});
	if (exitCode === 0) return Buffer.concat(parts);
	throw failure(path, Buffer.concat(errors).toString().trim(), exitCode);
}

/** What a program in the VM said of `path`, as an error with a code like the host's. */
function failure(path: string, said: string, exitCode: number): Error {
	const code = /No such file/.test(said) ? "ENOENT" : /Permission denied/.test(said) ? "EACCES" : "EIO";
	return Object.assign(new Error(`${code}: ${said.slice(0, 200) || `exit code ${exitCode}`}, '${path}'`), { code });
}

/** The file in chunks, as fast as they are taken; `cat` ends with the reader. */
async function* chunks(worker: MachineWorker, path: string, signal: AbortSignal | undefined): AsyncGenerator<Uint8Array> {
	const to = new PassThrough(), left = new AbortController(), errors: Buffer[] = [];
	const stops = signal ? AbortSignal.any([signal, left.signal]) : left.signal;
	const ended = worker.run(["cat", "--", path], { to, signal: stops, onError: (data) => errors.push(data) }).then(
		({ exitCode }) => { if (exitCode === 0) to.end(); else to.destroy(failure(path, Buffer.concat(errors).toString().trim(), exitCode)); },
		(error: unknown) => { to.destroy(error instanceof Error ? error : new Error(String(error))); });
	try { yield* to as AsyncIterable<Uint8Array>; } finally {
		left.abort();
		await ended;
	}
}

/** A missing file says so; one that is there but closed to the worker is EACCES. */
const mustRead = (worker: MachineWorker, path: string): Promise<Buffer> => output(worker, path, ["bash", "-c", 'stat -L -- "$1" >/dev/null && { [ -r "$1" ] || { echo "Permission denied" >&2; exit 1; }; }', "bash", path]);

async function exists(worker: MachineWorker, path: string): Promise<boolean> {
	try { await output(worker, path, ["stat", "-L", "--", path]); return true; } catch (error) {
		if (errorCode(error) === "ENOENT") return false;
		throw error;
	}
}

export function readOperations(worker: MachineWorker): ReadOperations {
	return {
		readFile: (path) => output(worker, path, ["cat", "--", path]),
		createReadStream: (path, { signal }) => chunks(worker, path, signal),
		access: async (path) => void await mustRead(worker, path),
		async detectImageMimeType(path) {
			const head = await output(worker, path, ["head", "-c", "12", "--", path]);
			const type = imageType(head);
			return type && IMAGE.test(type) ? type : null;
		},
	};
}

function imageType(head: Buffer): string | undefined {
	if (head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
	if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
	if (/^GIF8[79]a/.test(head.toString("latin1"))) return "image/gif";
	return head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP" ? "image/webp" : undefined;
}

/**
 * A path that GNU find can only take for a place to look in. It has no `--`
 * before one: there too it runs `-delete` or `-exec`, and reads `(` and `!`
 * as part of its expression. A path that begins with `/` or `./` is none of these.
 */
const findPlace = (path: string): string => (path.startsWith("/") ? path : `./${path}`);

export function lsOperations(worker: MachineWorker): LsOperations {
	return {
		exists: (path) => exists(worker, path),
		async stat(path) {
			const kind = (await output(worker, path, ["stat", "-L", "-c", "%F", "--", path])).toString().trim();
			return { isDirectory: () => kind === "directory" };
		},
		readdir: async (path) => (await output(worker, path, ["find", "-H", findPlace(path), "-mindepth", "1", "-maxdepth", "1", "-printf", "%f\\0"])).toString().split("\0").filter(Boolean),
	};
}

/**
 * fd, which ignores what git ignores, also in a folder outside a repository.
 * The pattern and the folder come after `--`: before it, a pattern `-x` runs
 * the folder's path as a program.
 */
const FIND = 'git -C "$2" rev-parse --git-dir >/dev/null 2>&1 || set -- "$@" --no-require-git; exec fd "${@:3}" -- "$1" "$2"';

/** The pattern, the folder and the options, with which fd finds what Pi's own find does. */
function fdArgs(raw: string, folder: string, limit: number): string[] {
	const pattern = raw.replace(/^(?:\.\/)+/, "");
	const options = ["--color=never", "--hidden", "--print0", "--glob", "--max-results", String(limit)];
	if (!pattern.includes("/")) return [pattern, folder, ...options];
	if (pattern.startsWith("/")) return [pattern, folder, ...options, "--full-path"];
	// fd compares the whole path, so the pattern begins with the folder's; the case counts when the pattern itself has capitals.
	const root = folder.replace(/\/+$/, "").replace(/[\\*?[\]{}]/g, "\\$&");
	return [`${root}/${pattern}`, folder, ...options, "--full-path", pattern === pattern.toLowerCase() ? "--ignore-case" : "--case-sensitive"];
}

export function findOperations(worker: MachineWorker): FindOperations {
	return {
		exists: (path) => exists(worker, path),
		async glob(pattern, cwd, { ignore, limit }) {
			const found = await output(worker, cwd, ["bash", "-c", FIND, "bash", ...fdArgs(pattern, cwd, limit), ...ignore.map((glob) => `--exclude=${glob}`)]);
			return found.toString().split("\0").filter(Boolean);
		},
	};
}
