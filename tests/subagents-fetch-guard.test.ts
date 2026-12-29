/**
 * What a fetch tool's address may name for a subagent: no local file that is
 * hidden from it, in whatever form the address has, and for one without the
 * user's logins only GitHub pages that anyone can see.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { childView } from "../lib/subagents/child-view.ts";
import { readGuard } from "../lib/subagents/child.ts";
import { localPaths } from "../lib/subagents/fetch-address.ts";
import { hiddenReason, type HiddenPaths, withReach, withSecrets } from "../lib/subagents/hidden.ts";
import { reachOf } from "../lib/subagents/reach.ts";
import type { AgentRecord } from "../lib/subagents/types.ts";
import { toolPlaces } from "../lib/subagents/worktree.ts";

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

test("a drive letter makes no address of a path: fetch_content takes one for a file on every system", () => {
	const p = place();
	try {
		const climb = "../../../.ssh/id_ed25519";
		for (const url of [`c:/${climb}`, `C:/${climb}`, `c:%2f${climb.replaceAll("/", "%2f")}`, `c%3a/${climb}`, ` Z:/${climb}`, `@c:/${climb}`, `c:/../${relative(process.cwd(), p.key)}`]) {
			for (const tool of TOOLS) assert.match(hiddenReason(p.secret, tool, { url }, p.project) ?? "", /holds logins/, `${tool} ${url}`);
		}
		assert.deepEqual(localPaths("C:\\Users\\me\\film.mp4"), [{ path: "C:\\Users\\me\\film.mp4", sure: true }]);
		assert.ok(localPaths("file:///C:/Users/me/film.mp4").some(({ path }) => path === "C:/Users/me/film.mp4"), "as Windows reads a file URL");
		assert.deepEqual(localPaths("c:film.mp4"), [], "no tool takes this for a path");
	} finally { p.done(); }
});

test("a tab or line end in a path is a name that .. takes back, though a URL loses it", () => {
	const p = place();
	try {
		for (const between of ["\t", "\n", "\r", "\r\n", "\t\t"]) {
			for (const url of [`${p.home}/dev/${between}/../../.ssh/id_ed25519`, `./${between}/../../../.ssh/id_ed25519`, ` ./${between}/../../../.ssh/id_ed25519\n`, `../${between}/../../.ssh/id_ed25519`, `c:/${between}/../../../../.ssh/id_ed25519`,
				`file://${p.home}/dev/${between}/../../.ssh/id_ed25519`, `file://${p.home}/${between}/../../${basename(p.home)}/.ssh/id_ed25519`, `fi${between}le://${p.key}`]) {
				for (const tool of TOOLS) assert.match(hiddenReason(p.secret, tool, { url }, p.project) ?? "", /holds logins/, `${tool} ${JSON.stringify(url)}`);
			}
		}
	} finally { p.done(); }
});

test("a file counts under each name that differs from its own only in the kind of its spaces", () => {
	const p = place();
	const before = process.cwd();
	try {
		const session = join(p.home, "main session.jsonl");
		for (const file of [session, join(p.home, "old diary.txt")]) writeFileSync(file, "x");
		symlinkSync(p.key, join(p.project, "my\u00a0notes.pdf"));
		const hidden = { ...p.secret, files: [session] };
		const narrow = withReach(p.secret, reachOf({ cwd: p.project, home: p.home }));
		for (const space of ["\u200b", "\ufeff", "\u00a0", "\u2003", "\u3000"]) for (const tool of TOOLS) {
			const why = (hides: HiddenPaths, url: string) => hiddenReason(hides, tool, { url }, p.project) ?? "";
			const name = JSON.stringify(space);
			assert.match(why(hidden, join(p.home, `main${space}session.jsonl`)), /is hidden from subagents/, `${tool} ${name}`);
			assert.match(why(hidden, `file://${p.home}/main${space}session.jsonl`), /is hidden from subagents/, `${tool} ${name} in a file URL`);
			assert.match(why(hidden, `./my${space}notes.pdf`), /holds logins/, `${tool} ${name}, for a file with another space on the disk`);
			// From Pi's own folder, where fetch_content starts.
			process.chdir(p.home);
			assert.match(why(narrow, `./old${space}diary.txt`), /outside/, `${tool} ${name} outside the places that it reads`);
			process.chdir(before);
		}
		assert.match(hiddenReason(hidden, "fetch_content", { url: "./my notes.pdf" }, p.project) ?? "", /holds logins/, "a plain space");
		assert.equal(hiddenReason(hidden, "fetch_content", { url: "./no\u200bsuch file.pdf" }, p.project), undefined);
	} finally { process.chdir(before); p.done(); }
});

test("a file URL that names no file on this system throws in no guard, and one behind an @ is still a file", () => {
	const p = place();
	try {
		const broken = ["file://evil/a", "file:///a/%ZZ", "file:///a%2fb", "file://"];
		for (const url of broken.flatMap((each) => [each, `@${each}`, `@${each.replace("file", "FILE")}`])) {
			for (const tool of [...TOOLS, "read"]) assert.equal(hiddenReason(p.secret, tool, { url, path: url }, p.project), undefined, `${tool} ${url}`);
			assert.ok(toolPlaces(p.project, url).every(isAbsolute), url);
		}
		for (const url of [`@file://${p.key}`, `@FILE://${p.key}`, `@file://evil${p.key}`, `@file://${p.home}/%ZZ/../.ssh/id_ed25519`, `@${p.key}`]) assert.match(hiddenReason(p.secret, "fetch_content", { url }, p.project) ?? "", /holds logins/, url);
	} finally { p.done(); }
});

/** The file that pi-web-access's `fetch_content` opens for an address, or undefined (its video-extract.ts, `localFilePath` and `resolveFilePath`). */
function openedByFetchContent(address: string): string | undefined {
	const input = address.trim();
	let path = input;
	if (input.startsWith("file://")) {
		try { path = fileURLToPath(input); }
		catch (error) { assert.match(String((error as { code?: string }).code ?? (error as Error).name), /^ERR_INVALID|URIError/); return undefined; }
	} else if (!isAbsolute(input) && !win32.isAbsolute(input) && !/^\.\.?\//.test(input)) return undefined;
	const absolute = resolve(path);
	if (existsSync(absolute)) return realpathSync(absolute);
	const plain = (name: string) => name.replace(/[\u00A0\u2000-\u200B\u202F\u205F\u3000\uFEFF]/g, " ");
	const dir = dirname(absolute);
	// Without a space in it, the name can only match itself.
	if (!plain(basename(absolute)).includes(" ")) return undefined;
	const found = statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(dir).find((name) => plain(name) === plain(basename(absolute))) : undefined;
	return found === undefined ? undefined : realpathSync(join(dir, found));
}

/** Numbers from 0 to 1 from a seed (mulberry32). */
function numbers(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		const mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		const again = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((again ^ (again >>> 14)) >>> 0) / 2 ** 32;
	};
}

test("whatever hidden file fetch_content would open from Pi's folder is refused, in 5,000 made-up addresses", () => {
	const p = place();
	const before = process.cwd();
	try {
		const session = join(p.home, "main session.jsonl");
		writeFileSync(session, "x");
		symlinkSync(p.key, join(p.project, "my\u00a0key"));
		const hidden = { ...p.secret, files: [session] };
		const secrets = new Set([p.key, session]);
		const next = numbers(20261228);
		const pick = (all: readonly string[]): string => all[Math.floor(next() * all.length)] ?? "";
		const starts = ["./", "../", "c:/", "C:/", "z:\\", `${p.home}/`, `${p.project}/`, `file://${p.home}/`, `file://${p.project}/`, `file://localhost${p.home}/`, "\\", "//"];
		const parts = ["..", "..", "..", ".", "", "x", "\t", "\n", "\r", "\u200b", "\ufeff", "%2e%2e", "%09", "@", "?", "#", "c:", "dev", "proj", "keys"];
		const ends = ["../../.ssh/id_ed25519", ".ssh/id_ed25519", "keys/id_ed25519", "my\u200bkey", "my key", "main\ufeffsession.jsonl", "main session.jsonl", "../../main\u2003session.jsonl"];
		process.chdir(p.project);
		let opened = 0;
		for (let round = 0; round < 5_000; round++) {
			const url = `${pick(["", "", " ", "\t", "\ufeff"])}${pick(starts)}${Array.from({ length: Math.floor(next() * 6) }, () => `${pick(parts)}/`).join("")}${pick(ends)}${pick(["", "", " ", "\n"])}`;
			if (!secrets.has(openedByFetchContent(url) ?? "")) continue;
			opened++;
			assert.match(hiddenReason(hidden, "fetch_content", { url }, p.sessions) ?? "", /is hidden from/, JSON.stringify(url));
		}
		assert.ok(opened > 100, `${opened} addresses that open a hidden file`);
	} finally { process.chdir(before); p.done(); }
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

test("an agent that goes without the user's logins can't ask a fetch tool for them", async () => {
	const p = place();
	try {
		const ask = (input: unknown, hidden: HiddenPaths = p.secret, publicOnly?: boolean) => TOOLS.map(async (toolName) =>
			handlersOf(hidden, p.project, async () => undefined, ...(publicOnly === undefined ? [] : [publicOnly])).get("tool_call")!({ toolName, input }) as Promise<{ block: boolean; reason: string } | undefined>);
		const url = "https://mail.example.com/inbox";
		// `true` and a profile's name are what pi-web-access takes; the rest is what another version or tool could read as one.
		for (const auth of [true, "work", " work ", "none", "false", "true", 1, 0, {}, { profile: "work" }, [], ["work"]]) {
			for (const answer of await Promise.all(ask({ url, auth }))) {
				assert.equal(answer?.block, true, JSON.stringify(auth));
				assert.match(answer?.reason ?? "", /without `auth`/);
			}
		}
		for (const answer of await Promise.all([...ask({ url, auth: true }, withReach(p.plain, reachOf({ cwd: p.project }))), ...ask({ urls: [url], auth: "work" }, p.plain, true)])) {
			assert.equal(answer?.block, true, "narrow reads, and a read-only shell");
		}
		for (const input of [{ url }, { url, auth: false }, { url, auth: undefined }, { url, auth: null }, { url, auth: "" }, { url, auth: "  " }]) {
			assert.deepEqual(await Promise.all(ask(input)), [undefined, undefined, undefined], JSON.stringify(input));
		}
		assert.deepEqual(await Promise.all(ask({ url, auth: true }, p.plain)), [undefined, undefined, undefined], "a subagent that keeps the user's logins");
		const other = await handlersOf(p.secret, p.project, async () => undefined).get("tool_call")!({ toolName: "grep", input: { path: "a.ts", auth: true } });
		assert.equal(other, undefined, "a tool that fetches nothing");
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
