/**
 * A lock file shared by Pi processes: whoever creates `path` holds it. The
 * holder's pid is written to a temporary file and linked into place, so the
 * lock never appears empty. A lock whose pid is dead is taken over.
 *
 * No call removes a lock it did not look at. Between a look at `path` and an
 * unlink, another process can put its own lock there, so a lock is first moved
 * to a name of its own and looked at again, and one that is someone else's
 * goes back (removeIf). A dead lock is removed by one process at a time
 * (removeStale). One window remains: a holder that works past `staleMs` and
 * releases just as another process takes its lock over moves the new lock away
 * for a few system calls, and a third process can take the free path.
 */
import { randomBytes } from "node:crypto";
import { closeSync, linkSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, type Stats } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { basename } from "node:path";

export interface LockOptions {
	/**
	 * An empty or unreadable lock younger than this belongs to a holder that
	 * has not written its pid yet (only on file systems without hard links),
	 * so it counts as held.
	 */
	readonly settleMs?: number;
	/** A lock older than this is taken over even when its pid is alive: the pid was reused, or the holder is stuck. */
	readonly staleMs?: number;
	readonly now?: () => number;
}

export interface FileLock {
	release(): void;
	/**
	 * Moves the lock's mtime to now, so a holder that works longer than
	 * `staleMs` keeps it. False when the lock is no longer this holder's.
	 */
	touch(): boolean;
}

const DEFAULT_SETTLE_MS = 10_000;
/** A short lock is held for a few milliseconds; a holder this old has stopped. */
const SHORT_STALE_MS = 5_000;
const SHORT_WAIT_MS = 3_000;
const ATTEMPTS = 4;
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EXDEV"]);

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return errorCode(error) === "EPERM";
	}
}

function writeExclusive(file: string, text: string): void {
	const fd = openSync(file, "wx", 0o600);
	try {
		writeFileSync(fd, text);
	} catch (error) {
		closeSync(fd);
		unlinkSync(file);
		throw error;
	}
	closeSync(fd);
}

/** True when linked, false when the lock exists, undefined when the file system has no hard links. */
function linkInto(temp: string, path: string): boolean | undefined {
	try {
		linkSync(temp, path);
		return true;
	} catch (error) {
		if (errorCode(error) === "EEXIST") return false;
		if (NO_HARD_LINKS.has(errorCode(error) ?? "")) return undefined;
		throw error;
	}
}

/** True when this call created the lock; false when the lock already exists. */
function publish(path: string, token: string): boolean {
	const temp = `${path}.${token.replace(" ", ".")}.tmp`;
	writeExclusive(temp, token);
	let linked: boolean | undefined;
	try {
		linked = linkInto(temp, path);
	} catch (error) {
		unlinkSync(temp);
		throw error;
	}
	try {
		unlinkSync(temp);
	} catch (error) {
		// Throwing now would hide a lock this call holds; a stray temporary file only costs space.
		if (!linked) throw error;
	}
	if (linked !== undefined) return linked;
	try {
		writeExclusive(path, token);
		return true;
	} catch (error) {
		if (errorCode(error) === "EEXIST") return false;
		throw error;
	}
}

/** One look at a lock file. */
interface Look {
	readonly seen: Stats;
	readonly text: string | undefined;
}

type Holder = { readonly state: "gone" | "held" } | { readonly state: "stale"; readonly look: Look };

/**
 * The text counts too: a file system can give a new lock the inode of one just
 * removed, within the same tick of its clock, and the text of each is unique.
 */
const sameLock = (a: Look, b: Look | undefined): boolean => b !== undefined && a.seen.ino === b.seen.ino && a.seen.mtimeMs === b.seen.mtimeMs && a.text === b.text;

function readHolder(path: string): Look | undefined {
	let seen: Stats;
	try {
		seen = statSync(path);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
	try {
		return { seen, text: readFileSync(path, "utf8") };
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		// Unreadable counts like empty: the age decides.
		return { seen, text: undefined };
	}
}

function inspect(path: string, options: LockOptions): Holder {
	const holder = readHolder(path);
	if (!holder) return { state: "gone" };
	// A clock change or a network file system can date a lock in the future; count that distance as age too.
	const age = Math.abs((options.now ?? Date.now)() - holder.seen.mtimeMs);
	const pid = Number.parseInt(holder.text ?? "", 10);
	if (!Number.isInteger(pid) || pid <= 0) return age < (options.settleMs ?? DEFAULT_SETTLE_MS) ? { state: "held" } : { state: "stale", look: holder };
	if (options.staleMs !== undefined && age > options.staleMs) return { state: "stale", look: holder };
	return pidAlive(pid) ? { state: "held" } : { state: "stale", look: holder };
}

/**
 * True while a live holder has the lock, by the same rule `tryLock` uses: a
 * lock older than `staleMs` is not held, even when its pid is alive (the pid
 * may belong to another process now).
 */
export function isLockHeld(path: string, options: LockOptions = {}): boolean {
	try {
		return inspect(path, options).state === "held";
	} catch {
		// A lock this process cannot read: let tryLock decide.
		return false;
	}
}

/** Puts a lock back where it was, unless the path has a new one by now. */
function putBack(aside: string, path: string): void {
	if (linkInto(aside, path) !== undefined) return;
	try {
		writeExclusive(path, readFileSync(aside, "utf8"));
	} catch (error) {
		if (errorCode(error) !== "EEXIST") throw error;
	}
}

/** Removes the lock at `path` only if it is the one that `isIt` knows, whatever other processes do meanwhile. */
function removeIf(path: string, isIt: (file: string) => boolean): void {
	const aside = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.old`;
	try {
		// Most locks that are not ours are seen here and never move.
		if (!isIt(path)) return;
		renameSync(path, aside);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return;
		throw error;
	}
	let found = false;
	try {
		found = isIt(aside);
	} finally {
		if (!found) putBack(aside, path);
		rmSync(aside, { force: true });
	}
}

/** Removes the lock at `path` only if it is still the one that was looked at. */
const removeSeen = (path: string, look: Look): void => removeIf(path, (file) => sameLock(look, readHolder(file)));

/**
 * Removes a stale lock while this process alone may do so: of several that see
 * the same dead lock, the later ones would else find the new lock of the first
 * at the path. Where another one is at it, this call does nothing, and the
 * caller looks at the lock again.
 */
function removeStale(path: string, look: Look): void {
	const turn = `${path}.takeover`;
	const token = `${process.pid} ${randomBytes(6).toString("hex")}`;
	if (!publish(turn, token)) {
		// The turn of a process that died in it must not keep the stale lock for good.
		const other = inspect(turn, SHORT_LOCK);
		if (other.state === "stale") removeSeen(turn, other.look);
		return;
	}
	try {
		removeSeen(path, look);
	} finally {
		removeIf(turn, (file) => readFileSync(file, "utf8") === token);
	}
}

function releaser(path: string, token: string): FileLock {
	return {
		touch: () => {
			try {
				if (readFileSync(path, "utf8") !== token) return false;
				const now = new Date();
				utimesSync(path, now, now);
				return true;
			} catch (error) {
				if (errorCode(error) === "ENOENT") return false;
				throw error;
			}
		},
		// A lock taken over as stale belongs to someone else now; leave it.
		release: () => removeIf(path, (file) => readFileSync(file, "utf8") === token),
	};
}

/** Takes the lock at `path`, or returns undefined while a live process holds it. */
export function tryLock(path: string, options: LockOptions = {}): FileLock | undefined {
	const token = `${process.pid} ${randomBytes(6).toString("hex")}`;
	for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
		if (publish(path, token)) return releaser(path, token);
		const holder = inspect(path, options);
		if (holder.state === "held") return undefined;
		if (holder.state === "stale") removeStale(path, holder.look);
	}
	return undefined;
}

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Runs `work` while holding `${file}.lock`: for one read, change and replace
 * of a small file that Pi processes share. Waits up to `waitMs` (3 s unless
 * given) for the lock, then throws.
 */
export function withFileLock<T>(file: string, work: () => T, waitMs = SHORT_WAIT_MS): T {
	const lock = waitForLock(`${file}.lock`, waitMs, { staleMs: SHORT_STALE_MS, settleMs: SHORT_STALE_MS });
	try {
		return work();
	} finally {
		lock.release();
	}
}

/** The options withFileLock uses for a short lock: one read, change and replace of a small file. */
export const SHORT_LOCK: LockOptions = { staleMs: SHORT_STALE_MS, settleMs: SHORT_STALE_MS };

/**
 * Waits up to `waitMs` for the lock without blocking the thread: the event
 * loop keeps running between tries. Undefined when it stays busy.
 */
export async function acquireLock(path: string, waitMs: number, options: LockOptions = {}, pollMs = 20): Promise<FileLock | undefined> {
	const now = options.now ?? Date.now;
	const deadline = now() + waitMs;
	for (;;) {
		const lock = tryLock(path, options);
		if (lock) return lock;
		if (now() >= deadline) return undefined;
		await sleep(Math.min(pollMs, Math.max(1, deadline - now())));
	}
}

/**
 * Waits up to `waitMs` for the lock, blocking the thread. Only for locks held
 * a few milliseconds, such as one settings write.
 */
export function waitForLock(path: string, waitMs: number, options: LockOptions = {}): FileLock {
	const now = options.now ?? Date.now;
	const deadline = now() + waitMs;
	for (;;) {
		const lock = tryLock(path, options);
		if (lock) return lock;
		if (now() >= deadline) throw new Error(`Another Pi session is saving ${basename(path, ".lock")}. Try again.`);
		sleepSync(10);
	}
}
