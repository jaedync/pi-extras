import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGY_REGISTRY } from "../lib/subagents/antigravity.ts";
import { createLauncher } from "../lib/subagents/child.ts";

const shared = globalThis as { [AGY_REGISTRY]?: { clients: Set<unknown>; sessions: Map<string, unknown> } };

/** A launcher in main's folder, for `model`, whose session can't be made. */
function launcher(scratch: string, model: { provider: string; id: string }) {
	const sdk = { SettingsManager: { create: () => ({ getDefaultProjectTrust: () => "never", setProjectTrusted() {}, getRetrySettings: () => ({ enabled: true, maxRetries: 3, baseDelayMs: 2_000, maxAgentDelayMs: 60_000 }), applyOverrides() {} }) }, SessionManager: { inMemory: () => ({ getSessionId: () => "child" }) },
		DefaultResourceLoader: class { async reload() {} },
		resolveCliModel: () => ({ model: { api: "faux", ...model } }), createAgentSession: async () => { throw new Error("no session"); } };
	return createLauncher({ sdk: sdk as never, agentDir: scratch, cwd: scratch, sessionDir: null,
		modelRuntime: async () => ({}) as never, toolsFor: () => ({ tools: [], customTools: [] }), instructions: () => "" });
}

test("a failed launch leaves no entry for agy, and an older client's writer in another folder is refused at its launch", async () => {
	const scratch = mkdtempSync(join(tmpdir(), "child-launch-")), elsewhere = mkdtempSync(join(tmpdir(), "child-elsewhere-"));
	const registry = { clients: new Set<unknown>(), sessions: new Map<string, unknown>() };
	shared[AGY_REGISTRY] = registry;
	try {
		const launch = (cwd: string) => launcher(scratch, { provider: "antigravity", id: "fixture" }).launch({ model: "antigravity/fixture", readOnly: false, cwd } as never, { update() {} } as never);
		await assert.rejects(launch(elsewhere), /works in the main session's folder/);
		await assert.rejects(launch(scratch), /no session/, "in main's folder it goes on as before");
		assert.equal(registry.sessions.size, 0);
	} finally {
		delete shared[AGY_REGISTRY];
		for (const dir of [scratch, elsewhere]) rmSync(dir, { recursive: true, force: true });
	}
});
