/**
 * In a real SDK session, a child with any web tool has the host guard, also
 * when it does not have pull_link, and gets no tool with it. A child without
 * the user's logins reads GitHub without the user's token.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { agentRoot, piAiRoot } from "./support/pi-runtime.mjs";

const scratch = mkdtempSync(join(tmpdir(), "subagents-web-guard-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
// Set before importing the SDK. This test must never read real settings or credentials.
process.env.HOME = scratch;
const agentDir = join(scratch, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
const TOKEN = "canary-token-of-the-user";
process.env.GITHUB_TOKEN = TOKEN;
process.env.GH_TOKEN = TOKEN;
mkdirSync(agentDir, { recursive: true });
const sdk = await import(pathToFileURL(join(agentRoot, "dist/bundle/index.js")).href) as typeof import("@earendil-works/pi-coding-agent");
const ai = await import(pathToFileURL(join(piAiRoot, "dist/index.js")).href) as any;
const { createLauncher, WEB_TOOLS } = await import("../lib/subagents/child.ts");
const { Team } = await import("../lib/subagents/team.ts");
const { withSecrets } = await import("../lib/subagents/hidden.ts");

const LINK_CONTEXT = fileURLToPath(new URL("../extensions/link-context.ts", import.meta.url));
const HOST_GUARD = "<inline:subagent-host-guard>";
/** An extension of someone else's with a web tool, which only says what it was asked for. */
const webTool = (name: string): string => {
	const path = join(scratch, `${name}.js`);
	writeFileSync(path, `export default (pi) => pi.registerTool({ name: "${name}", label: "${name}", description: "Fetch", parameters: { type: "object", properties: { url: { type: "string" } } },
	execute: async (_id, params) => ({ content: [{ type: "text", text: "fetched " + params.url }], details: {} }) });`);
	return path;
};

interface Setup { tools: string[]; extensionPaths: string[]; codemode?: "only"; withoutLogins?: boolean; readOnlyShell?: boolean }

/** Runs one child whose model answers `replies` in turn; gives what each saw as the last tool result, and what the session has. */
async function runChild({ tools, extensionPaths, codemode, withoutLogins, readOnlyShell }: Setup, task: string, calls: readonly any[]) {
	const runtime = await sdk.ModelRuntime.create({ allowModelNetwork: false } as never);
	const faux = ai.fauxProvider({ provider: "faux", models: [{ id: "cheap", contextWindow: 100_000 }] });
	runtime.registerNativeProvider(faux.provider);
	const results: string[] = [];
	let session: any, extensions: any[] = [];
	const watching = { ...sdk, createAgentSession: async (options: any) => {
		const made = await sdk.createAgentSession(options);
		session = made.session;
		extensions = options.resourceLoader.getExtensions().extensions;
		return made;
	} };
	const team = new Team({
		maxConcurrent: 1, maxDepth: 1, replyTimeoutMs: 5_000, cwd: scratch, deliverToMain: () => undefined,
		launcher: createLauncher({
			sdk: watching as never, agentDir, cwd: scratch, sessionDir: null, modelRuntime: async () => runtime,
			toolsFor: () => ({ tools, customTools: [], extensionPaths }), instructions: () => "",
			...(codemode ? { codemode: () => codemode } : {}),
			...(withoutLogins ? { hidden: () => withSecrets(undefined, () => ({ dirs: [], files: [] })) } : {}),
		}),
	});
	const seen = (context: any): void => {
		const last = context.messages.at(-1);
		if (last?.role === "toolResult") results.push(last.content.map((part: any) => part.text ?? "").join(""));
	};
	faux.setResponses([...calls.map((call) => (context: any) => { seen(context); return ai.fauxAssistantMessage(call); }), (context: any) => { seen(context); return ai.fauxAssistantMessage("Done."); }]);
	assert.ok(team.spawn({ name: "reader", task, parent: "main", model: "faux/cheap", readOnly: readOnlyShell === true, ...(readOnlyShell ? { readOnlyShell } : {}), fork: false, blocking: false }).ok);
	const done = await team.whenDone("reader");
	assert.equal(done.state, "idle", done.error);
	const registered: string[] = session.getAllTools().map((tool: any) => tool.name);
	await team.close();
	return { results, registered, extensions: extensions.map((extension) => extension.path as string) };
}

const fetchCall = (name: string, url: string) => ai.fauxToolCall(name, { url });

test("a child with fetch_content and no pull_link is refused a host that nothing named, and gets no tool with the guard", { timeout: 30_000 }, async () => {
	const { results, registered } = await runChild({ tools: ["fetch_content"], extensionPaths: [webTool("fetch_content")] }, "Read https://named.example.org/a", [
		fetchCall("fetch_content", "https://made-up.example.net/x?leak=1"), fetchCall("fetch_content", "https://named.example.org/b"),
	]);
	assert.match(results[0] ?? "", /^refused: made-up\[\.\]example\[\.\]net/);
	assert.equal(results[1], "fetched https://named.example.org/b");
	assert.ok(registered.includes("fetch_content"));
	assert.ok(!registered.includes("pull_link"), registered.join(", "));
});

test("a script in a child's codemode passes the host guard too, and finds no pull_link", { timeout: 30_000 }, async () => {
	const { results } = await runChild({ tools: ["fetch_content"], extensionPaths: [webTool("fetch_content")], codemode: "only" }, "Read something", [ai.fauxToolCall("codemode", { code: [
		"const said = [];",
		"try { said.push(await tools.fetch_content({ url: \"https://made-up.example.net/x\" })); } catch (error) { said.push(String(error)); }",
		"try { said.push(await tools.pull_link({ url: \"https://made-up.example.net/x\" })); } catch (error) { said.push(\"no tool: \" + error); }",
		"return JSON.stringify(said);",
	].join("\n") })]);
	assert.match(results[0] ?? "", /refused: made-up[^]*no tool: /);
	assert.doesNotMatch(results[0] ?? "", /fetched/);
});

test("every web tool brings the host guard; a child without one goes without it", { timeout: 60_000 }, async () => {
	for (const name of WEB_TOOLS) {
		const { extensions } = await runChild({ tools: [name], extensionPaths: [webTool(name)] }, "Wait", []);
		assert.ok(extensions.includes(HOST_GUARD), `${name}: ${extensions.join(", ")}`);
	}
	const { extensions } = await runChild({ tools: ["read"], extensionPaths: [] }, "Wait", []);
	assert.ok(!extensions.includes(HOST_GUARD), extensions.join(", "));
});

test("the user's GitHub token stays with a child that keeps the user's logins", { timeout: 60_000 }, async () => {
	const sent: { url: string; method: string; login: string | null }[] = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (input: any, init: any = {}) => {
		const url = String(input?.url ?? input);
		sent.push({ url, method: init.method ?? "GET", login: new Headers(init.headers).get("authorization") });
		if (url.includes("/readme")) return new Response("# Hello", { headers: { "content-type": "text/plain" } });
		if (url.startsWith("https://api.github.com/")) return Response.json({ full_name: "o/r", description: "A tool", html_url: "https://github.com/o/r" });
		return new Response("");
	}) as typeof fetch;
	try {
		const read = async (child: Partial<Setup>) => {
			sent.length = 0;
			const { results } = await runChild({ tools: ["pull_link"], extensionPaths: [LINK_CONTEXT], ...child }, "Read https://github.com/o/r", [fetchCall("pull_link", "https://github.com/o/r")]);
			assert.match(results[0] ?? "", /A tool/);
			return { api: sent.filter(({ url }) => url.startsWith("https://api.github.com/")).map(({ login }) => login), looks: sent.filter(({ method }) => method === "HEAD").map(({ url }) => url) };
		};
		assert.deepEqual(await read({}), { api: [`Bearer ${TOKEN}`, `Bearer ${TOKEN}`], looks: [] }, "it works with the user's login");
		assert.deepEqual(await read({ withoutLogins: true }), { api: [null, null], looks: ["https://github.com/o/r"] }, "without the user's logins");
		assert.deepEqual((await read({ readOnlyShell: true })).api, [null, null], "a read-only shell");
	} finally { globalThis.fetch = original; }
});
