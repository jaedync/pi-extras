/**
 * The VMs of this session's swarm runs. A run gets one when its first worker
 * with a shell starts, and keeps it until the run has ended. When no VM can
 * run, the worker's shell is the host's read-only sandbox, as without this
 * setting, and the user hears why once.
 */
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { homedir, hostname, uptime } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { errorCode, within } from "../subagents/worktree.ts";
import { engineFor } from "./engine.ts";
import { type Gondolin, type Machine, type MachineWorker, openMachine } from "./machine.ts";
import { takeSnapshot } from "./snapshot.ts";

/** The `swarm.vm` setting. */
export interface SwarmVmConfig {
	/** The folder of the @earendil-works/gondolin package. */
	readonly gondolin: string;
	/** The folder of the VM's image. */
	readonly image: string;
	readonly memoryMb?: number;
}

/** What a worker needs to find in the VM. */
export interface Needs {
	/** The user's folders that it reads. */
	readonly work: readonly string[];
	readonly cwd: string;
	/** Host folders that are shown as they are. */
	readonly live: readonly string[];
	/** Whether the real path is hidden from the worker. */
	hides(path: string): boolean;
}

interface Run {
	readonly config: SwarmVmConfig;
	readonly warn: (message: string) => void;
	/** Aborted when the run ends, so that a VM that still starts does not hold up the end. */
	readonly ended: AbortController;
	machine?: { readonly work: string; readonly opened: Promise<Machine | undefined> };
	readonly workers: Map<string, Promise<MachineWorker | undefined>>;
}

export type Open = (config: SwarmVmConfig, needs: Needs, signal: AbortSignal) => Promise<Machine>;

const textOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class SwarmMachines {
	private readonly runs = new Map<string, Run>();
	private readonly closing = new Set<Promise<void>>();
	private readonly open: Open;
	constructor(open: Open = openFor) { this.open = open; }

	begin(id: string, config: SwarmVmConfig, warn: (message: string) => void): void {
		this.runs.set(id, { config, warn, ended: new AbortController(), workers: new Map() });
	}

	/** The worker `name` of run `id` in the run's VM, the same one when it starts again; undefined when the run has none. */
	worker(id: string, name: string, needs: Needs): Promise<MachineWorker | undefined> {
		const run = this.runs.get(id);
		if (!run) return Promise.resolve(undefined);
		const found = run.workers.get(name) ?? this.add(run, `w${run.workers.size + 1}`, needs);
		run.workers.set(name, found);
		return found;
	}

	private async add(run: Run, name: string, needs: Needs): Promise<MachineWorker | undefined> {
		const work = JSON.stringify(needs.work);
		run.machine ??= {
			work,
			opened: this.open(run.config, needs, run.ended.signal).catch((error: unknown) => {
				if (!run.ended.signal.aborted) run.warn(`swarm: this run has no VM, so its workers use the read-only sandbox on this machine. ${textOf(error)}`);
				return undefined;
			}),
		};
		if (run.machine.work !== work) return undefined;
		try {
			return await (await run.machine.opened)?.worker(name);
		} catch (error) {
			run.warn(`swarm: a worker could not start in the VM, so it uses the read-only sandbox on this machine. ${textOf(error)}`);
			return undefined;
		}
	}

	/** Closes the VM of a run that has ended. */
	end(id: string): Promise<void> {
		const run = this.runs.get(id);
		this.runs.delete(id);
		const closed = this.close(run).finally(() => this.closing.delete(closed));
		this.closing.add(closed);
		return closed;
	}

	private async close(run: Run | undefined): Promise<void> {
		run?.ended.abort();
		try {
			await (await run?.machine?.opened)?.close();
		} catch (error) {
			run?.warn(`swarm: the VM did not close cleanly. ${textOf(error)}`);
		}
	}

	/** Closes every VM, and waits for those that close already. */
	async endAll(): Promise<void> {
		for (const id of [...this.runs.keys()]) void this.end(id);
		await Promise.all(this.closing);
	}
}

/** The session's VMs: the swarm extension begins and ends them, a worker's launch asks for its place. */
export const swarmMachines = new SwarmMachines();

export async function loadGondolin(folder: string, image: string): Promise<Gondolin> {
	const load = (file: string): Promise<unknown> => import(pathToFileURL(join(folder, "dist/src", file)).href);
	const [gondolin, binary] = await Promise.all([load("index.js"), load("native/binary.js")]) as [Gondolin, { nativeDaemonCommand(path: string): string[]; resolveNativeBinary(): string }];
	return { engine: await engineFor(folder, image), VM: gondolin.VM, RealFSProvider: gondolin.RealFSProvider, ReadonlyProvider: gondolin.ReadonlyProvider, createHttpHooks: gondolin.createHttpHooks, daemon: binary.nativeDaemonCommand(binary.resolveNativeBinary()) };
}

/** Why these folders can't be shown in a VM, or undefined when they can: a snapshot is of a whole repository. */
export function unfit(work: readonly string[]): string | undefined {
	const loose = work.find((path) => !existsSync(join(path, ".git")));
	if (loose !== undefined) return `${loose} is not the top of a git repository, and the VM shows only whole repositories.`;
	const inner = work.find((path) => work.some((other) => path.startsWith(`${other}/`)));
	return inner === undefined ? undefined : `${inner} lies in another folder of this run.`;
}

/** A short path: Gondolin puts its sockets here, and their paths have a limit. */
export const vmHome = (env: NodeJS.ProcessEnv = process.env): string => join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "pi-extras", "vm");

/** Tells this machine's folders from those of another one, or of a container, that has the same home folder. */
export const machineTag = (): string => createHash("sha256").update(hostname()).digest("hex").slice(0, 4);

let opened = 0;

/** Waits for all of them, also when one fails: none may still write into the folder when it is removed. */
async function allDone(works: readonly Promise<unknown>[]): Promise<void> {
	const failed = (await Promise.allSettled(works)).find((each) => each.status === "rejected");
	if (failed) throw failed.reason;
}

/** A new folder for one VM, with the place where the VM keeps its disk. */
async function ownFolder(): Promise<{ folder: string; tmp: string }> {
	const home = vmHome();
	await removeLeft(home);
	const folder = join(home, `${process.pid}-${++opened}-${machineTag()}`);
	const tmp = join(folder, "t");
	await mkdir(tmp, { recursive: true, mode: 0o700 });
	return { folder, tmp };
}

async function openFor(config: SwarmVmConfig, needs: Needs, signal: AbortSignal): Promise<Machine> {
	const problem = unfit(needs.work);
	if (problem) throw new Error(problem);
	const { folder, tmp } = await ownFolder();
	const remove = (): Promise<void> => rm(folder, { recursive: true, force: true });
	try {
		const snapshots = needs.work.map((at, index) => ({ from: join(folder, String(index)), at }));
		const gondolin = loadGondolin(config.gondolin, config.image);
		await allDone([gondolin, ...snapshots.map(({ from, at }) => takeSnapshot(at, from, needs.hides, signal)), ...needs.live.map((path) => mkdir(path, { recursive: true, mode: 0o700 }))]);
		// Git may ignore the folder where the session works; it is there all the same, empty.
		const around = snapshots.find(({ at }) => within(at, needs.cwd));
		if (around) await mkdir(join(around.from, relative(around.at, needs.cwd)), { recursive: true });
		const machine = await openMachine(await gondolin, { imagePath: config.image, snapshots, live: needs.live, cwd: needs.cwd, home: homedir(), tmp, ...(config.memoryMb ? { memoryMb: config.memoryMb } : {}) }, signal);
		return {
			worker: (name) => machine.worker(name),
			async close() { try { await machine.close(); } finally { await remove(); } },
		};
	} catch (error) {
		await remove();
		throw error;
	}
}

const TRIAL = "git --version && rg --version && fd --version && node --version && python3 --version && cc --version";

/** Starts a VM that has nothing of the user in it, runs its programs once, and closes it. */
export async function tryVm(config: Pick<SwarmVmConfig, "gondolin" | "image">, signal: AbortSignal): Promise<void> {
	const { folder, tmp } = await ownFolder();
	try {
		const machine = await openMachine(await loadGondolin(config.gondolin, config.image), { imagePath: config.image, snapshots: [], cwd: "/w", tmp }, signal);
		try {
			const { exitCode, stderr } = await (await machine.worker("trial")).bash(TRIAL, { signal });
			if (exitCode !== 0) throw new Error(`a program in the VM failed: ${stderr.trim().slice(0, 300)}`);
		} finally { await machine.close(); }
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
}

const isAlive = (pid: number): boolean => {
	try { process.kill(pid, 0); return true; } catch (error) { return errorCode(error) === "EPERM"; }
};

/** Another program can have the number of a Pi that ran before this machine started. */
const startedSince = async (path: string): Promise<boolean> => {
	const seen = await stat(path).catch(() => undefined);
	return seen !== undefined && seen.mtimeMs > Date.now() - uptime() * 1000 - 60_000;
};

/** The folders of this machine's VMs, and whether the Pi of each still works. */
async function ownFolders(all: string): Promise<{ name: string; live: boolean }[]> {
	const own = (await readdir(all).catch(() => [])).flatMap((name) => {
		const [, pid, tag] = /^(\d+)-\d+-([0-9a-f]{4})$/.exec(name) ?? [];
		return tag === machineTag() ? [{ name, pid: Number(pid) }] : [];
	});
	return Promise.all(own.map(async ({ name, pid }) => ({ name, live: isAlive(pid) && await startedSince(join(all, name)) })));
}

/** Removes what a Pi that did not end cleanly left, when it ran on this machine. */
export async function removeLeft(all: string): Promise<void> {
	for (const { name, live } of await ownFolders(all)) if (!live) await rm(join(all, name), { recursive: true, force: true });
}

/** The folder of an open VM of any Pi session on this machine, or undefined. */
export async function openVm(all = vmHome()): Promise<string | undefined> {
	const found = (await ownFolders(all)).find(({ live }) => live);
	return found && join(all, found.name);
}
