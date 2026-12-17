/**
 * Where a session's swarm journals are, and reading one back for a resume
 * (M3). A journal sits beside main's session file as
 * `<session>.swarm-<id>.json`, or under `<agent dir>/swarms/runs/` for a
 * session with no file. A run id from a command or the model names only a
 * file of that shape: no path can come in through it.
 */
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { MAX_JOURNAL_CHARS, readJournal, type ResumeJournal } from "./replay.ts";
import { plainText } from "./text.ts";

/** True for an ENOENT error: the file or folder is not there. */
export const isMissing = (error: unknown): boolean => typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

/**
 * A regular file's text, at most `maxBytes` of it; throws for anything else
 * (a FIFO, a device, a folder) and for a larger file. It opens without
 * blocking and checks the open file, so a FIFO or /dev/zero can't hang Pi
 * (review M3 round 1, L2). A link to a regular file is read.
 */
export function readRegular(file: string, maxBytes: number): string {
	const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) throw new Error(`${file} is not a regular file`);
		if (stat.size > maxBytes) throw new Error(`${file} is larger than ${maxBytes} bytes`);
		const buffer = Buffer.alloc(stat.size);
		let filled = 0;
		while (filled < stat.size) {
			const read = readSync(fd, buffer, filled, stat.size - filled, filled);
			if (read === 0) break;
			filled += read;
		}
		return buffer.subarray(0, filled).toString("utf8");
	} finally { closeSync(fd); }
}

/** A run id as runId() makes it: the script's name cut to 24 characters, a dash, 4 hex digits; older or hand-made ids up to 40 characters. */
export const RUN_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** A run's journal sits beside main's session: `<session>.swarm-<id>.json`. */
export function journalPath(sessionFile: string | undefined, agentDir: string, id: string): string {
	return sessionFile ? `${sessionFile.replace(/\.jsonl$/, "")}.swarm-${id}.json` : join(agentDir, "swarms", "runs", `${id}.json`);
}

/** The folder and file-name prefix of this session's journals. */
function journalHome(sessionFile: string | undefined, agentDir: string): { dir: string; prefix: string } {
	return sessionFile ? { dir: dirname(sessionFile), prefix: `${basename(sessionFile).replace(/\.jsonl$/, "")}.swarm-` } : { dir: join(agentDir, "swarms", "runs"), prefix: "" };
}

/** The ids of this session's journals, newest name order aside: sorted for a stable list. */
export function journalIds(sessionFile: string | undefined, agentDir: string): string[] {
	const { dir, prefix } = journalHome(sessionFile, agentDir);
	let names: string[];
	try { names = readdirSync(dir); } catch (error) {
		// No folder yet: no journals. Any other error is the caller's to see.
		if (isMissing(error)) return [];
		throw error;
	}
	return names.filter((name) => name.startsWith(prefix) && name.endsWith(".json")).map((name) => name.slice(prefix.length, -".json".length)).filter((id) => RUN_ID.test(id)).sort();
}

export type JournalLookup = { ok: true; journal: ResumeJournal; file: string } | { ok: false; error: string };

/** This session's journal of run `id`, read as data; it must be that run's (review M3 round 1, L1). */
export function loadJournal(sessionFile: string | undefined, agentDir: string, id: string): JournalLookup {
	const missing = { ok: false as const, error: `No swarm run ${id} to resume in this session.` };
	if (!RUN_ID.test(id)) return missing;
	const file = journalPath(sessionFile, agentDir, id);
	let text: string;
	try { text = readRegular(file, MAX_JOURNAL_CHARS); } catch (error) {
		if (isMissing(error)) return missing;
		return { ok: false, error: `The journal of ${id} can't be read: ${error instanceof Error ? error.message : String(error)}.` };
	}
	const read = readJournal(text);
	if (!read.ok) return { ok: false, error: `The journal of ${id} can't be resumed: ${read.error} (${file}).` };
	if (read.journal.id !== id) return { ok: false, error: `The journal of ${id} is the journal of run ${plainText(read.journal.id).slice(0, 60)}, so it can't be resumed as ${id} (${file}).` };
	return { ok: true, journal: read.journal, file };
}
