/**
 * What a narrow shell (reach.ts) gets of the user's git settings. `~/.gitconfig`
 * itself is not there: it can hold a login. Without it git would list files
 * that the user ignores everywhere, and refuse a repository of another owner,
 * as on a mounted disk, that the user marked as safe.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export interface GitSettings {
	/** The user's own lists of ignored names and of file types. */
	readonly files: readonly string[];
	/** The environment that names them to git. */
	readonly env: Readonly<Record<string, string>>;
}

const LISTS: ReadonlyArray<{ key: string; usual: string }> = [
	{ key: "core.excludesFile", usual: ".config/git/ignore" },
	{ key: "core.attributesFile", usual: ".config/git/attributes" },
];
const TIMEOUT_MS = 10_000;

/** The file that the user's git settings name for `key`, or git's usual one. */
function listFile(key: string, usual: string, home: string): string {
	const asked = spawnSync("git", ["config", "--global", "--type=path", "--get", key], { encoding: "utf8", timeout: TIMEOUT_MS, env: { ...process.env, HOME: home } });
	return (asked.status === 0 && asked.stdout.trim()) || join(home, usual);
}

export function gitSettings(home: string): GitSettings {
	const lists = LISTS.map(({ key, usual }) => ({ key, file: listFile(key, usual, home) })).filter(({ file }) => existsSync(file));
	// The shell can write nothing and has no network, so whose repository it reads makes no difference.
	const set = [["safe.directory", "*"], ...lists.map(({ key, file }) => [key, file])];
	return {
		files: lists.map(({ file }) => file),
		env: Object.fromEntries([["GIT_CONFIG_COUNT", String(set.length)], ...set.flatMap(([key = "", value = ""], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])]),
	};
}
