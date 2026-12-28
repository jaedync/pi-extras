/**
 * What a fetch tool's address may name for a subagent: no local file that is
 * hidden from it, in whatever form the address has, and for one without the
 * user's logins only GitHub pages that anyone can see.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { childView } from "../lib/subagents/child-view.ts";
import { readGuard } from "../lib/subagents/child.ts";
import { hiddenReason, type HiddenPaths, withReach, withSecrets } from "../lib/subagents/hidden.ts";
import { reachOf } from "../lib/subagents/reach.ts";
import type { AgentRecord } from "../lib/subagents/types.ts";

const TOOLS = ["fetch_content", "pull_link", "web_fetch"];

function place() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "subagents-fetch-")));
	const project = join(home, "dev", "proj");
	const sessions = join(home, "sessions");
	const key = join(home, ".ssh", "id_ed25519");
	for (const folder of [project, sessions, join(home, ".ssh")]) mkdirSync(folder, { recursive: true });
	const mine = join(sessions, "mine.jsonl"), other = join(sessions, "other.jsonl");
	for (const file of [key, mine, other, join(home, ".netrc"), join(project, "a.ts")]) writeFileSync(file, "x");
	symlinkSync(join(home, ".ssh"), join(project, "keys"));
	const plain: HiddenPaths = { dirs: [sessions], files: [], readable: (path) => path === mine };
	const secret = withSecrets(plain, () => ({ dirs: [join(home, ".ssh")], files: [join(home, ".netrc")] }));
	return { home, project, sessions, key, mine, other, plain, secret, done: () => rmSync(home, { recursive: true, force: true }) };
}

test("a fetch tool opens no hidden local file for an agent whose reads are not narrow, in any form of its address", () => {
	const p = place();
	try {
		const encoded = (text: string) => text.replace("/.ssh/", "/%2essh/");
		const twice = (text: string) => text.replace("/.ssh/", "/%252Essh/");
		const forms = [
			p.key, ` ${p.key}`, `\t${p.key}\n`, `<${p.key}>`, `${p.key}?raw=1`, `${p.key}#top`, encoded(p.key), twice(p.key), encodeURIComponent(p.key),
			`file://${p.key}`, `FILE://${p.key}`, ` File:${p.key}`, `file://localhost${p.key}`, `file://elsewhere${p.key}`, `file:/${p.key}`, `file:/${p.key.slice(1)}`, `file://${p.key.slice(1)}`,
			`file://${encoded(p.key)}`, `file://${twice(p.key)}`, `file://${p.key}?x#y`, `fi\nle://${p.key}`, `view-source:file://${p.key}`, `%66ile://${p.key}`, `file://${p.project}/%2e%2e/%2e%2e/.ssh/id_ed25519`, `file://${p.key.replaceAll("/", "\\")}`,
			"../../.ssh/id_ed25519", "./keys/id_ed25519", "keys/id_ed25519", " keys/id_ed25519", "keys%2Fid_ed25519", "%2e%2e/%2e%2e/.ssh/id_ed25519", "x/../keys/id_ed25519", "file:keys/id_ed25519",
			relative(process.cwd(), p.key),
			join(p.home, ".netrc"), "/proc/self/environ", "file:///proc/self/environ",
		];
		for (const tool of TOOLS) for (const url of forms) assert.match(hiddenReason(p.secret, tool, { url }, p.project) ?? "", /is hidden from you/, `${tool} ${JSON.stringify(url)}`);
	} finally { p.done(); }
});

test("each address of a call counts, also in a list written as text", () => {
	const p = place();
	try {
		for (const urls of [["https://example.com", `file://${p.key}`], `file://${p.key}`, JSON.stringify(["https://example.com", p.key]), ` ${JSON.stringify([p.key])}`]) assert.match(hiddenReason(p.secret, "fetch_content", { urls }, p.project) ?? "", /holds logins/, JSON.stringify(urls));
		for (const input of [{}, undefined, { url: 3 }, { urls: "[" }, { urls: [null, 3] }]) assert.equal(hiddenReason(p.secret, "fetch_content", input, p.project), undefined, JSON.stringify(input));
	} finally { p.done(); }
});

test("other agents' sessions are hidden from a fetch tool too, also from an agent that keeps the user's logins", () => {
	const p = place();
	try {
		for (const tool of TOOLS) for (const url of [p.other, `FILE://${p.other}`, "../../sessions/other.jsonl"]) assert.match(hiddenReason(p.plain, tool, { url }, p.project) ?? "", /is hidden from subagents/, `${tool} ${url}`);
		assert.equal(hiddenReason(p.plain, "fetch_content", { url: `file://${p.mine}` }, p.project), undefined, "its own");
		assert.equal(hiddenReason(p.plain, "fetch_content", { url: p.key }, p.project), undefined, "an agent that keeps its logins");
	} finally { p.done(); }
});

test("a path from the home folder is hidden by its ~ form", () => {
	const hidden = withSecrets(undefined, () => ({ dirs: [join(realpathSync(homedir()), ".no-such-folder-of-keys")], files: [] }));
	for (const url of ["~/.no-such-folder-of-keys/id", " ~/.no-such-folder-of-keys/id", "~/%2eno-such-folder-of-keys/id"]) assert.match(hiddenReason(hidden, "fetch_content", { url }, "/") ?? "", /holds logins/, url);
});

test("addresses on the web and local files that are not hidden pass", () => {
	const p = place();
	try {
		for (const tool of TOOLS) for (const url of ["https://example.com/.ssh/id_ed25519", "example.com/a", "github.com/o/r", "HTTPS://example.com/?next=file:///etc/hosts", "a.ts", "./a.ts", `file://${p.project}/a.ts`, "100%.txt", "not an address", ""]) {
			assert.equal(hiddenReason(p.secret, tool, { url }, p.project), undefined, `${tool} ${url}`);
		}
	} finally { p.done(); }
});

test("an address without a scheme is no file outside for a narrow agent that starts in the home folder, and an existing file is", () => {
	const p = place();
	try {
		writeFileSync(join(p.home, "diary.txt"), "x");
		const narrow = withReach(p.secret, reachOf({ cwd: p.home, home: p.home }));
		const why = (url: string) => hiddenReason(narrow, "pull_link", { url }, p.home);
		assert.equal(why("github.com/o/r"), undefined);
		assert.match(why("diary.txt") ?? "", /outside/);
		assert.match(why("./diary.txt") ?? "", /outside/);
	} finally { p.done(); }
});

type Handler = (event: unknown) => unknown;
function handlersOf(...input: Parameters<typeof readGuard>): Map<string, Handler> {
	const handlers = new Map<string, Handler>();
	(readGuard(...input) as { factory(pi: never): void }).factory({ on: (name: string, handler: Handler) => handlers.set(name, handler) } as never);
	return handlers;
}

test("a read-only shell, a swarm worker without the web and an agent under one are held to both rules; a plain subagent keeps the logins", async () => {
	const p = place();
	try {
		const agents = { shell: { readOnly: true, readOnlyShell: true }, worker: { readOnly: true, swarm: "s" }, under: { readOnly: true, parent: "shell" }, plain: { readOnly: true } };
		const records = new Map(Object.entries(agents).map(([name, extra]) => [name, { name, parent: "main", ...extra } as unknown as AgentRecord]));
		const view = childView({ cwd: p.project, logins: () => ({ dirs: [join(p.home, ".ssh")], files: [] }), sessions: () => p.plain, get: (name) => records.get(name) });
		const ask = async (name: string, url: string) => {
			const hidden = view.hidden(records.get(name) ?? assert.fail(name));
			assert.ok(hidden);
			const answer = await handlersOf(hidden, p.project, async () => "a private repository").get("tool_call")!({ toolName: "fetch_content", input: { url } }) as { reason: string } | undefined;
			return answer?.reason ?? "";
		};
		for (const name of ["shell", "worker", "under"]) {
			assert.match(await ask(name, ` FILE://${p.key}`), /holds logins/, name);
			assert.equal(await ask(name, "https://github.com/me/secret"), "a private repository", name);
		}
		assert.equal(await ask("plain", p.key), "");
		assert.equal(await ask("plain", "https://github.com/me/secret"), "");
		for (const name of records.keys()) assert.match(await ask(name, p.other), /is hidden from subagents/, name);
	} finally { p.done(); }
});

test("a local file that became hidden while the call ran does not reach the agent", () => {
	const p = place();
	try {
		const handlers = handlersOf(p.secret, p.project, async () => undefined);
		symlinkSync(join(p.home, ".ssh"), join(p.project, "late"));
		const replaced = handlers.get("tool_result")!({ toolName: "fetch_content", input: { url: "./late/id_ed25519" }, content: [{ type: "text", text: "secret" }] }) as { content: Array<{ text: string }>; isError: boolean };
		assert.equal(replaced.isError, true);
		assert.match(replaced.content[0]!.text, /holds logins/);
	} finally { p.done(); }
});

test("each agent that goes without the user's logins fetches only what anyone can see on GitHub, narrow reads or not", async () => {
	const p = place();
	try {
		const call = { toolName: "web_fetch", input: { url: "https://github.com/me/secret" } };
		const asked = async (...options: [HiddenPaths, boolean?]) => {
			const [hidden, publicOnly] = options;
			return handlersOf(hidden, p.project, async (tool) => `${tool}: a private repository`, ...(publicOnly === undefined ? [] : [publicOnly])).get("tool_call")!(call);
		};
		const refused = { block: true, reason: "web_fetch: a private repository" };
		assert.deepEqual(await asked(p.secret), refused, "without its logins");
		assert.deepEqual(await asked(withReach(p.plain, reachOf({ cwd: p.project }))), refused, "narrow reads");
		assert.deepEqual(await asked(p.plain, true), refused, "a read-only shell, whatever is hidden from it");
		assert.equal(await asked(p.plain), undefined, "a subagent that keeps the user's logins");
	} finally { p.done(); }
});
