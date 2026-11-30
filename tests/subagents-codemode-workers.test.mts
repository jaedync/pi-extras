/**
 * subagents.codemode with too few codemode workers for main and its children: the start raises Pi's
 * limit for this process and serves (pi-extras 0.48.0 threw "Cannot read properties of undefined (reading 'ports')" here, because
 * the warning went to a host that was not open yet; found in use 2026-11-30). Its own process, so the
 * pi-extras.json it writes and the cleared PI_CODEMODE_MAX_WORKERS reach no other test.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "subagents-codemode-warning-"));
const agentDir = join(scratch, "agent");
mkdirSync(agentDir, { recursive: true });
// Set before the import: the config file's path comes from the agent folder when the module loads.
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_CODEMODE_MAX_WORKERS;
writeFileSync(join(agentDir, "pi-extras.json"), JSON.stringify({ subagents: { maxConcurrent: 4, codemode: { default: "off", models: { "anthropic/claude-opus-5-5": "only" } } } }));
after(() => rmSync(scratch, { recursive: true, force: true }));

const { serveSession } = await import("../lib/subagents/serve.ts");

test("a start with subagents.codemode on and too few codemode workers raises the limit and serves the session", async () => {
	const notices: string[] = [];
	const sessionManager = { getSessionId: () => "parent-codemode", getBranch: () => [] };
	const sdk = { getAgentDir: () => agentDir, CONFIG_DIR_NAME: ".pi", parseSessionEntries: () => [], migrateSessionEntries: () => undefined };
	const ctx = { cwd: scratch, scopedModels: [], model: undefined, modelRegistry: {}, sessionManager, ui: { notify: (message: string) => { notices.push(message); } } };
	const pi = { getActiveTools: () => [], getAllTools: () => [], sendMessage: () => undefined };
	const served = await serveSession({ sdk, pi, ctx, generation: 1, parked: undefined, route: () => "wake", teamChanged() {}, mailChanged() {}, currentGroup: () => "run-1-0" } as never);
	try {
		assert.ok(served.host(), "the session has a host");
		// Pi reads the limit at each script, so main and 4 children get a worker each with no shell setup.
		assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, "5");
		assert.deepEqual(notices.filter((message) => message.includes("PI_CODEMODE_MAX_WORKERS")), []);
	} finally {
		await served.close();
	}
});
