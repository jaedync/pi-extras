/**
 * Where a session's swarm journals are, and reading one back for a resume
 * (M3). A journal sits beside main's session file as
 * `<session>.swarm-<id>.json`, or under `<agent dir>/swarms/runs/` for a
 * session with no file. A run id from a command or the model names only a
 * file of that shape: no path can come in through it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { MAX_JOURNAL_CHARS, readJournal, type ResumeJournal } from "./replay.ts";

/** True for an ENOENT error: the file or folder is not there. */
export const isMissing = (error: unknown): boolean => typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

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

/** This session's journal of run `id`, read as data. */
export function loadJournal(sessionFile: string | undefined, agentDir: string, id: string): JournalLookup {
	const missing = { ok: false as const, error: `No swarm run ${id} to resume in this session.` };
	if (!RUN_ID.test(id)) return missing;
	const file = journalPath(sessionFile, agentDir, id);
	let text: string;
	try { text = readFileSync(file, "utf8"); } catch { return missing; }
	if (text.length > MAX_JOURNAL_CHARS) return { ok: false, error: `The journal of ${id} is too large to resume (${file}).` };
	const read = readJournal(text);
	return read.ok ? { ok: true, journal: read.journal, file } : { ok: false, error: `The journal of ${id} can't be resumed: ${read.error} (${file}).` };
}
