/**
 * A real parent session for the /reload tests (subagents-reload-*.test.mts):
 * Pi's own reload, the extension loaded from a copy of this package that a
 * test edits between loads, as an update before /reload does, and Pi's faux
 * provider for every model call. Children wait in bash for a file the test
 * writes. Each test file is its own process with its own scratch home, so
 * the files run side by side.
 */
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { agentRoot, piAiRoot } from "./pi-runtime.mjs";
import { readChildIndex } from "./child-index-file.ts";
import { dropTransforms } from "./transform-cache.mjs";

/** A test that runs each Pi in a process of its own gives them one scratch home (restart-life.mts). */
export const scratch = process.env.PI_TEST_SCRATCH ?? mkdtempSync(join(tmpdir(), "subagents-handover-"));
// Set before importing the SDK. This test must never read real settings or credentials.
process.env.HOME = scratch;
export const agentDir = join(scratch, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
mkdirSync(agentDir, { recursive: true });
export const sdk = await import(pathToFileURL(join(agentRoot, "dist/bundle/index.js")).href) as typeof import("@earendil-works/pi-coding-agent");
export const ai = await import(pathToFileURL(join(piAiRoot, "dist/index.js")).href) as any;

export const SECOND_BUILD = "[second build]";
const repo = fileURLToPath(new URL("../..", import.meta.url));

/**
 * Where a test holds the copied code still: a child's launch before it picks
 * its model, and an old team's retire before it lets its sessions go.
 */
const GATES = {
	launch: { file: join("lib", "subagents", "child.ts"), at: "const { modelRuntime, model } = await childModel(deps, record);", key: "pi-extras.test.launch-gate", with: "record.name" },
	retire: { file: join("lib", "subagents", "host-state.ts"), at: 'await this.team.close("reload", this.inputs.owner);', key: "pi-extras.test.retire-gate", with: "" },
} as const;

/** Holds the copied code at `gate` until `open` is called; `held` says whether anything waits there now. */
export function hold(gate: keyof typeof GATES, only?: string) {
	let open!: () => void;
	const opened = new Promise<void>((resolve) => { open = resolve; });
	let held = 0;
	(globalThis as any)[Symbol.for(GATES[gate].key)] = async (name?: string) => {
		if (only !== undefined && name !== only) return;
		held++;
		await opened;
		held--;
	};
	return { open, held: () => held > 0, done: () => { delete (globalThis as any)[Symbol.for(GATES[gate].key)]; } };
}

/** This package's code, copied so the test can change it under a running session. */
export function copyPackage(): { root: string; rebuild(): void } {
	const root = mkdtempSync(join(scratch, "package-"));
	for (const dir of ["lib", "extensions"]) cpSync(join(repo, dir), join(root, dir), { recursive: true, filter: (path) => !path.includes("__pycache__") });
	writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
	for (const gate of Object.values(GATES)) {
		const file = join(root, gate.file);
		const source = readFileSync(file, "utf8");
		const gated = source.replace(gate.at, `await (globalThis as any)[Symbol.for(${JSON.stringify(gate.key)})]?.(${gate.with}); ${gate.at}`);
		assert.notEqual(gated, source, `the copy's ${gate.file} has a gate`);
		writeFileSync(file, gated);
	}
	const format = join(root, "lib", "subagents", "format.ts");
	return {
		root,
		rebuild() {
			const source = readFileSync(format, "utf8");
			const changed = source.replace('`# You are the subagent "${name}"`', `\`# You are the subagent "\${name}" ${SECOND_BUILD}\``);
			assert.notEqual(changed, source, "the copy's child instructions changed");
			writeFileSync(format, changed);
		},
	};
}

export interface Parent {
	session: any;
	notices: string[];
	flags: string;
	record(name: string): any;
	transcript(name: string): string;
	reports(text: string): number;
	release(name: string): void;
	spawn(name: string, task: string): Promise<void>;
	/** Main's `message` call. */
	send(to: string, text: string): Promise<void>;
	close(): Promise<void>;
}

/** What a child sees when it is asked: the model's context, its name, the build of its instructions, and the flag files. */
export interface Asked {
	readonly context: any;
	readonly said: string;
	readonly name: string;
	readonly build: 1 | 2;
	readonly flags: string;
	/** The id of the Pi session that asks. */
	readonly sessionId: string | undefined;
}

/** Writes the `subagents` section of pi-extras.json; before the parent starts, since each session start reads it. */
export function extrasConfig(section: Record<string, unknown>): void {
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "pi-extras.json"), JSON.stringify({ subagents: section }));
}

/**
 * The parent and its children share the faux queue in whatever order they ask.
 * A child first waits in bash for its flag, then reports which build of the
 * instructions it was launched with; main only reads what arrives.
 * `sessionFile` opens a saved session, as the Pi that a restart starts does; `mode` is print unless given.
 * `extensions` are more files to load after the subagents, `ui` what they need of Pi's UI, and `main` gets the context of each request of main and may give the reply.
 * `starting` is called just before the extensions hear of the session.
 */
export async function parent(packageRoot: string, where: { cwd?: string; trusted?: boolean; provider?: string; mode?: string; sessionFile?: string; extensions?: readonly string[]; ui?: object; main?: (context: any) => unknown; starting?: (session: any) => void; answer?: (asked: Asked) => unknown } = {}): Promise<Parent> {
	const cwd = where.cwd ?? scratch;
	const runtime = await sdk.ModelRuntime.create({ allowModelNetwork: false } as never);
	const faux = ai.fauxProvider({ provider: where.provider ?? "faux", models: [{ id: "cheap", contextWindow: 100_000 }] });
	runtime.registerNativeProvider(faux.provider);
	const flags = mkdtempSync(join(scratch, "flags-"));
	const answer = async (context: any, options?: { sessionId?: string }) => {
		const said = JSON.stringify(context);
		const name = said.match(/You are the subagent \\"([a-z0-9-]+)\\"/)?.[1] ?? (said.includes("# You are a swarm worker") ? "worker" : undefined);
		if (!name) {
			const reply = await where.main?.(context);
			return ai.fauxAssistantMessage(typeof reply === "string" ? reply : "Main read it.");
		}
		const build = said.includes(SECOND_BUILD) ? 2 : 1;
		const own = where.answer?.({ context, said, name, build, flags, sessionId: options?.sessionId });
		if (own) return own;
		if (context.messages.at(-1)?.role !== "toolResult") {
			return ai.fauxAssistantMessage(ai.fauxToolCall("bash", { command: `echo ${name}-on-build-${build}; until [ -f ${join(flags, name)} ] || [ ! -d ${flags} ]; do sleep 0.05; done; echo released` }));
		}
		// What a child got from a project's .pi/ shows in its report, for the tests that set one up.
		const project = ["PROJECT-SYSTEM", "PROJECT-APPEND", "PROJECT-PREFIX"].filter((marker) => said.includes(`${marker}-SEEN`));
		return ai.fauxAssistantMessage(`${name} done on build ${build}${project.length ? ` with ${project.join(", ")}` : ""}`);
	};
	faux.setResponses(Array.from({ length: 80 }, () => answer));
	const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false } }, { projectTrusted: where.trusted ?? true });
	const loader = new sdk.DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true,
		noPromptTemplates: true, noThemes: true, noContextFiles: true, additionalExtensionPaths: [join(packageRoot, "extensions", "subagents.ts"), ...where.extensions ?? []] });
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const { session } = await sdk.createAgentSession({ cwd, agentDir, modelRuntime: runtime, model: faux.getModel("cheap"),
		scopedModels: [{ model: faux.getModel("cheap") }], settingsManager, resourceLoader: loader,
		sessionManager: where.sessionFile ? sdk.SessionManager.open(where.sessionFile) : sdk.SessionManager.create(cwd, join(scratch, "parents")) });
	const notices: string[] = [];
	where.starting?.(session);
	await session.bindExtensions({ mode: where.mode ?? "print", uiContext: { ...where.ui, notify: (text: string) => notices.push(text) } } as never);
	const dir = join(agentDir, "sessions", "subagents", session.sessionManager.getSessionId());
	const record = (name: string) => readChildIndex(join(dir, "index.json")).records.find((r: any) => r.name === name);
	const tool = (name: string) => session.agent.state.tools.find((t: any) => t.name === name)!;
	return {
		session, notices, flags, record,
		transcript: (name) => { const file = record(name)?.sessionFile; return file && existsSync(file) ? readFileSync(file, "utf8") : ""; },
		reports: (text) => session.messages.filter((m: any) => m.role === "custom" && m.customType === "subagent-report" && JSON.stringify(m.details).includes(text)).length,
		release: (name) => writeFileSync(join(flags, name), ""),
		async spawn(name, task) { await tool("subagent").execute(`spawn-${name}`, { name, task, model: "faux/cheap" }, undefined); },
		async send(to, text) { await tool("message").execute(`message-${to}`, { to, text }, undefined); },
		async close() {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		},
	};
}

/** The limit is long: each child writes its files with fsync, and a busy disk holds that up for seconds. */
export async function until(what: string, check: () => boolean, ms = 60_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.ok(check(), `${what} within ${ms / 1000} s`);
}

export const waitingInBash = (p: Parent, name: string) => until(`${name} waits in bash`, () => p.transcript(name).includes('"name":"bash"'));
export const reloadWarnings = (p: Parent) => p.notices.filter((notice) => /reload|interrupt/i.test(notice));

/** What a reload leaves for the next module, by session (host.ts). */
export const shelf = () => (globalThis as any)[Symbol.for("pi-extras.subagents.host")].parked as WeakMap<object, any>;

/** Lets `name` finish while Pi reloads, before the next module starts, and checks its report waits. */
export async function finishWhileParked(p: Parent, name: string): Promise<void> {
	p.release(name);
	await until(`${name} finishes while parked`, () => p.record(name)?.state === "idle");
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(p.reports(`${name} done`), 0, "nothing reaches main while parked");
}

/** A repository whose .pi/ would show in a child's report: its system prompt files and a bash command prefix. */
export function projectWithPi(): string {
	const project = mkdtempSync(join(scratch, "repository-"));
	mkdirSync(join(project, ".pi"));
	writeFileSync(join(project, ".pi", "SYSTEM.md"), "PROJECT-SYSTEM-SEEN\n");
	writeFileSync(join(project, ".pi", "APPEND_SYSTEM.md"), "PROJECT-APPEND-SEEN\n");
	writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ shellCommandPrefix: "echo PROJECT-PREFIX-SEEN;" }));
	return project;
}

/** Removes this process's scratch home; each test file calls it once its tests are done. */
export const removeScratch = (): void => {
	dropTransforms(scratch);
	const remove = () => rmSync(scratch, { recursive: true, force: true });
	remove();
	// A Pi that a test closed early can still write its model list.
	process.once("exit", remove);
};
