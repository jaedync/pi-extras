import { test } from "node:test";
import assert from "node:assert/strict";
import { inRexPane, linksInBranch, recentLinks, rexLinkOpener, rexOpenArgs } from "../lib/rex-open.ts";
import rexOpen from "../extensions/rex-open.ts";

test("a Rex pane needs both Rex's name and a pane id", () => {
	assert.equal(inRexPane({ TERM_PROGRAM: "rex", REX_BLOCK: "block:1" }), true);
	assert.equal(inRexPane({ TERM_PROGRAM: "rex" }), false);
	assert.equal(inRexPane({ REX_BLOCK: "block:1", TERM_PROGRAM: "tmux" }), false);
});

test("only plain http(s) links reach rex open, as one parsed argument", () => {
	assert.deepEqual(rexOpenArgs("https://example.com/a?b=1#c"), ["open", "https://example.com/a?b=1#c"]);
	assert.deepEqual(rexOpenArgs("http://localhost:3000"), ["open", "http://localhost:3000/"]);
	for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "mailto:x@y", "https://a b", "https://a\nb", "-v", "report.pdf", `https://x/${"a".repeat(9000)}`]) assert.equal(rexOpenArgs(bad), undefined, bad);
});

test("recent links: newest first, once each, without trailing punctuation", () => {
	assert.deepEqual(recentLinks(["see https://a.example/1.", "then (https://b.example/2) and https://a.example/1", "last: https://c.example/3,"]),
		["https://c.example/3", "https://a.example/1", "https://b.example/2"], "a link seen again counts at its newest place");
	assert.deepEqual(recentLinks(["no links", "ftp://x"]), []);
	assert.deepEqual(recentLinks(["See [https://artifact.example/a1](https://artifact.example/a1) now."]), ["https://artifact.example/a1"], "a markdown link whose text is the URL");
	assert.deepEqual(recentLinks(["see **https://a.example/bold** now"]), ["https://a.example/bold"], "markdown bold");
	assert.deepEqual(recentLinks(["see _https://a.example/it_ now"]), ["https://a.example/it"], "markdown italics");
	assert.deepEqual(recentLinks(["https://docs.example/datamodel.html#object.__init__", "https://w.example/wiki/Snake_case_"]), ["https://w.example/wiki/Snake_case_", "https://docs.example/datamodel.html#object.__init__"], "a link's own trailing _ stays");
	assert.deepEqual(recentLinks(["(see https://e.example/wiki/Foo_(bar))", "<https://x.example/p?q=1>."]), ["https://x.example/p?q=1", "https://e.example/wiki/Foo_(bar)"]);
	assert.equal(recentLinks(Array.from({ length: 30 }, (_, i) => `https://x.example/${i}`)).length, 10);
});

test("links come from replies, tool results and custom messages of the branch", () => {
	const branch = [
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "https://user.example/typed" }] } },
		{ type: "message", message: { role: "toolResult", content: [{ type: "text", text: "Published: https://page.example/p" }] } },
		{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Form: https://form.example/f" }, { type: "toolCall", arguments: { url: "https://arg.example" } }] } },
		{ type: "message", message: { role: "custom", content: "Answer on https://answer.example/a" } },
		{ type: "compaction" },
	];
	assert.deepEqual(recentLinks(linksInBranch(branch)), ["https://answer.example/a", "https://form.example/f", "https://page.example/p", "https://user.example/typed"]);
});

test("a click in a Rex pane opens on the Rex device, and a failure copies the link", async () => {
	const runs: string[][] = [], copies: string[] = [], notes: string[] = [];
	let fail = false;
	const opener = rexLinkOpener({ copy: (t) => { copies.push(t); }, notify: (m) => notes.push(m), report: () => {}, run: async (args) => { runs.push(args); if (fail) throw new Error("Remote Control is off"); } });
	await opener.openUrl("https://example.com/x");
	assert.deepEqual(runs, [["open", "https://example.com/x"]]);
	assert.match(notes.at(-1)!, /Opened on your Rex device: https:\/\/example.com\/x/);
	fail = true;
	await opener.openUrl("https://example.com/y");
	assert.deepEqual(copies, ["https://example.com/y"]);
	assert.match(notes.at(-1)!, /Remote Control is off/);
	await opener.openUrl("file:///etc/passwd");
	assert.equal(runs.length, 2, "a link that is not http(s) is copied, never opened");
});

function fakePi() {
	const commands = new Map<string, any>();
	return { commands, pi: { registerCommand: (name: string, options: any) => commands.set(name, options) } };
}

test("/open exists only in a Rex pane and never opens anything by itself", () => {
	const outside = fakePi();
	rexOpen(outside.pi as never, { env: {} });
	assert.equal(outside.commands.size, 0);
	const inside = fakePi(), runs: string[][] = [];
	rexOpen(inside.pi as never, { env: { TERM_PROGRAM: "rex", REX_BLOCK: "b" }, run: async (a) => { runs.push([...a]); } });
	assert.ok(inside.commands.has("open"));
	assert.deepEqual(runs, []);
});

test("/open picks the newest link, a numbered one, or one from a list", async () => {
	const { pi, commands } = fakePi(), runs: string[][] = [], notes: string[] = [];
	let chosen: string | undefined;
	rexOpen(pi as never, { env: { TERM_PROGRAM: "rex", REX_BLOCK: "b" }, run: async (a) => { runs.push([...a]); } });
	const branch = [{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "https://a.example/1 https://b.example/2" }] } }];
	const ctx = { sessionManager: { getBranch: () => branch }, ui: { notify: (m: string) => notes.push(m), select: async (_t: string, options: string[]) => { assert.deepEqual(options, ["https://b.example/2", "https://a.example/1"]); return chosen; } } };
	const open = (args: string) => commands.get("open").handler(args, ctx);
	chosen = "https://a.example/1"; await open("");
	assert.deepEqual(runs.at(-1), ["open", "https://a.example/1"]);
	chosen = undefined; await open("");
	assert.equal(runs.length, 1, "a closed list opens nothing");
	await open("1"); assert.deepEqual(runs.at(-1), ["open", "https://b.example/2"]);
	await open("https://typed.example/t"); assert.deepEqual(runs.at(-1), ["open", "https://typed.example/t"]);
	await open("9"); assert.match(notes.at(-1)!, /no link 9/i);
	await open("javascript:alert(1)"); assert.match(notes.at(-1)!, /http/);
	assert.equal(runs.length, 3);
	branch.length = 0; await open(""); assert.match(notes.at(-1)!, /no links/i);
});
