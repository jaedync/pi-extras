/** A child with `subagents.codemode` gets Pi's codemode tool in a real SDK session; its scripts' calls pass the child's guards. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { agentRoot, piAiRoot } from "./support/pi-runtime.mjs";

const scratch = mkdtempSync(join(tmpdir(), "subagents-codemode-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
// Set before importing the SDK. This test must never read real settings or credentials.
process.env.HOME = scratch;
const agentDir = join(scratch, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
mkdirSync(agentDir, { recursive: true });
const sdk = await import(pathToFileURL(join(agentRoot, "dist/bundle/index.js")).href) as typeof import("@earendil-works/pi-coding-agent");
const ai = await import(pathToFileURL(join(piAiRoot, "dist/index.js")).href) as any;
const { createLauncher } = await import("../lib/subagents/child.ts");
const { Team } = await import("../lib/subagents/team.ts");
const { NO_USAGE } = await import("../lib/subagents/types.ts");

type Mode = "off" | "on" | "only";

const lastToolResult = (context: any): string => {
	const result = [...context.messages].reverse().find((message: any) => message.role === "toolResult");
	return result?.content?.map((part: any) => part.text ?? "").join("") ?? "";
};
/** The tools the child's system prompt declares: Pi leaves hidden declarations out of its tool list. */
const declared = (messages: readonly any[]): string[] => {
	const system = messages.find((message) => message.role === "system");
	return [...String(system?.sections?.tools ?? "").matchAll(/^- ([A-Za-z0-9_-]+):/gm)].map((match) => match[1]!).sort();
};

async function setup(cwd: string, mode: Mode | undefined, tools: string[] = ["bash", "write"]) {
	const runtime = await sdk.ModelRuntime.create({ allowModelNetwork: false } as never);
	const faux = ai.fauxProvider({ provider: "faux", models: [{ id: "cheap", contextWindow: 100_000 }] });
	runtime.registerNativeProvider(faux.provider);
	let team!: InstanceType<typeof Team>;
	team = new Team({
		maxConcurrent: 2, maxDepth: 2, replyTimeoutMs: 5_000, cwd,
		deliverToMain: () => undefined,
		launcher: createLauncher({
			sdk: sdk as never, agentDir, cwd, sessionDir: null,
			modelRuntime: async () => runtime,
			toolsFor: () => ({ tools, customTools: [] }),
			instructions: () => "",
			claimEdit: (name) => team.claimEdit(name),
			...(mode === undefined ? {} : { codemode: () => mode }),
		}),
	});
	return { team, faux };
}

const spawn = (team: InstanceType<typeof Team>, name: string) =>
	team.spawn({ name, task: "Work", parent: "main", model: "faux/cheap", readOnly: false, fork: false, blocking: false });

async function toolsOf(mode: Mode | undefined): Promise<string[]> {
	const { team, faux } = await setup(mkdtempSync(join(scratch, "tools-")), mode);
	faux.setResponses([ai.fauxAssistantMessage("Done.")]);
	assert.ok(spawn(team, "probe").ok);
	const done = await team.whenDone("probe");
	assert.equal(done.state, "idle", done.error);
	const seen = declared(team.messages("probe"));
	await team.close();
	return seen;
}

test("a child gets no codemode unless the launcher's codemode says on or only", { timeout: 30_000 }, async () => {
	assert.deepEqual(await toolsOf(undefined), ["bash", "write"]);
	assert.deepEqual(await toolsOf("off"), ["bash", "write"]);
	assert.deepEqual(await toolsOf("on"), ["bash", "codemode", "write"]);
	assert.deepEqual(await toolsOf("only"), ["codemode"]);
});

test("a codemode-only child's script runs its tools, and its write passes the edit guard", { timeout: 30_000 }, async () => {
	const cwd = mkdtempSync(join(scratch, "script-"));
	const { team, faux } = await setup(cwd, "only");
	const results: string[] = [];
	faux.setResponses([
		ai.fauxAssistantMessage(ai.fauxToolCall("codemode", { code: [
			"const made = await tools.bash({ command: \"echo from-bash > made.txt && echo ran\" });",
			"const wrote = await tools.write({ path: \"notes.txt\", content: \"mine\" });",
			"return [made.output.trim(), String(wrote)].join(\" | \");",
		].join("\n") })),
		(context: any) => { results.push(lastToolResult(context)); return ai.fauxAssistantMessage("Done."); },
	]);
	assert.ok(spawn(team, "scripter").ok);
	const done = await team.whenDone("scripter");
	assert.equal(done.state, "idle", done.error);
	assert.match(results[0] ?? "", /Script completed[\s\S]*ran \| Successfully wrote/);
	assert.equal(readFileSync(join(cwd, "made.txt"), "utf8"), "from-bash\n");
	assert.equal(readFileSync(join(cwd, "notes.txt"), "utf8"), "mine");
	await team.close();
});

const holder = { name: "holder", parent: "main", depth: 1, task: "Edit", model: "faux/cheap", readOnly: false, fork: false, blocking: false,
	state: "running" as const, createdAt: 1, activity: null, toolCalls: 0, usage: NO_USAGE, runs: 1 };

test("a script's write is blocked, not run, while another child holds the checkout", { timeout: 30_000 }, async () => {
	const cwd = mkdtempSync(join(scratch, "locked-"));
	const { team, faux } = await setup(cwd, "only");
	team.restore([holder]);
	assert.equal(team.claimEdit("holder"), undefined);
	const results: string[] = [];
	faux.setResponses([
		ai.fauxAssistantMessage(ai.fauxToolCall("codemode", { code: "await tools.write({ path: \"notes.txt\", content: \"mine\" });\nreturn \"wrote\";" })),
		(context: any) => { results.push(lastToolResult(context)); return ai.fauxAssistantMessage("Done."); },
	]);
	assert.ok(spawn(team, "writer").ok);
	const done = await team.whenDone("writer");
	assert.equal(done.state, "idle", done.error);
	assert.match(results[0] ?? "", /Script failed[\s\S]*holder is editing files outside git/);
	assert.equal(existsSync(join(cwd, "notes.txt")), false, "the blocked call never ran");
	await team.close();
});

test("a script reaches only the child's own tools: a child without write cannot write from a script", { timeout: 30_000 }, async () => {
	const cwd = mkdtempSync(join(scratch, "readonly-"));
	const { team, faux } = await setup(cwd, "only", ["read"]);
	const results: string[] = [];
	faux.setResponses([
		ai.fauxAssistantMessage(ai.fauxToolCall("codemode", { code: "await tools.write({ path: \"notes.txt\", content: \"mine\" });\nreturn \"wrote\";" })),
		(context: any) => { results.push(lastToolResult(context)); return ai.fauxAssistantMessage("Done."); },
	]);
	assert.ok(spawn(team, "reader").ok);
	const done = await team.whenDone("reader");
	assert.equal(done.state, "idle", done.error);
	assert.match(results[0] ?? "", /Script failed[\s\S]*tools\.write does not exist\. Available: read\./);
	assert.equal(existsSync(join(cwd, "notes.txt")), false);
	await team.close();
});
