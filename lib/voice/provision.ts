/**
 * Background setup for voice: a private uv, a managed Python with the speech
 * wheels, and the models. Every step is idempotent and verified, so an
 * interrupted run resumes the next time setup runs. The small CPU model is
 * installed first; better tiers are layered on afterwards.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, delimiter, dirname, join } from "node:path";
import {
	CPU_PACKAGES,
	LARGE_MODEL,
	MLX_DIR,
	MLX_FILES,
	MLX_PACKAGES,
	MLX_REPO,
	MLX_REVISION,
	PYTHON_VERSION,
	SMALL_MODEL,
	UV_MIN_VERSION,
	VAD_MODEL,
	fileModelBytes,
	uvAsset,
	type ArchiveModel,
	type Asset,
} from "./assets.ts";
import { tryLock } from "../file-lock.ts";
import { writeJsonAtomic } from "../json-file.ts";
import { chooseThreads, tierName, TIER_ORDER, wantedTiers, type HardwareFacts, type TierId, type TierMap } from "./plan.ts";

type Env = Readonly<Record<string, string | undefined>>;

export interface Tiers extends TierMap {
	readonly python?: string;
	readonly vad?: string;
	readonly threads?: number;
	/** When the last run left an upgrade out (epoch ms); a dictation waits a day before it tries again. */
	readonly upgradeFailedAt?: number;
}

export interface Progress {
	readonly label: string;
	readonly fraction?: number;
}

export interface ProvisionOptions {
	readonly home: string;
	readonly facts: HardwareFacts;
	readonly env: Env;
	readonly homedir: string;
	readonly onProgress: (progress: Progress | undefined) => void;
	/** Extra tiers to install beyond the planned ones, e.g. one the user picked. */
	readonly extraTiers?: readonly TierId[];
	/** An upgrade was not installed (skipped or failed), with the reason in words. */
	readonly onSkip?: (tier: TierId, reason: string) => void;
}

const MB = 1024 ** 2;
const GB = 1024 ** 3;
// parakeet-mlx and its mlx wheels: 203 MB installed on macOS arm64 (mlx 0.32.2).
const MLX_PACKAGES_BYTES = 210 * MB;
// Archives are unpacked beside themselves, and filling a disk to the last byte breaks other programs.
const FREE_SPACE_FACTOR = 2;

function formatBytes(bytes: number): string {
	return bytes >= GB ? `${(bytes / GB).toFixed(1)} GB` : `${Math.round(bytes / MB)} MB`;
}

function downloadBytes(tier: TierId, mlxCached: boolean): number {
	if (tier === "cpu-large") return fileModelBytes(LARGE_MODEL);
	if (tier === "mlx") return MLX_PACKAGES_BYTES + (mlxCached ? 0 : MLX_FILES.reduce((sum, file) => sum + file.bytes, 0));
	return SMALL_MODEL.bytes;
}

/**
 * Why an upgrade should not start with this much free space, or undefined
 * when it fits. `presentBytes`: files of the download that are already
 * complete on disk, so a resumed install needs room only for the rest.
 */
export function skipReason(tier: TierId, freeBytes: number, mlxCached: boolean, presentBytes = 0): string | undefined {
	const needed = Math.max(0, downloadBytes(tier, mlxCached) - presentBytes) * FREE_SPACE_FACTOR;
	if (freeBytes >= needed) return undefined;
	return `${tierName(tier)} needs ${formatBytes(needed)} free to install, ${formatBytes(freeBytes)} available`;
}

function freeBytes(path: string): number {
	const stats = statfsSync(path);
	return stats.bavail * stats.bsize;
}

export function voiceHome(env: Env, homedir: string): string {
	if (env.PI_VOICE_HOME) return env.PI_VOICE_HOME;
	return join(env.XDG_CACHE_HOME || join(homedir, ".cache"), "pi-extras", "voice");
}

export function readTiers(home: string): Tiers {
	try {
		const parsed = JSON.parse(readFileSync(join(home, "tiers.json"), "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

export function writeTiers(home: string, tiers: Tiers): void {
	writeJsonAtomic(join(home, "tiers.json"), tiers);
}

/** True once the daemon has everything it needs to transcribe something. */
export function floorReady(tiers: Tiers): boolean {
	return Boolean(tiers.python && existsSync(tiers.python) && tiers.vad && tiers["cpu-small"]?.ready);
}

/** Everything this machine should have is installed, so startup can skip setup entirely. */
export function provisioningComplete(tiers: Tiers, facts: HardwareFacts, extra: readonly TierId[] = []): boolean {
	const present = pruneMissingTiers(tiers);
	return floorReady(tiers) && wantedTiers(facts, present, extra).every((tier) => present[tier]?.ready);
}

/** Drops tiers whose files were deleted, so a repair run reinstalls them. */
export function pruneMissingTiers(tiers: Tiers, exists: (path: string) => boolean = existsSync): Tiers {
	const kept: Record<string, unknown> = { ...tiers };
	for (const tier of TIER_ORDER) {
		const spec = tiers[tier];
		if (spec && !exists(spec.dir)) {
			delete kept[tier];
			if (tiers.preferred === tier) kept.preferred = "auto";
		}
	}
	return kept as Tiers;
}

/**
 * Cross-process provisioning lock; a lock left by a dead process is taken
 * over. Provisioning can hold it for many minutes, so only a dead pid frees it.
 */
export function acquireLock(home: string): { release(): void } | undefined {
	return tryLock(join(home, "provision.lock"));
}

const PROGRESS_STEP = 0.01;

/** What follows the name of `dest` in a partial download: nothing random up to v0.56.0, 16 hex digits since. */
const PART_SUFFIX = /^\.(?:[0-9a-f]{16}\.)?part$/;

/** Removes what a Pi that died during a download of `dest` left. The caller's install lock says that no other one runs. */
function sweepParts(dest: string): void {
	const [dir, name] = [dirname(dest), basename(dest)];
	for (const entry of readdirSync(dir)) {
		if (entry.startsWith(name) && PART_SUFFIX.test(entry.slice(name.length))) rmSync(join(dir, entry), { force: true });
	}
}

/**
 * Downloads `asset` to `dest`, which appears only once its size and hash are
 * right. Callers hold an install lock. The download goes to a new file with a
 * random name, so no link that waits there leads it to another file, and it
 * ends at the first byte past the pinned size.
 */
export async function downloadVerified(asset: Asset, dest: string, onFraction: (fraction: number) => void, signal?: AbortSignal): Promise<void> {
	sweepParts(dest);
	const part = `${dest}.${randomBytes(8).toString("hex")}.part`;
	const response = await fetch(asset.url, { redirect: "follow", signal });
	if (!response.ok || !response.body) throw new Error(`download failed: HTTP ${response.status} for ${asset.url}`);
	const hash = createHash("sha256");
	const file = await open(part, "wx", 0o600);
	let received = 0;
	let reported = -1;
	try {
		try {
			for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
				received += chunk.length;
				if (received > asset.bytes) throw new Error(`download failed: ${asset.url} sent more than the ${asset.bytes} bytes of the pinned file`);
				hash.update(chunk);
				await file.write(chunk);
				const fraction = Math.min(1, received / asset.bytes);
				if (fraction - reported >= PROGRESS_STEP) {
					reported = fraction;
					onFraction(fraction);
				}
			}
		} finally {
			await file.close();
		}
		const digest = hash.digest("hex");
		if (digest !== asset.sha256) throw new Error(`sha256 mismatch for ${asset.url}: got ${digest}`);
		renameSync(part, dest);
	} catch (error) {
		rmSync(part, { force: true });
		throw error;
	}
	if (reported < 1) onFraction(1);
}

/** Only a verified download is renamed into place, so a file of the right size is complete. */
function isComplete(path: string, bytes: number): boolean {
	return existsSync(path) && statSync(path).size === bytes;
}

/** Bytes of `files` that are already complete in `dir`. */
export function completeBytes(files: ReadonlyArray<Asset & { file: string }>, dir: string): number {
	return files.reduce((sum, file) => sum + (isComplete(join(dir, file.file), file.bytes) ? file.bytes : 0), 0);
}

/**
 * Downloads each file into `dir` and returns `dir`. Complete files are kept,
 * so an interrupted install fetches only what is missing.
 */
export async function downloadFiles(
	files: ReadonlyArray<Asset & { file: string }>,
	dir: string,
	onFraction: (fraction: number) => void,
): Promise<string> {
	const total = files.reduce((sum, file) => sum + file.bytes, 0);
	let done = 0;
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	for (const asset of files) {
		const dest = join(dir, asset.file);
		if (!isComplete(dest, asset.bytes)) {
			await downloadVerified(asset, dest, (f) => onFraction((done + f * asset.bytes) / total));
		}
		done += asset.bytes;
	}
	return dir;
}

export function findHfSnapshot(env: Env, homedir: string, repo: string, revision: string, files: readonly string[]): string | undefined {
	const hub = env.HF_HUB_CACHE || join(env.HF_HOME || join(env.XDG_CACHE_HOME || join(homedir, ".cache"), "huggingface"), "hub");
	const dir = join(hub, `models--${repo.replace("/", "--")}`, "snapshots", revision);
	return files.every((file) => existsSync(join(dir, file))) ? dir : undefined;
}

export function parseUvVersion(output: string): [number, number, number] | undefined {
	const match = /\buv (\d+)\.(\d+)\.(\d+)/.exec(output);
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

export function uvIsRecentEnough(version: readonly number[] | undefined): boolean {
	if (!version) return false;
	for (let i = 0; i < UV_MIN_VERSION.length; i++) {
		if (version[i] !== UV_MIN_VERSION[i]) return version[i] > UV_MIN_VERSION[i];
	}
	return true;
}

// ---------------------------------------------------------------- steps

class Provisioner {
	private readonly options: ProvisionOptions;
	private readonly models: string;
	private readonly logPath: string;

	constructor(options: ProvisionOptions) {
		this.options = options;
		this.models = join(options.home, "models");
		this.logPath = join(options.home, "provision.log");
	}

	private progress(label: string, fraction?: number): void {
		this.options.onProgress({ label, fraction });
	}

	private log(line: string): void {
		writeFileSync(this.logPath, `${new Date().toISOString()} ${line}\n`, { flag: "a", mode: 0o600 });
	}

	private run(command: string, args: string[], extraEnv: Record<string, string> = {}): Promise<void> {
		this.log(`$ ${command} ${args.join(" ")}`);
		const fd = openSync(this.logPath, "a", 0o600);
		return new Promise<void>((resolve, reject) => {
			const child = spawn(command, args, { stdio: ["ignore", fd, fd], env: { ...process.env, ...extraEnv } });
			child.on("error", reject);
			child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited ${code}; see ${this.logPath}`))));
		}).finally(() => closeSync(fd));
	}

	private uvEnv(): Record<string, string> {
		return {
			UV_PYTHON_INSTALL_DIR: join(this.options.home, "python"),
			UV_PYTHON_PREFERENCE: "only-managed",
			UV_NO_PROGRESS: "1",
		};
	}

	async uv(): Promise<string> {
		const { env, homedir, home, facts } = this.options;
		const dirs = [...(env.PATH ?? "").split(delimiter), join(homedir, ".local", "bin"), join(homedir, ".cargo", "bin")];
		const own = join(home, "bin", "uv");
		for (const candidate of [...dirs.filter(Boolean).map((dir) => join(dir, "uv")), own]) {
			if (!existsSync(candidate)) continue;
			const probe = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 5000 });
			if (uvIsRecentEnough(parseUvVersion(probe.stdout ?? ""))) return candidate;
		}
		const asset = uvAsset(facts.platform, facts.arch);
		if (!asset) throw new Error(`voice is not supported on ${facts.platform}-${facts.arch}`);
		mkdirSync(join(home, "bin"), { recursive: true, mode: 0o700 });
		const archive = join(home, "bin", "uv.tar.gz");
		await downloadVerified(asset, archive, (f) => this.progress("downloading uv", f));
		await this.run("tar", ["-xzf", archive, "-C", join(home, "bin")]);
		renameSync(join(home, "bin", asset.dir, "uv"), own);
		rmSync(join(home, "bin", asset.dir), { recursive: true, force: true });
		rmSync(archive, { force: true });
		return own;
	}

	async python(uv: string): Promise<string> {
		const envDir = join(this.options.home, "env");
		const python = join(envDir, "bin", "python");
		if (!existsSync(python)) {
			this.progress("installing python");
			await this.run(uv, ["venv", "--clear", "--python", PYTHON_VERSION, envDir], this.uvEnv());
		}
		return python;
	}

	async packages(uv: string, python: string, name: string, specs: readonly string[]): Promise<void> {
		const marker = join(this.options.home, "env", `.installed-${name}`);
		const wanted = specs.join(" ");
		if (existsSync(marker) && readFileSync(marker, "utf8") === wanted) return;
		this.progress(`installing ${name} packages`);
		await this.run(uv, ["pip", "install", "--python", python, ...specs], this.uvEnv());
		writeFileSync(marker, wanted);
	}

	async file(asset: Asset & { file: string }, dir: string, label: string): Promise<string> {
		const dest = join(dir, asset.file);
		if (existsSync(dest) && statSync(dest).size === asset.bytes) return dest;
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		await downloadVerified(asset, dest, (f) => this.progress(label, f));
		return dest;
	}

	async archive(model: ArchiveModel, python: string, label: string): Promise<string> {
		const dest = join(this.models, model.dir);
		if (existsSync(join(dest, "tokens.txt"))) return dest;
		mkdirSync(this.models, { recursive: true, mode: 0o700 });
		const archive = join(this.models, `${model.dir}.tar.bz2`);
		await downloadVerified(model, archive, (f) => this.progress(label, f));
		this.progress(`unpacking ${label.replace(/^downloading /, "")}`);
		const staging = join(this.models, `.extract-${model.dir}`);
		rmSync(staging, { recursive: true, force: true });
		// Python's tarfile avoids depending on a bzip2 binary, which minimal Linux images may lack.
		await this.run(python, ["-c", "import sys,tarfile; tarfile.open(sys.argv[1]).extractall(sys.argv[2], filter='data')", archive, staging]);
		rmSync(dest, { recursive: true, force: true });
		renameSync(join(staging, model.dir), dest);
		rmSync(staging, { recursive: true, force: true });
		rmSync(archive, { force: true });
		return dest;
	}

	async mlxModel(): Promise<string> {
		const { env, homedir } = this.options;
		const cached = findHfSnapshot(env, homedir, MLX_REPO, MLX_REVISION, MLX_FILES.map((f) => f.file));
		if (cached) return cached;
		return downloadFiles(MLX_FILES, join(this.models, MLX_DIR), (f) => this.progress("downloading mlx model", f));
	}

	installed(tier: TierId): boolean {
		const spec = readTiers(this.options.home)[tier];
		return Boolean(spec?.ready && existsSync(spec.dir));
	}

	markReady(patch: Partial<Record<keyof Tiers, unknown>>): void {
		writeTiers(this.options.home, { ...readTiers(this.options.home), ...patch } as Tiers);
	}

	/** Bytes of the tier's model files that an earlier run already downloaded. */
	private presentBytes(tier: TierId, mlxCached: boolean): number {
		if (tier === "cpu-large") return completeBytes(LARGE_MODEL.files, join(this.models, LARGE_MODEL.dir));
		if (tier === "mlx" && !mlxCached) return completeBytes(MLX_FILES, join(this.models, MLX_DIR));
		return 0;
	}

	async upgrade(tier: TierId, uv: string, python: string): Promise<void> {
		const { env, homedir, home } = this.options;
		if (tier === "cpu-large") {
			// 0.50.0 fetched this model as one archive; a stopped download left up to 488 MB behind.
			for (const leftover of [".tar.bz2", ".tar.bz2.part"]) rmSync(join(this.models, `${LARGE_MODEL.dir}${leftover}`), { force: true });
		}
		const mlxCached = Boolean(findHfSnapshot(env, homedir, MLX_REPO, MLX_REVISION, MLX_FILES.map((f) => f.file)));
		const reason = skipReason(tier, freeBytes(home), mlxCached, this.presentBytes(tier, mlxCached));
		if (reason) {
			this.log(`tier ${tier} skipped: ${reason}`);
			this.options.onSkip?.(tier, reason);
			return;
		}
		if (tier === "mlx") {
			await this.packages(uv, python, "mlx", MLX_PACKAGES);
			this.markReady({ mlx: { ready: true, dir: await this.mlxModel() } });
		} else if (tier === "cpu-large") {
			const dir = await downloadFiles(LARGE_MODEL.files, join(this.models, LARGE_MODEL.dir), (f) => this.progress("downloading large model", f));
			this.markReady({ "cpu-large": { ready: true, dir } });
		}
	}

	async all(extra: readonly TierId[]): Promise<void> {
		const uv = await this.uv();
		const python = await this.python(uv);
		await this.packages(uv, python, "cpu", CPU_PACKAGES);
		const vad = await this.file(VAD_MODEL, this.models, "downloading voice detector");
		const small = await this.archive(SMALL_MODEL, python, "downloading speech model");
		this.markReady({ python, vad, threads: chooseThreads(this.options.facts.cpus), "cpu-small": { ready: true, dir: small } });
		this.options.onProgress(undefined);
		const tiers = pruneMissingTiers(readTiers(this.options.home));
		for (const tier of wantedTiers(this.options.facts, tiers, extra)) {
			if (tier === "cpu-small" || this.installed(tier)) continue;
			try {
				await this.upgrade(tier, uv, python);
			} catch (error) {
				// The floor already works, so a failed upgrade only means a weaker model until /voice setup tries again.
				const message = (error as Error).message;
				this.log(`tier ${tier} failed: ${message}`);
				this.options.onSkip?.(tier, `${tierName(tier)} failed: ${message}`);
			}
		}
		this.options.onProgress(undefined);
	}
}

/** Returns "busy" when another Pi process is already provisioning. */
export async function provision(options: ProvisionOptions): Promise<"done" | "busy"> {
	mkdirSync(options.home, { recursive: true, mode: 0o700 });
	const lock = acquireLock(options.home);
	if (!lock) return "busy";
	try {
		await new Provisioner(options).all(options.extraTiers ?? []);
		return "done";
	} finally {
		lock.release();
	}
}
