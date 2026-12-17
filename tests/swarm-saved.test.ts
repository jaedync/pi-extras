/**
 * Saved swarms (M3): "s" in the view saves a run's script to the person's
 * folder, never through a symlink; a trusted project's scripts load too;
 * /swarm run <name> [args as JSON] offers one on its card.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { Sheet, type SheetTheme } from "../lib/band/sheet.ts";
import { RedrawGate } from "../lib/swarm/redraw.ts";
import { listSaved, readSaved, saveScript } from "../lib/swarm/saved.ts";
import { SwarmView, type SwarmViewSource } from "../lib/swarm/view.ts";
import type { ViewRun } from "../lib/swarm/view-lines.ts";
import { quiet } from "./support/quiet-theme.ts";
import { setup, until } from "./support/swarm-ext-harness.ts";

function folder(): { dir: string; done: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "swarm-saved-"));
	return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a save writes the person's script; the same text is already saved; other text waits for replace", () => {
	const f = folder();
	try {
		const first = saveScript(f.dir, "audit", "return 1");
		assert.deepEqual(first, { ok: true, file: join(f.dir, "swarms", "audit.js"), replaced: false });
		assert.equal(readFileSync(join(f.dir, "swarms", "audit.js"), "utf8"), "return 1");
		assert.deepEqual(saveScript(f.dir, "audit", "return 1"), { ok: true, file: join(f.dir, "swarms", "audit.js"), replaced: false, unchanged: true });
		const other = saveScript(f.dir, "audit", "return 2");
		assert.equal(other.ok, false);
		assert.equal(!other.ok && other.exists, true);
		assert.equal(readFileSync(join(f.dir, "swarms", "audit.js"), "utf8"), "return 1");
		assert.deepEqual(saveScript(f.dir, "audit", "return 2", true), { ok: true, file: join(f.dir, "swarms", "audit.js"), replaced: true });
		assert.equal(readFileSync(join(f.dir, "swarms", "audit.js"), "utf8"), "return 2");
		assert.equal(saveScript(f.dir, "../escape", "x").ok, false);
		assert.equal(saveScript(f.dir, "Audit", "x").ok, false);
	} finally { f.done(); }
});

test("a save refuses a symlink target and leaves the file it points at as it was", () => {
	const f = folder();
	try {
		mkdirSync(join(f.dir, "swarms"));
		writeFileSync(join(f.dir, "victim.txt"), "keep me");
		symlinkSync(join(f.dir, "victim.txt"), join(f.dir, "swarms", "audit.js"));
		for (const replace of [false, true]) {
			const result = saveScript(f.dir, "audit", "return 1", replace);
			assert.equal(result.ok, false);
			assert.match(result.ok ? "" : result.error, /is a symlink; a swarm is never saved through one/);
		}
		assert.equal(readFileSync(join(f.dir, "victim.txt"), "utf8"), "keep me");
	} finally { f.done(); }
});

test("project scripts load only in a trusted project, and win over the person's of the same name", () => {
	const f = folder();
	try {
		const agentDir = join(f.dir, "agent"), cwd = join(f.dir, "repo");
		mkdirSync(join(agentDir, "swarms"), { recursive: true });
		mkdirSync(join(cwd, ".pi", "swarms"), { recursive: true });
		writeFileSync(join(agentDir, "swarms", "audit.js"), "return 'mine'");
		writeFileSync(join(agentDir, "swarms", "mine.js"), "return 1");
		writeFileSync(join(agentDir, "swarms", "Bad Name.js"), "return 1");
		writeFileSync(join(cwd, ".pi", "swarms", "audit.js"), "return 'project'");
		writeFileSync(join(cwd, ".pi", "swarms", "only-here.js"), "return 2");
		const untrusted = listSaved({ agentDir, cwd, trusted: false });
		assert.deepEqual(untrusted.map((script) => [script.name, script.scope]), [["audit", "personal"], ["mine", "personal"]]);
		assert.deepEqual(listSaved({ agentDir, cwd }).map((script) => script.name), ["audit", "mine"], "no trust answer counts as untrusted");
		const trusted = listSaved({ agentDir, cwd, trusted: true });
		assert.deepEqual(trusted.map((script) => [script.name, script.scope]), [["audit", "project"], ["mine", "personal"], ["only-here", "project"]]);
		const read = readSaved({ agentDir, cwd, trusted: true }, "audit");
		assert.equal(read.ok && read.source, "return 'project'");
		const refused = readSaved({ agentDir, cwd, trusted: false }, "only-here");
		assert.match(refused.ok ? "" : refused.error, /loads only in a trusted project/);
	} finally { f.done(); }
});

test("s in the view saves the selected run's script; another script of its name needs a second s", () => {
	const calls: Array<[string, boolean]> = [];
	const answers = [{ ok: false, text: "Another script is saved as /a/swarms/audit.js.", exists: true }, { ok: true, text: "Swarm audit replaced /a/swarms/audit.js." }];
	const run = { id: "audit-1a2b", name: "audit", state: "done", phases: [], agents: [], logs: [], startedAt: 0, endedAt: 1000,
		counts: () => ({ done: 0, total: 0, live: 0 }), total: () => 0, goUse: () => ({ units: 0, cap: 6 }), outputTokens: () => 0,
		caps: { limits: { maxAgents: 64, maxConcurrent: 12 } },
		controls: { paused: false, tally: () => ({ verified: 0, refuted: 0, unverified: 0 }) } } as unknown as ViewRun;
	const source: SwarmViewSource = { runs: () => [run], rates: () => undefined, messages: () => [], gate: new RedrawGate(), now: () => 5_000,
		save: (id, replace) => { calls.push([id, replace]); return answers.shift() ?? { ok: false, text: "?" }; } };
	const theme = quiet() as unknown as SheetTheme;
	const view = new SwarmView(theme, source);
	const sheet = new Sheet({ requestRender() {}, terminal: { rows: 30, columns: 100 } }, theme, view, () => undefined);
	const screen = () => sheet.render(100).map((line) => stripTerminalSequences(line)).join("\n");
	assert.match(screen(), /s save/);
	sheet.handleInput("s");
	assert.match(screen(), /Another script is saved as \/a\/swarms\/audit\.js\. Press s again to replace it\./);
	sheet.handleInput("s");
	assert.match(screen(), /Swarm audit replaced/);
	assert.deepEqual(calls, [["audit-1a2b", false], ["audit-1a2b", true]]);
});

test("/swarm run <name> [args as JSON] offers a saved script on its card, and refuses bad JSON or an unknown name", async () => {
	const s = setup();
	try {
		s.swarm.attach(s.ctx as never);
		mkdirSync(join(s.dir, "swarms"), { recursive: true });
		writeFileSync(join(s.dir, "swarms", "audit.js"), 'export const meta = { name: "audit" }\nreturn await pipeline(args.files, (f) => agent("Audit " + f))');
		const command = s.commands.get("swarm") as unknown as { getArgumentCompletions: (prefix: string) => Array<{ value: string }> | null; handler: (args: string, ctx: unknown) => Promise<void> };
		assert.deepEqual(command.getArgumentCompletions("run a")?.map((item) => item.value), ["run audit"]);
		await command.handler('run audit {"files": ["a.ts", "b.ts"]', s.ctx);
		assert.match(s.notes.at(-1) ?? "", /The args after audit must be JSON/);
		await command.handler("run nothing", s.ctx);
		assert.match(s.notes.at(-1) ?? "", /No saved swarm nothing in /);
		await command.handler('run audit {"files": ["a.ts", "b.ts"]}', s.ctx);
		assert.match((s.cards.at(-1) ?? "").replace(/\s+/g, " "), new RegExp(`Script saved script ${join(s.dir, "swarms", "audit.js").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
		assert.match(s.notes.at(-1) ?? "", /Swarm audit-[0-9a-f]{4} started/);
		await until(() => s.workers().length === 2, "two workers");
		for (const record of s.workers()) s.h.lastCall(record.name).finish(`ok ${record.task}`);
		await until(() => s.delivered.length === 1, "the report");
		assert.match(s.delivered[0]?.kind === "swarm" ? s.delivered[0].text : "", /ok Audit b\.ts/);
	} finally { await s.cleanup(); }
});

test("/swarm run reads the command's own project and trust: a project script runs only when Pi trusts it", async () => {
	const s = setup();
	try {
		s.swarm.attach(s.ctx as never);
		const repo = join(s.dir, "repo");
		mkdirSync(join(repo, ".pi", "swarms"), { recursive: true });
		writeFileSync(join(repo, ".pi", "swarms", "proj.js"), 'return await agent("from the project")');
		const command = s.commands.get("swarm");
		await command?.handler("run proj", { ...s.ctx, cwd: repo, isProjectTrusted: () => false });
		assert.match(s.notes.at(-1) ?? "", /No saved swarm proj in .*loads only in a trusted project/);
		await command?.handler("run proj", { ...s.ctx, cwd: repo, isProjectTrusted: () => true });
		assert.match((s.cards.at(-1) ?? "").replace(/\s+/g, " "), /Script project script .*proj\.js/);
		await until(() => s.workers().length === 1, "the project's worker");
	} finally { await s.cleanup(); }
});
