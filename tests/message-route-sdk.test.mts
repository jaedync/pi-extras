/** One `message` tool in a real session with a second extension that takes messages: for main, and for a subagent on its own bus. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { agentRoot, piAiRoot } from "./support/pi-runtime.mjs";

const scratch = mkdtempSync(join(tmpdir(), "message-route-sdk-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
// Set before importing the SDK. This test must never read real settings or credentials.
process.env.HOME = scratch;
const agentDir = join(scratch, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
mkdirSync(agentDir, { recursive: true });
const sdk = await import(pathToFileURL(join(agentRoot, "dist/bundle/index.js")).href) as typeof import("@earendil-works/pi-coding-agent");
const ai = await import(pathToFileURL(join(piAiRoot, "dist/index.js")).href) as any;

const SUBAGENTS = fileURLToPath(new URL("../extensions/subagents.ts", import.meta.url));
const OTHER = fileURLToPath(new URL("./fixtures/message-route-extension.mjs", import.meta.url));
const log = ((globalThis as any).__messageRoute = [] as any[]);

for (const [order, paths] of Object.entries({ "loaded first": [SUBAGENTS, OTHER], "loaded last": [OTHER, SUBAGENTS] })) {
	test(`main and a subagent reach a name of another extension with one tool, Subagents ${order}`, { timeout: 20_000 }, async () => {
		log.length = 0;
		const runtime = await sdk.ModelRuntime.create({ allowModelNetwork: false } as never);
		const faux = ai.fauxProvider({ provider: "faux", models: [{ id: "cheap", contextWindow: 100_000 }] });
		runtime.registerNativeProvider(faux.provider);
		const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false } });
		const loader = new sdk.DefaultResourceLoader({ cwd: scratch, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, additionalExtensionPaths: paths });
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		const { session } = await sdk.createAgentSession({ cwd: scratch, agentDir, modelRuntime: runtime, model: faux.getModel("cheap"), resourceLoader: loader, settingsManager, sessionManager: sdk.SessionManager.inMemory(scratch) });
		const answer = (context: any) => {
			if (context.messages.at(-1)?.role === "toolResult") return ai.fauxAssistantMessage(`Heard: ${context.messages.at(-1).content[0].text}`);
			return ai.fauxAssistantMessage(ai.fauxToolCall("message", { to: "mira", text: "from the child" }));
		};
		faux.setResponses([answer, answer]);
		try {
			await session.bindExtensions({ mode: "tui", onError: (error: unknown) => { throw error; } } as never);
			assert.deepEqual(log, [{ host: "pi-extras" }]);
			const tools = () => session.agent.state.tools.filter((tool: any) => tool.name === "message") as any[];
			assert.equal(tools().length, 1);
			assert.match(tools()[0].description, /another session/);
			const sent = await tools()[0].execute("m-1", { to: ["mira"], text: "from main" }, undefined);
			assert.equal(sent.content[0].text, "Sent to mira.");
			assert.deepEqual(log.at(-1), { mode: "tui", to: "mira", text: "from main", extra: ["main", "all"] });
			const spawn = session.agent.state.tools.find((tool: any) => tool.name === "subagent") as any;
			const report = await spawn.execute("s-1", { name: "scout", task: "Tell mira", model: "faux/cheap", wait: true }, undefined);
			assert.match(report.content[0].text, /Heard: Sent to mira\./);
			assert.deepEqual(log.slice(2), [{ host: "pi-extras" }, { mode: "print", to: "mira", text: "from the child", extra: ["main", "all", "scout"] }], "the child's own copy sent it, not main's");
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
	});
}
