/**
 * `shellMemory.reserveGB` in pi-extras.json reaches the bash tool of main and of
 * subagents (lib/tree-bash.ts): on by default, and 0 leaves the calls as they were.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { scopeSlice, treeKillOn } from "../lib/process-tree.ts";
import { groupDir, WORK_SLICE } from "../lib/work-memory.ts";

const agentDir = mkdtempSync(join(tmpdir(), "shell-memory-"));
after(() => rmSync(agentDir, { recursive: true, force: true }));
// Before the import: the settings file is found once, when the module loads.
process.env.PI_CODING_AGENT_DIR = agentDir;
const { treeBashOperations } = await import("../lib/tree-bash.ts");

const slice = treeKillOn() ? scopeSlice() : null;
const skip = slice !== null && groupDir(slice, { slice: WORK_SLICE }) ? false : "no systemd user scope with a memory controller here";

/** The cgroup of a bash call in a session that starts with these settings. */
async function cgroupWith(settings: object): Promise<string> {
	writeFileSync(join(agentDir, "pi-extras.json"), JSON.stringify(settings));
	const local: BashOperations = { exec: async () => { throw new Error("Pi's own operations ran"); } };
	const operations = treeBashOperations({ createLocalBashOperations: () => local, getShellConfig: () => ({ shell: "/bin/bash", args: ["-c"] }) }, undefined);
	let output = "";
	await operations.exec("cat /proc/self/cgroup", agentDir, { onData: (chunk) => { output += chunk.toString(); } });
	return output;
}

test("the memory group is on by default, and reserveGB 0 turns it off", { skip, timeout: 20_000 }, async () => {
	assert.match(await cgroupWith({}), /\/app\.slice\/app-piwork\.slice\/pi-bash-/);
	assert.match(await cgroupWith({ shellMemory: { reserveGB: 1 } }), /\/app\.slice\/app-piwork\.slice\/pi-bash-/);
	assert.match(await cgroupWith({ shellMemory: { reserveGB: 0 } }), /\/app\.slice\/pi-bash-/);
});
