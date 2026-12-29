/** Content-free operational notes for Pi extensions. */
import { appendFileSync, chmodSync, closeSync, fchmodSync, fstatSync, lstatSync, openSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { SHORT_LOCK, tryLock } from "./file-lock.ts";
import { redactSecrets } from "./secret-redact.ts";

const lastWrite = new Map<string, number>();
const THROTTLE_MS = 60_000;
/** Kinds of message the throttle remembers: a kind can hold a name or a path, and a session can live for weeks. */
const KINDS_MAX = 256;
/** The start of a message that names its kind ("footer render failed"), for the throttle. */
const KIND_MAX = 80;
/** Enough of an error to find its cause in a log. */
const ERROR_TEXT_MAX = 200;
const FRAME_MAX = 160;
/** The part of a message that is looked at; an error can carry a whole response body. */
const SCAN_MAX = 4_096;
const MESSAGE_MAX = 1_000;
/** A log this long moves to `<name>.1`, in place of the one before it, so a log has two files at most. */
const LOG_MAX_BYTES = 1024 * 1024;
/** What starts a new line, moves the cursor or turns the text around: with it, one message could look like another log line. */
const UNSAFE_IN_LINE = /[\p{Cc}\p{Zl}\p{Zp}\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu;
/** Group and other permissions. */
const NOT_OWNER = 0o077;

/** What a message is about: the text before its first colon. */
function kindOf(message: string): string {
	const colon = message.indexOf(":");
	return (colon < 0 ? message : message.slice(0, colon)).slice(0, KIND_MAX);
}

/** True when `key` was written less than a minute ago; if not, it counts as written now. */
function throttled(key: string, now: number): boolean {
	if (now - (lastWrite.get(key) ?? 0) < THROTTLE_MS) return true;
	// A Map keeps the order of insertion: a key set anew is the newest, and the first one is the oldest.
	lastWrite.delete(key);
	lastWrite.set(key, now);
	for (const oldest of lastWrite.keys()) {
		if (lastWrite.size <= KINDS_MAX) break;
		lastWrite.delete(oldest);
	}
	return false;
}

/**
 * The first `max` characters of `text` without the credentials in it. They
 * are removed before the cut, since the start of a token alone has no shape
 * that tells what it is; for the same reason a word that the scan limit cuts
 * is dropped.
 */
function withoutSecrets(text: string, max: number): string {
	const scanned = text.length > SCAN_MAX ? text.slice(0, SCAN_MAX).replace(/\S+$/, "") : text;
	return redactSecrets(scanned, process.env).text.slice(0, max);
}

/**
 * Append one line per file and kind of message per minute at most, so one
 * failure that repeats on every frame does not hide another. Messages carry no
 * config or payload content, and what looks like a credential is removed, so
 * the log is safe to read aloud; the mode keeps it private. The write is
 * synchronous: an async append still in flight could land after a shutdown has
 * removed its directory, and throttling keeps the cost negligible.
 */
export function operationalError(logFile: string, tag: string, message: string): void {
	const now = Date.now();
	if (throttled(`${logFile}\u0000${tag}\u0000${kindOf(message)}`, now)) return;
	operationalLine(logFile, `[${tag}] ${new Date(now).toISOString()} ${withoutSecrets(message, MESSAGE_MAX)}`);
}

/** The first "at" line of a stack, with the home directory shown as ~. */
function firstFrame(stack: unknown): string | undefined {
	if (typeof stack !== "string") return undefined;
	const frame = stack.split("\n").find((line) => line.trimStart().startsWith("at "));
	const home = homedir();
	// A home of "/" or "" would match inside every path; only a real directory, as a prefix, becomes ~.
	const shown = frame?.trim().replace("file://", "");
	return (home.length > 1 ? shown?.split(`${home}/`).join("~/") : shown)?.slice(0, FRAME_MAX);
}

/** An error's name, message and where it came from, cut short: a log line, not a dump. */
export function errorText(error: unknown): string {
	try {
		if (!(error instanceof Error)) return withoutSecrets(String(error), ERROR_TEXT_MAX);
		const where = firstFrame(error.stack);
		return `${withoutSecrets(`${error.name}: ${error.message}`, ERROR_TEXT_MAX)}${where ? ` (${where})` : ""}`;
	} catch {
		// A value with no usable toString (Object.create(null)) or a getter that throws.
		return "an error that cannot be shown as text";
	}
}

/** A link is not moved: whoever made it keeps the log somewhere else, and looks after its size there. */
function isFull(logFile: string, adding: number): boolean {
	const stat = lstatSync(logFile, { throwIfNoEntry: false });
	return stat !== undefined && stat.isFile() && stat.size + adding > LOG_MAX_BYTES;
}

/**
 * Moves a full log out of the way. Several sessions share a log, so the look
 * that decides is made under a lock: without it, a session that saw the full
 * log could move the new one that another had just begun, over the old lines.
 */
function rotateFull(logFile: string, adding: number): void {
	if (!isFull(logFile, adding)) return;
	const lock = tryLock(`${logFile}.lock`, SHORT_LOCK);
	// Another session moves it now; this line goes into whichever file is there.
	if (!lock) return;
	try {
		if (!isFull(logFile, adding)) return;
		chmodSync(logFile, 0o600);
		renameSync(logFile, `${logFile}.1`);
	} finally {
		lock.release();
	}
}

function appendPrivate(logFile: string, text: string): void {
	const fd = openSync(logFile, "a", 0o600);
	try {
		appendFileSync(fd, text);
		// The mode given above is for a new file; an older one can be open to others. Only a regular file: a log can be a link to /dev/null.
		const stat = fstatSync(fd);
		if (process.platform !== "win32" && stat.isFile() && (stat.mode & NOT_OWNER) !== 0) fchmodSync(fd, 0o600);
	} finally {
		closeSync(fd);
	}
}

/** Decisions need one record each, even when several sessions compact together. */
export function operationalLine(logFile: string, line: string): void {
	try {
		const text = `${line.replace(UNSAFE_IN_LINE, " ")}\n`;
		rotateFull(logFile, Buffer.byteLength(text));
		appendPrivate(logFile, text);
	} catch {
		// Logging is best effort; a missing or unwritable directory must not break the caller.
	}
}
