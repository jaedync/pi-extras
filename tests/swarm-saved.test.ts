/**
 * Saved swarms (M3): "s" in the view saves a run's script to the person's
 * folder, never through a symlink; a trusted project's scripts load too;
 * /swarm run <name> [args as JSON] starts one at once.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { MAX_SCRIPT_CHARS } from "../lib/swarm/script.ts";
import { join } from "node:path";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { Sheet, type SheetTheme } from "../lib/band/sheet.ts";
import type { AutocompleteItem, AutocompleteProvider } from "@earendil-works/pi-tui";
import { withSavedSwarms } from "../lib/swarm/commands.ts";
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

test("/swarm run <name> [args as JSON] starts a saved script, and refuses bad JSON or an unknown name", async () => {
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
		const file = join(s.dir, "swarms", "audit.js");
		assert.ok((s.plans().at(-1) ?? "").includes(`Script: saved script ${file}\nArgs: {"files":["a.ts","b.ts"]}`), s.plans().at(-1));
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
		assert.match(s.plans().at(-1) ?? "", /Script: project script .*proj\.js/);
		await until(() => s.workers().length === 1, "the project's worker");
	} finally { await s.cleanup(); }
});

/** Pi's own "/" list, as a stub: two commands, and a file list after @. */
function baseProvider(): AutocompleteProvider {
	const commands: AutocompleteItem[] = [{ value: "swarm", label: "swarm" }, { value: "settings", label: "settings" }];
	return {
		getSuggestions: async (lines, line, col) => {
			const text = (lines[line] ?? "").slice(0, col);
			if (text.startsWith("@")) return { items: [{ value: "@a.ts", label: "a.ts" }], prefix: text };
			if (!/^\/\S*$/.test(text)) return null;
			const items = commands.filter((item) => item.value.startsWith(text.slice(1)));
			return items.length ? { items, prefix: text } : null;
		},
		applyCompletion: (_lines, line, col, item, prefix) => ({ lines: [`/${item.value} `], cursorLine: line, cursorCol: item.value.length + 2 + col - prefix.length }),
	};
}

test('saved names appear in the "/" list as /swarm run <name>; a project\'s only when Pi trusts it', async () => {
	const { dir, done } = folder();
	try {
		const agentDir = join(dir, "agent");
		const repo = join(dir, "repo");
		mkdirSync(join(agentDir, "swarms"), { recursive: true });
		mkdirSync(join(repo, ".pi", "swarms"), { recursive: true });
		writeFileSync(join(agentDir, "swarms", "audit.js"), "return 1");
		writeFileSync(join(repo, ".pi", "swarms", "proj.js"), "return 2");
		let trusted = false;
		const provider = withSavedSwarms(baseProvider(), () => ({ agentDir, cwd: repo, trusted }));
		const ask = async (text: string) => (await provider.getSuggestions([text], 0, text.length, { signal: new AbortController().signal }))?.items.map((item) => item.value) ?? null;
		assert.deepEqual(await ask("/"), ["swarm", "settings", "swarm run audit"]);
		assert.deepEqual(await ask("/au"), ["swarm run audit"]);
		assert.deepEqual(await ask("/proj"), null);
		trusted = true;
		assert.deepEqual(await ask("/s"), ["swarm", "settings", "swarm run audit", "swarm run proj"]);
		assert.deepEqual(await ask("/swarm stop"), null, "after a space, the command's own completions answer");
		assert.deepEqual(await ask("@a"), ["@a.ts"]);
		const twice = withSavedSwarms(provider, () => ({ agentDir, cwd: repo, trusted }));
		const again = await twice.getSuggestions(["/au"], 0, 3, { signal: new AbortController().signal });
		assert.deepEqual(again?.items.map((item) => item.value), ["swarm run audit"], "a second wrapper adds no copies");
		const item = again?.items[0];
		assert.ok(item);
		assert.deepEqual(twice.applyCompletion(["/au"], 0, 3, item, "/au").lines, ["/swarm run audit "]);
	} finally { done(); }
});

test("the extension adds the saved-name list to the editor once for each terminal", () => {
	const s = setup();
	try {
		const added: Array<(base: AutocompleteProvider) => AutocompleteProvider> = [];
		const ctx = { ...s.ctx, ui: { ...s.ctx.ui, addAutocompleteProvider: (factory: (base: AutocompleteProvider) => AutocompleteProvider) => added.push(factory) } };
		s.swarm.attach(ctx as never);
		s.swarm.attach(ctx as never);
		assert.equal(added.length, 1);
		s.swarm.attach({ ...ctx, ui: { ...ctx.ui } } as never);
		assert.equal(added.length, 2, "a new terminal context after a session switch gets it again");
		s.swarm.attach(s.ctx as never);
	} finally { void s.cleanup(); }
});

test("a saved script is read only as a regular file under the size limit: a FIFO or a device is refused at once (review M3 round 1, L2)", () => {
	const { dir, done } = folder();
	try {
		const swarms = join(dir, "swarms");
		mkdirSync(swarms, { recursive: true });
		symlinkSync("/dev/zero", join(swarms, "zero.js"));
		assert.match(readSaved({ agentDir: dir }, "zero").ok ? "" : (readSaved({ agentDir: dir }, "zero") as { error: string }).error, /is not a regular file/);
		if (spawnSync("mkfifo", [join(swarms, "pipe.js")]).status === 0) {
			const read = readSaved({ agentDir: dir }, "pipe");
			assert.match(read.ok ? "" : read.error, /is not a regular file/);
		}
		writeFileSync(join(swarms, "big.js"), "x".repeat(MAX_SCRIPT_CHARS * 4 + 1));
		const big = readSaved({ agentDir: dir }, "big");
		assert.match(big.ok ? "" : big.error, /larger than/);
		writeFileSync(join(swarms, "fine.js"), "return 1");
		symlinkSync(join(swarms, "fine.js"), join(swarms, "linked.js"));
		assert.deepEqual([readSaved({ agentDir: dir }, "fine").ok, readSaved({ agentDir: dir }, "linked").ok], [true, true], "a link to a regular file is the person's own choice");
	} finally { done(); }
});
