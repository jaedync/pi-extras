/**
 * The whole result of a long pull, kept in a file. pull_link and auto-pull
 * show a preview of such a result; the file lets the agent read or search the
 * rest with its own tools instead of paging through it call by call.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { errorCode } from "../read-if-there.ts";
import { LINK_CHARS } from "./auto-message.ts";
import { untrusted } from "./format.ts";
import { mediaHome } from "./media/home.ts";
import type { Pulled } from "./types.ts";

/** Results longer than this get a file: auto-pull's limit for one link, the shortest one that shows a result. */
export const SAVE_CHARS = LINK_CHARS;
/** Files older than this are removed when a new one is saved. */
const KEEP_MS = 7 * 86_400_000;
/** At most this many files are kept, newest first. */
const KEEP_FILES = 200;
/** A temporary file this old was left by a write that never finished. */
const TEMP_MS = 3_600_000;

export function fullTextDir(): string {
	return join(mediaHome(), "full-text");
}

/** One name for one result, so a second read of the same text reuses its file. */
export function fullTextName(pulled: Pulled): string {
	const platform = pulled.platform.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24) || "link";
	const hash = createHash("sha256").update(pulled.url).update("\n").update(pulled.markdown).digest("hex").slice(0, 16);
	return `${platform}-${hash}.md`;
}

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch (error) {
		if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return false;
		throw error;
	}
}

async function prune(dir: string, keep: string, now: number): Promise<void> {
	const names = await readdir(dir);
	// Another process can rename or remove a file between the listing and its stat; such a file is skipped.
	const files = (await Promise.all(names.map(async (name) => {
		const path = join(dir, name);
		try {
			return [{ name, path, at: (await stat(path)).mtimeMs }];
		} catch {
			return [];
		}
	}))).flat();
	const removals: string[] = [];
	for (const file of files.filter((item) => item.name.startsWith(".") && item.name.endsWith(".tmp"))) {
		if (now - file.at > TEMP_MS) removals.push(file.path);
	}
	const kept = files.filter((file) => file.name.endsWith(".md") && file.name !== keep).sort((a, b) => b.at - a.at);
	kept.forEach((file, index) => {
		if (now - file.at > KEEP_MS || index >= KEEP_FILES - 1) removals.push(file.path);
	});
	await Promise.all(removals.map((path) => rm(path, { force: true })));
}

/**
 * Writes the whole result, in the same untrusted wrapper the tool uses, and
 * returns its path. Owner-only permissions: the text can come from a link the
 * user did not mean to share with other accounts on the machine.
 */
export function saveFullText(pulled: Pulled, dir = fullTextDir(), now = Date.now()): Promise<string> {
	const saved = lastSave.then(() => save(pulled, dir, now));
	lastSave = Promise.allSettled([saved]);
	return saved;
}

/** One save at a time: pruning of one must not remove an old file that another just took into use again. */
let lastSave: Promise<unknown> = Promise.resolve();

async function save(pulled: Pulled, dir: string, now: number): Promise<string> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	// mkdir does not change a folder that exists; an older or hand-made one may let others list the names.
	await chmod(dir, 0o700);
	const name = fullTextName(pulled);
	const path = join(dir, name);
	if (await exists(path)) {
		// A reused file counts as new, so pruning does not remove it while the cache still names it.
		await utimes(path, now / 1000, now / 1000);
	} else {
		// A temporary name with a random suffix and a rename, so a reader never sees half a file and concurrent writes never collide.
		const temporary = join(dir, `.${name}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
		try {
			await writeFile(temporary, `${untrusted(pulled.url, pulled.markdown)}\n`, { mode: 0o600, flag: "wx" });
			await chmod(temporary, 0o600);
			await rename(temporary, path);
		} catch (error) {
			await rm(temporary, { force: true });
			throw error;
		}
	}
	try {
		await prune(dir, name, now);
	} catch {
		// Old files staying one more time does no harm; the new file is written.
	}
	return path;
}
