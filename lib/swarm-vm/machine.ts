/**
 * One small VM for a swarm: its workers' shell and file tools run in it, and
 * Pi, the model calls and the logins stay on the host. It sees a snapshot of
 * the repository, read-only, and no other file of the host.
 *
 * Gondolin gives the VM (libkrun or QEMU). It is passed in rather than
 * imported, so that it loads only when a swarm asks for a VM.
 */

import type { Stats } from "node:fs";
import { posix } from "node:path";
import { type Readable, Writable } from "node:stream";
import type { Engine } from "./engine.ts";

export interface ExecResult { readonly exitCode: number; readonly stdout: string; readonly stderr: string }
export interface RunOptions {
	readonly cwd?: string;
	readonly signal?: AbortSignal;
	readonly stdin?: Readable;
	/** Gets the output as it comes, in place of the result's `stdout` and `stderr`. */
	readonly onData?: (data: Buffer) => void;
	/** Gets the errors apart from the output. */
	readonly onError?: (data: Buffer) => void;
	/** Gets the output in place of `onData`, no faster than it takes it. */
	readonly to?: Writable;
}
interface Vm {
	start(): Promise<void>;
	exec(argv: string[], options?: { cwd?: string; env?: Record<string, string>; signal?: AbortSignal; stdin?: Readable; stdout?: Writable; stderr?: Writable }): Promise<ExecResult>;
	close(): Promise<void>;
}
/** The parts of @earendil-works/gondolin that this file uses. */
export interface Gondolin {
	VM: { create(options: Record<string, unknown>): Promise<Vm> };
	RealFSProvider: new (path: string) => object;
	ReadonlyProvider: new (provider: object) => object;
	createHttpHooks(options: { allowedHosts: string[] }): { httpHooks: object };
	/** The command that starts its daemon on this machine; unset, it finds that itself. */
	daemon?: readonly string[];
	/** The program that runs the VM (engine.ts). */
	engine: Engine;
}

export interface MachineInput {
	readonly imagePath: string;
	/** Clones made for this run (snapshot.ts), never the user's own checkouts; each is shown at its repository's own path, so paths in a task stay valid. */
	readonly snapshots: readonly { readonly from: string; readonly at: string }[];
	/** Folders of the host that are shown as they are, read-only: what the web tools save. */
	readonly live?: readonly string[];
	/** Where a worker's commands start. */
	readonly cwd: string;
	/** The user's home folder: a snapshot in it is at the same place under each worker's `~`. */
	readonly home?: string;
	/** Where the VM keeps its disk while it runs. The system's own temporary folder can be memory. */
	readonly tmp?: string;
	readonly memoryMb?: number;
	readonly cpus?: number;
	readonly diskGb?: number;
}

const PATH = "/usr/local/bin:/usr/bin:/bin";
const WORKER = /^[a-z][a-z0-9-]{0,30}$/;
const FIRST_UID = 2000;

/**
 * The VM's options. The network must stay on, with an empty list of hosts.
 * With `netEnabled: false` a krun VM of Gondolin 0.15.0 has the host's whole
 * network, its loopback too: libkrun then passes each socket to the host
 * (earendil-works/gondolin#225). With no list the VM reaches public sites.
 */
export function machineOptions(gondolin: Gondolin, input: MachineInput): Record<string, unknown> {
	const readOnly = (path: string): object => new gondolin.ReadonlyProvider(new gondolin.RealFSProvider(path));
	return {
		memory: `${input.memoryMb ?? 4096}M`,
		cpus: input.cpus ?? 4,
		rootfs: { size: `${input.diskGb ?? 8}G` },
		env: { PATH, LANG: "C.UTF-8" },
		httpHooks: gondolin.createHttpHooks({ allowedHosts: [] }).httpHooks,
		...(input.tmp && gondolin.daemon ? { native: { command: ["/usr/bin/env", `TMPDIR=${input.tmp}`, ...gondolin.daemon] } } : {}),
		sandbox: { imagePath: input.imagePath, netEnabled: true, console: "none", ...gondolin.engine },
		vfs: {
			mounts: Object.fromEntries([
				...input.snapshots.map(({ from, at }) => [at, readOnly(from)]),
				...(input.live ?? []).map((path) => [path, openToAll(readOnly(path))]),
			]),
		},
	};
}

/** The snapshots in the user's home folder, each as its path there and its whole path. */
const homeLinks = ({ home, snapshots }: MachineInput): [string, string][] => (home === undefined ? [] : snapshots.filter(({ at }) => at.startsWith(`${home}/`)).map(({ at }) => [posix.relative(home, at), at]));

const STATS: ReadonlySet<string | symbol> = new Set(["stat", "lstat", "statSync", "lstatSync"]);

/**
 * The files as every worker may read them, though on the host only the user
 * may: a worker is another user. Gondolin's marks for its faster way are left
 * out, since that way reads the rights from the disk.
 */
function openToAll(files: object): object {
	const opened = (stat: Stats): Stats => Object.assign(Object.create(Object.getPrototypeOf(stat) as object) as Stats, stat, { mode: stat.mode | (stat.isDirectory() ? 0o555 : 0o444) });
	return new Proxy(files, {
		get(target, name) {
			const value: unknown = typeof name === "symbol" ? undefined : Reflect.get(target, name, target);
			if (typeof value !== "function") return value;
			if (!STATS.has(name)) return value.bind(target) as unknown;
			return (...args: unknown[]) => {
				const stat = value.apply(target, args) as Stats | Promise<Stats>;
				return stat instanceof Promise ? stat.then(opened) : opened(stat);
			};
		},
	});
}

/** `work`, or the abort of `signal` when that comes first. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return work;
	const ended = new AbortController();
	const aborted = new Promise<never>((_, reject) => {
		const stop = (): void => reject(signal.reason);
		if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true, signal: ended.signal });
	});
	try { return await Promise.race([work, aborted]); } finally { ended.abort(); }
}

const sink = (take: (data: Buffer) => void): Writable => new Writable({
	write(chunk: Buffer, _encoding, done) { take(chunk); done(); },
});

export interface MachineWorker {
	readonly home: string;
	/** Runs a program as this worker's own user, which can gain no other rights. An abort ends it and what it started. */
	run(argv: readonly string[], options?: RunOptions): Promise<ExecResult>;
	bash(command: string, options?: RunOptions): Promise<ExecResult>;
}

export interface Machine {
	/** Adds a worker: its own user and a private folder that lasts as long as the VM. */
	worker(name: string): Promise<MachineWorker>;
	close(): Promise<void>;
}

/** Starts the VM; an abort of `signal` before it is ready closes it. */
export async function openMachine(gondolin: Gondolin, input: MachineInput, signal?: AbortSignal): Promise<Machine> {
	signal?.throwIfAborted();
	const vm = await gondolin.VM.create(machineOptions(gondolin, input));
	const names = new Set<string>();
	const root = async (...argv: string[]): Promise<void> => {
		const done = await vm.exec(argv);
		if (done.exitCode !== 0) throw new Error(`The swarm's VM could not run ${argv[0]}: ${done.stderr.trim().slice(0, 300)}`);
	};
	try {
		await untilAborted(vm.start(), signal);
		// Workers must not see each other's commands, whose arguments can hold a voter's answer.
		await root("mount", "-o", "remount,hidepid=2", "/proc");
		await root("install", "-d", "-m", "711", "/w");
		await root("mkdir", "-p", input.cwd);
	} catch (error) {
		await vm.close();
		throw error;
	}
	return {
		async worker(name) {
			if (!WORKER.test(name)) throw new Error(`${JSON.stringify(name)} is not a worker name.`);
			if (names.has(name)) throw new Error(`The swarm's VM already has a worker ${name}.`);
			names.add(name);
			const uid = String(FIRST_UID + names.size);
			const home = `/w/${name}`;
			await root("install", "-d", "-m", "700", "-o", uid, "-g", uid, home, `${home}/tmp`);
			const run: MachineWorker["run"] = (argv, { cwd = input.cwd, signal, stdin, to, onData, onError = onData } = {}) => vm.exec(
				["setpriv", "--reuid", uid, "--regid", uid, "--clear-groups", "--no-new-privs", "--bounding-set=-all", ...argv],
				{
					cwd, env: { HOME: home, TMPDIR: `${home}/tmp`, USER: name }, ...(signal ? { signal } : {}), ...(stdin ? { stdin } : {}),
					...(to ? { stdout: to } : onData ? { stdout: sink(onData) } : {}), ...(onError ? { stderr: sink(onError) } : {}),
				});
			const links = homeLinks(input);
			if (links.length > 0) await run(["bash", "-c", 'while [ $# -gt 0 ]; do mkdir -p "$(dirname "$HOME/$1")" && ln -s "$2" "$HOME/$1"; shift 2; done', "bash", ...links.flat()], { cwd: "/" });
			return { home, run, bash: (command, options) => run(["bash", "-c", command], options) };
		},
		close: () => vm.close(),
	};
}
