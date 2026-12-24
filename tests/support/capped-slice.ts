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
/** An eighth of it is the room over files of ended calls: 18 MB, enough for a shell on a machine with many CPUs, where each keeps some memory in hand. */
export const RESERVE = 144 * MB;

export interface CappedSlice { readonly group: WorkGroup; readonly dir: string; remove(): void }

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
	return {
		group, dir,
		remove() {
			systemctl("stop", outer);
			// The set-property above left its value there; the user manager reads the folder again only at a reload.
			const runtime = process.env.XDG_RUNTIME_DIR;
			if (runtime) rmSync(join(runtime, "systemd", "user.control", `${outer}.d`), { recursive: true, force: true });
			if (existsSync(dir)) throw new Error(`${dir} is still there`);
		},
	};
}
