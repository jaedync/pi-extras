/**
 * A memory group for one test file: a slice of its own with 280 MB, and the
 * work slice in it. So a test can fill the group's memory without a claim on
 * the slice that the user's real Pi sessions share, and never holds more.
 */
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { groupDir, type WorkGroup } from "../../lib/work-memory.ts";
import { scopeSlice } from "../../lib/process-tree.ts";

const MB = 2 ** 20;
export const CAP = 280 * MB;
export const RESERVE = 144 * MB;

export interface CappedSlice {
	readonly group: WorkGroup;
	readonly dir: string;
	/** Others in the outer slice take this much, in a file in tmpfs, until the returned function frees it. */
	hold(megabytes: number): () => void;
	remove(): void;
}

const systemctl = (...args: string[]) => spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });

/** Undefined where no scope can start, or where the user manager has no memory controller. */
export function cappedSlice(): CappedSlice | undefined {
	const parent = scopeSlice();
	if (parent === null) return undefined;
	const outer = `app-pitest${process.pid}.slice`;
	const group = { slice: `app-pitest${process.pid}-work.slice`, reserve: RESERVE };
	const dir = groupDir(parent, group);
	if (dir === undefined) return undefined;
	const set = systemctl("set-property", "--runtime", outer, `MemoryMax=${CAP}`, "MemorySwapMax=0");
	if (set.status !== 0) throw new Error(`no capped slice: ${set.stderr}`);
	const started = systemctl("start", outer);
	if (started.status !== 0) throw new Error(`no capped slice: ${started.stderr}`);
	const held = `/dev/shm/pi-capped-${process.pid}`;
	return {
		group, dir,
		hold(megabytes) {
			const file = `${held}-${megabytes}`;
			const wrote = spawnSync("systemd-run", ["--user", "--scope", "--collect", "--quiet", `--slice=${outer}`, "--", "sh", "-c", 'head -c "$1M" /dev/zero > "$2"', "sh", String(megabytes), file], { encoding: "utf8" });
			if (wrote.status !== 0) {
				rmSync(file, { force: true });
				throw new Error(`could not hold ${megabytes} MB: ${wrote.stderr}`);
			}
			return () => rmSync(file, { force: true });
		},
		remove() {
			systemctl("stop", outer);
			// The set-property above left its value there; the user manager reads the folder again only at a reload.
			const runtime = process.env.XDG_RUNTIME_DIR;
			if (runtime) rmSync(join(runtime, "systemd", "user.control", `${outer}.d`), { recursive: true, force: true });
			if (existsSync(dir)) throw new Error(`${dir} is still there`);
		},
	};
}
