/**
 * `/swarm vm setup`: gets the Gondolin package from npm and the VM's image
 * from the pi-extras releases, and starts a VM once to see that it works.
 * Versions and checksums are fixed in this package (release.ts,
 * gondolin-lock.json), so what runs is what was tested. Both land in a folder
 * under a name of their own and are then renamed, so half an install never
 * counts as one.
 */
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createZstdDecompress } from "node:zlib";
import { firstLine, runCommand, type Runner } from "../auto-update/run.ts";
import { type FileLock, tryLock } from "../file-lock.ts";
import { errorCode } from "../subagents/worktree.ts";
import { download } from "./download.ts";
import { engineHint } from "./engine.ts";
import { tryVm } from "./machines.ts";
import { folderNames, GONDOLIN_VERSION, gondolinIn, type ImageFile, IMAGES, imageUrl, installedVm, isMade, isOld, type VmFolders, vmStore } from "./release.ts";

export interface SetupInput {
	readonly signal: AbortSignal;
	/** What happens now, in a few words. */
	readonly say: (step: string) => void;
	/** Tests replace the rest. */
	readonly store?: string;
	readonly cpu?: string;
	readonly platform?: NodeJS.Platform;
	readonly images?: Readonly<Record<string, ImageFile>>;
	readonly url?: string;
	readonly runner?: Runner;
	readonly tryOut?: (vm: VmFolders, signal: AbortSignal) => Promise<void>;
	readonly free?: (folder: string) => Promise<number>;
	readonly pauseMs?: number;
}

const LOCK_STALE_MS = 10 * 60_000;
const LOCK_TOUCH_MS = 60_000;
const TAKEN = "Another Pi session took over the setup of the swarm VM, because this one stood still.";
const NPM_MS = 5 * 60_000;
const TRY_MS = 3 * 60_000;
/** What the package and the VM's own files need beside the image. */
const SPARE = 300_000_000;
const DOWNLOADS = "downloads";
const LOCK = "setup.lock";

export const megabytes = (bytes: number): string => `${Math.round(bytes / 1e6)} MB`;
const freeIn = async (folder: string): Promise<number> => { const { bavail, bsize } = await statfs(folder); return bavail * bsize; };

/** Why this machine can't have the VM, or undefined. */
export function unsupported(cpu: string, platform: NodeJS.Platform, images: SetupInput["images"] = IMAGES): string | undefined {
	return (platform === "linux" || platform === "darwin") && images[cpu] ? undefined : `There is no swarm VM for ${platform} on ${cpu}: it needs Linux or macOS on x64 or arm64.`;
}

/** Installs what is missing, starts a VM once, and gives the folders. */
export async function setupVm({ signal: asked, say, store = vmStore(), cpu = process.arch, platform = process.platform, images = IMAGES, url = imageUrl(cpu), runner = runCommand, tryOut = tryVm, free = freeIn, pauseMs }: SetupInput): Promise<VmFolders> {
	const image = images[cpu];
	const problem = unsupported(cpu, platform, images);
	if (problem || !image) throw new Error(problem);
	if (!/^https?:\/\/[^/]/.test(url) || !URL.canParse(url)) throw new Error(`PI_EXTRAS_SWARM_VM_URL must be the http or https address of a copy of the release's files, and gives ${url}.`);
	await mkdir(join(store, DOWNLOADS), { recursive: true, mode: 0o700 });
	const lock = tryLock(join(store, LOCK), { staleMs: LOCK_STALE_MS });
	if (!lock) throw new Error("Another Pi session sets up the swarm VM now. Wait for it, then run /swarm vm setup here.");
	const lost = new AbortController();
	const touching = setInterval(() => { keep(lock, lost); }, LOCK_TOUCH_MS).unref();
	const signal = AbortSignal.any([asked, lost.signal]);
	try {
		const names = folderNames(cpu, platform);
		await clean(store, isOld);
		await into(store, names.gondolin, lock, async (folder) => { say(`installs Gondolin ${GONDOLIN_VERSION}`); await installGondolin(folder, runner, signal); });
		await into(store, names.image, lock, (folder) => getImage({ folder, file: join(store, DOWNLOADS, `${names.image}.tar.zst`), image, url, store, signal, say, free, ...(pauseMs === undefined ? {} : { pauseMs }) }));
		const vm = installedVm(store, cpu, platform);
		if (!vm) throw new Error(`The swarm VM's files are missing in ${store} after the setup.`);
		say("starts a VM to test it");
		await trial(vm, tryOut, signal);
		return vm;
	} finally {
		clearInterval(touching);
		lock.release();
	}
}

/** Keeps the lock through a long setup, and stops the setup when another session has it. */
function keep(lock: FileLock, lost: AbortController): void {
	try { if (!lock.touch()) lost.abort(new Error(TAKEN)); } catch (error) { lost.abort(error); }
}

/** Turns "it did not start" into what the user can do. */
async function trial(vm: VmFolders, tryOut: NonNullable<SetupInput["tryOut"]>, signal: AbortSignal): Promise<void> {
	const limit = AbortSignal.timeout(TRY_MS);
	try {
		await tryOut(vm, AbortSignal.any([signal, limit]));
	} catch (error) {
		signal.throwIfAborted();
		const why = limit.aborted ? `it was not ready after ${TRY_MS / 60_000} minutes` : error instanceof Error ? error.message : String(error);
		throw new Error(`The files are installed, but a VM does not start here: ${why}${await engineHint(vm.gondolin)}\nIf a file may be damaged, run /swarm vm remove and then /swarm vm setup.`, { cause: error });
	}
}

/** Fills `store/name` with `fill`, unless it is there: the folder gets its name when it is complete. */
async function into(store: string, name: string, lock: FileLock, fill: (folder: string) => Promise<void>): Promise<void> {
	if (await isThere(join(store, name))) return;
	const folder = await mkdtemp(join(store, `new-${name}-`));
	try {
		await fill(folder);
		// After a long sleep of this machine, another session may have taken the lock and cleaned here.
		if (!lock.touch()) throw new Error(TAKEN);
		await rename(folder, join(store, name));
	} catch (error) {
		await rm(folder, { recursive: true, force: true });
		throw error;
	}
}

async function isThere(path: string): Promise<boolean> {
	try { await stat(path); return true; } catch (error) {
		if (errorCode(error) === "ENOENT") return false;
		throw error;
	}
}

/** Removes what setup made and `gone` names. The folder can be a link to one that has files of the user's. */
async function clean(folder: string, gone: (name: string) => boolean): Promise<void> {
	for (const name of await readdir(folder)) if (gone(name)) await rm(join(folder, name), { recursive: true, force: true });
}

const here = (name: string): string => fileURLToPath(new URL(name, import.meta.url));

/** npm checks each package against the lock file's checksum; no package runs a script. */
async function installGondolin(folder: string, runner: Runner, signal: AbortSignal): Promise<void> {
	await copyFile(here("gondolin-package.json"), join(folder, "package.json"));
	await copyFile(here("gondolin-lock.json"), join(folder, "package-lock.json"));
	const done = await runner("npm", ["ci", "--ignore-scripts", "--omit=dev", "--include=optional"], { cwd: folder, timeoutMs: NPM_MS, signal });
	signal.throwIfAborted();
	if (done.code === 0 && await isThere(gondolinIn(folder))) return;
	if (done.error?.startsWith("ENOENT")) throw new Error("The setup needs npm, and there is none on the PATH. It comes with Node.js.");
	throw new Error(`npm could not install Gondolin: ${done.timedOut ? "it took too long" : done.error ?? (firstLine(done.stderr) || "it gave no reason")}`);
}

interface ImageJob extends Required<Pick<SetupInput, "store" | "url" | "signal" | "say" | "free">> {
	readonly folder: string;
	/** Where the archive lies until it is unpacked. */
	readonly file: string;
	readonly image: ImageFile;
	readonly pauseMs?: number;
}

async function getImage({ folder, file, image, url, store, signal, say, free, pauseMs }: ImageJob): Promise<void> {
	await clean(join(store, DOWNLOADS), isOld);
	const needed = image.bytes + image.disk + SPARE - (await isThere(file) ? (await stat(file)).size : 0);
	const room = await free(store);
	if (room < needed) throw new Error(`The swarm VM needs ${megabytes(needed)} of free space in ${store}, and there are ${megabytes(room)}.`);
	let shown = "";
	await download({
		url, to: file, sha256: image.sha256, bytes: image.bytes, signal, ...(pauseMs === undefined ? {} : { pauseMs }),
		onBytes: (have) => {
			const step = `downloads its image, ${Math.floor(have / 1e6)} of ${megabytes(image.bytes)}`;
			if (step === shown) return;
			shown = step;
			say(step);
		},
	});
	say("unpacks its image");
	await unpack(file, folder, signal);
	await rm(file);
}

/** tar may end at the archive's end mark, before it read the last bytes; the write of those then fails. Its exit code says whether it has the files. */
const CLOSED_EARLY = new Set(["ERR_STREAM_PREMATURE_CLOSE", "EPIPE"]);

async function unpack(file: string, folder: string, signal: AbortSignal): Promise<void> {
	const tar = spawn("tar", ["-xf", "-", "-C", folder], { stdio: ["pipe", "ignore", "pipe"], signal });
	const ended = new Promise<number | null>((resolve, reject) => { tar.once("error", reject); tar.once("close", resolve); });
	const [wrote, code, said] = await Promise.allSettled([pipeline(createReadStream(file), createZstdDecompress(), tar.stdin, { signal }), ended, text(tar.stderr)]);
	signal.throwIfAborted();
	if (code.status === "rejected") throw errorCode(code.reason) === "ENOENT" ? new Error("The setup needs the program tar, and there is none on the PATH.") : code.reason;
	if (code.value !== 0) throw new Error(`tar could not unpack the VM's image: ${said.status === "fulfilled" ? firstLine(said.value) : ""}`);
	if (wrote.status === "rejected" && !CLOSED_EARLY.has(errorCode(wrote.reason) ?? "")) throw wrote.reason;
}

/** Deletes all that setup installed; gives false when another session sets it up now. */
export async function removeVm(store = vmStore()): Promise<boolean> {
	if (!(await isThere(store))) return true;
	const lock = tryLock(join(store, LOCK), { staleMs: LOCK_STALE_MS });
	if (!lock) return false;
	try {
		await clean(store, isMade);
		if (await isThere(join(store, DOWNLOADS))) await clean(join(store, DOWNLOADS), isMade);
	} finally { lock.release(); }
	return true;
}
