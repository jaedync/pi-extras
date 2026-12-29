import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CODEX_CANDIDATES, clientPath, locateBinaries, type Signature } from "../lib/computer-use/binaries.ts";
import { jobPlist, JOB_LABEL_PREFIX, spawnGuiJob, staleLabels, sweepStaleJobs } from "../lib/computer-use/gui-job.ts";

const posix = { skip: process.platform === "win32" };

/** A temporary folder that is the system's one until the test ends. */
function ownTmp(t: TestContext): string {
	const before = process.env.TMPDIR;
	const dir = mkdtempSync(join(tmpdir(), "computer-use-"));
	process.env.TMPDIR = dir;
	t.after(() => {
		if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

/** Puts `replace` in place of a function of node:fs until the test ends. */
function replaceFs(t: TestContext, replace: Partial<Record<"lstatSync" | "mkdtempSync", unknown>>): void {
	const real = { lstatSync: fs.lstatSync, mkdtempSync: fs.mkdtempSync };
	Object.assign(fs, replace);
	syncBuiltinESMExports();
	t.after(() => { Object.assign(fs, real); syncBuiltinESMExports(); });
}

/** No process has it, so the sweep takes its run folders for left behind; other processes count as live. */
const GONE_PID = 999_999_999;
const alive = (pid: number) => pid !== GONE_PID;

test("the sweep removes the run folders of a Pi that is gone, and nothing else with such a name", posix, async (t) => {
	const tmp = ownTmp(t);
	const target = join(tmp, "someone's files");
	mkdirSync(target);
	writeFileSync(join(target, "keep"), "x");
	const name = (rest: string) => `pi-extras-computer-use-${rest}`;
	mkdirSync(join(tmp, name(`${GONE_PID}-gone`)));
	mkdirSync(join(tmp, name(`${process.pid}-live`)));
	mkdirSync(join(tmp, name(`${GONE_PID}-another-users`)));
	symlinkSync(target, join(tmp, name(`${GONE_PID}-link`)));
	writeFileSync(join(tmp, name(`${GONE_PID}-file`)), "x");
	const real = fs.lstatSync;
	replaceFs(t, { lstatSync: (path: string, options?: fs.StatSyncOptions) => {
		const stat = real(path, options);
		return String(path).endsWith("another-users") && stat ? Object.assign(stat, { uid: Number(stat.uid) + 1 }) : stat;
	} });
	await sweepStaleJobs(alive);
	assert.deepEqual(readdirSync(tmp).sort(), ["someone's files", name(`${GONE_PID}-another-users`), name(`${GONE_PID}-file`), name(`${GONE_PID}-link`), name(`${process.pid}-live`)].sort());
	assert.deepEqual(readdirSync(target), ["keep"]);
});

test("a job does not start in a run folder that is a link or another user's", posix, async (t) => {
	const tmp = ownTmp(t);
	const target = join(tmp, "target");
	const link = join(tmp, "link");
	mkdirSync(target);
	symlinkSync(target, link);
	replaceFs(t, { mkdtempSync: () => link });
	await assert.rejects(spawnGuiJob("/usr/bin/false", [], {}), /not a private folder/);
	assert.deepEqual(readdirSync(target), []);
	const real = fs.lstatSync;
	replaceFs(t, { mkdtempSync: () => target, lstatSync: (path: string, options?: fs.StatSyncOptions) => {
		const stat = real(path, options);
		return stat && Object.assign(stat, { uid: Number(stat.uid) + 1 });
	} });
	await assert.rejects(spawnGuiJob("/usr/bin/false", [], {}), /not a private folder/);
	assert.deepEqual(readdirSync(target), []);
});

const HOME = "/Users/someone";
const OPENAI = "2DC432GLL2";
const signed = (identifier: string, teamId = OPENAI): Signature => ({ valid: true, identifier, teamId });

function locate(signatures: Record<string, Signature>, present = Object.keys(signatures)) {
	return locateBinaries(HOME, { exists: (path) => present.includes(path), read: (path) => signatures[path], realpath: (path) => path });
}

test("finds the signed codex helper and Computer Use client", () => {
	const found = locate({ [CODEX_CANDIDATES[0]]: signed("codex"), [clientPath(HOME)]: signed("com.openai.sky.CUAService.cli") });
	assert.deepEqual(found, { ok: true, codex: CODEX_CANDIDATES[0], client: clientPath(HOME) });
});

test("finds the signed codex helper across both legacy and codex-cli app bundle layouts", () => {
	const chatGptNew = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
	const chatGptLegacy = "/Applications/ChatGPT.app/Contents/Resources/codex";
	const codexAppNew = "/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
	const codexAppLegacy = "/Applications/Codex.app/Contents/Resources/codex";
	const client = { [clientPath(HOME)]: signed("com.openai.sky.CUAService.cli") };

	for (const path of [chatGptNew, chatGptLegacy, codexAppNew, codexAppLegacy]) {
		const found = locate({ [path]: signed("codex"), ...client });
		assert.deepEqual(found, { ok: true, codex: path, client: clientPath(HOME) }, path);
	}
	const both = locate({ [chatGptNew]: signed("codex"), [chatGptLegacy]: signed("codex"), ...client });
	assert.deepEqual(both, { ok: true, codex: chatGptNew, client: clientPath(HOME) });
});

test("explains what is missing before anything runs", () => {
	const noChatGpt = locate({ [clientPath(HOME)]: signed("com.openai.sky.CUAService.cli") });
	assert.equal(noChatGpt.ok, false);
	assert.match(noChatGpt.ok ? "" : noChatGpt.problem, /ChatGPT app/);

	const noClient = locate({ [CODEX_CANDIDATES[0]]: signed("codex") });
	assert.match(noClient.ok ? "" : noClient.problem, /Computer Use/);
});

test("refuses binaries that are not OpenAI's, or a codex Computer Use would not accept", () => {
	const client = { [clientPath(HOME)]: signed("com.openai.sky.CUAService.cli") };
	for (const codex of [signed("codex", "SOMEONEELSE"), { valid: false, identifier: "codex", teamId: OPENAI }, signed("com.example.codex")]) {
		const found = locate({ [CODEX_CANDIDATES[0]]: codex, ...client });
		assert.equal(found.ok, false, JSON.stringify(codex));
		assert.match(found.ok ? "" : found.problem, /not signed by OpenAI|not the codex helper/);
	}
	const tamperedClient = locate({ [CODEX_CANDIDATES[0]]: signed("codex"), [clientPath(HOME)]: signed("x", "SOMEONEELSE") });
	assert.equal(tamperedClient.ok, false);
});

test("the job plist runs the command in the GUI session, wired to the run directory's pipes", () => {
	const plist = jobPlist({ label: `${JOB_LABEL_PREFIX}1.ab`, command: "/Applications/ChatGPT.app/Contents/Resources/codex", args: ["sandbox", "a&b"], env: { PATH: "/usr/bin" }, runDir: "/tmp/run" });
	assert.match(plist, /<string>\/Applications\/ChatGPT\.app\/Contents\/Resources\/codex<\/string><string>sandbox<\/string><string>a&amp;b<\/string>/);
	assert.match(plist, /<key>StandardInPath<\/key><string>\/tmp\/run\/stdin<\/string>/);
	assert.match(plist, /<key>ProcessType<\/key><string>Interactive<\/string>/);
	assert.doesNotMatch(plist, /KeepAlive/);
});

test("only jobs whose Pi process is gone count as stale", () => {
	const listing = [
		"PID\tStatus\tLabel",
		`-\t0\t${JOB_LABEL_PREFIX}111.aaaa`,
		`42\t0\t${JOB_LABEL_PREFIX}222.bbbb`,
		"-\t0\tcom.pi-extras.voice.capture.111.1",
		`-\t0\t${JOB_LABEL_PREFIX}notapid.cccc`,
	].join("\n");
	assert.deepEqual(staleLabels(listing, (pid) => pid === 222), [`${JOB_LABEL_PREFIX}111.aaaa`]);
});
