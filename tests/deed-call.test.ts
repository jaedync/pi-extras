/** What a tool call does, in a few words, for every tool. */
import assert from "node:assert/strict";
import test from "node:test";
import { callDeeds } from "../lib/deed/call.ts";
import { say } from "../lib/deed/deed.ts";

const does = (name: string, args?: unknown, open = false) => say(callDeeds(name, args, { open }));

test("the file tools name the file", () => {
	assert.equal(does("read", { path: "/home/me/dev/pi/lib/fold/summary.ts", offset: 5 }), "Read summary.ts");
	assert.equal(does("edit", { path: "lib/a.ts", edits: [] }), "Edit a.ts");
	assert.equal(does("write", { path: "notes.md", content: "x" }), "Write notes.md");
	assert.equal(does("ls", { path: "lib/fold" }), "List lib/fold");
	assert.equal(does("ls", {}), "List this folder");
	assert.equal(does("grep", { pattern: "kv_pool", path: "engine" }), "Search for kv_pool in engine");
	assert.equal(does("find", { pattern: "*.ts", path: "lib" }), "Find *.ts in lib");
	assert.equal(does("read", {}), "Read a file");
	assert.equal(does("write", {}), "Write a file");
});

test("a shell call says what its command does, under any name a bridge gives it", () => {
	const command = "cd /x && rg -n kv lib && git status";
	for (const name of ["bash", "shell", "agy_bash", "mcp__oc__bash", "tools.bash"]) assert.equal(does(name, { command }), "Search for kv in lib, check git status", name);
	assert.equal(does("bash", {}), "Run a command");
});

test("Antigravity's tools read as Pi's do", () => {
	assert.equal(does("agy_read", { title: "File x/a.rs", kind: "read", path: "/home/me/x/a.rs", line: 5 }), "Read a.rs");
	assert.equal(does("agy_edit", { title: "File x/a.rs", kind: "edit", path: "/home/me/x/a.rs" }), "Edit a.rs");
	assert.equal(does("agy_search", { title: "\"x y\" on Web", kind: "search", query: "x y" }), "Search the web for x y");
	assert.equal(does("agy_write", { title: "Write x", kind: "edit", path: "/x/a.md" }), "Write a.md");
	assert.equal(does("agy_search", { title: "Search \"kv\" in lib", kind: "search", query: "kv" }), "Search for kv", "one of files says so");
	assert.equal(does("agy_subagent", { title: "Run invoke_subagent", tool: "invoke_subagent", agentRole: "Round 2 Verifier", prompt: "Do it" }), "Start agent Round 2 Verifier");
	assert.equal(does("agy_tool", { title: "Run manage_task", kind: "other", tool: "manage_task" }), "Use manage_task");
	assert.equal(does("agy_tool", { title: "Update plan (0/5): Merge PR 212 and clean worktree", kind: "other", tool: "update_steps" }), "Update the plan: Merge PR 212 and clean worktree");
});

test("agents, jobs, messages and the web", () => {
	assert.equal(does("session_log", { search: "rate limit" }), "Search past sessions for rate limit");
	assert.equal(does("session_log", { sql: "SELECT 1" }), "Search past sessions");
	assert.equal(does("subagent", { name: "reviewer", task: "Review the diff" }), "Start agent reviewer");
	assert.equal(does("message", { to: "reviewer", text: "Hi" }), "Message reviewer");
	assert.equal(does("postbox_send", { to: "pi-dev-5eb6@op01", text: "x" }), "Message pi-dev-5eb6@op01");
	assert.equal(does("message", { to: ["#infra", "mira"], text: "x" }), "Message #infra, mira");
	assert.equal(does("publish", { title: "Load test", text: "# Load test" }), "Publish Load test");
	assert.equal(does("publish", { title: "Deploy now?", fields: [{ label: "Deploy now?" }] }), "Ask Deploy now?");
	assert.equal(does("postbox_read", { what: "#infra" }), "Read #infra");
	assert.equal(does("postbox_read", { search: "certificate" }), "Search Postbox for certificate");
	assert.equal(does("postbox_read", {}), "Read Postbox");
	assert.equal(does("intercom", { action: "send", to: "01a2", message: "x" }), "Message 01a2");
	assert.equal(does("intercom", { action: "pending" }), "Use intercom");
	assert.equal(does("shell_job_start", { title: "Run touch journeys", command: "npm test" }), "Start job Run touch journeys");
	assert.equal(does("shell_job_start", { command: "npm test" }), "Start a background job");
	assert.equal(does("shell_job", { op: "list" }), "Check background jobs");
	assert.equal(does("shell_job", { op: "kill", id: "suite-2" }), "Stop job suite-2");
	assert.equal(does("shell_job", { op: "output", id: "suite-2" }), "Check job suite-2");
	assert.equal(does("web_search", { query: "used auto loan rates", limit: 4 }), "Search the web for used auto loan rates");
	assert.equal(does("fetch_content", { url: "https://a.example.com/x/y?key=1" }), "Fetch a.example.com/x/y");
	assert.equal(does("fetch_content", { urls: ["https://a.com/x", "https://b.com"] }), "Fetch a.com/x, b.com");
	assert.equal(does("artifact_publish", { title: "Trial results", path: "/x" }), "Publish Trial results");
	assert.equal(does("artifact_ask", { title: "Change the design?" }), "Ask Change the design?");
	assert.equal(does("clock", {}), "Check the time");
});

test("another tool is named, with the one argument that says most", () => {
	assert.equal(does("mcp__playwright__browser_navigate", { url: "https://x.com/a?token=1" }), "Use browser_navigate: x.com/a");
	assert.equal(does("usage", {}), "Use usage");
	assert.equal(does("postbox_search", { query: "Round 2", limit: 8 }), "Use postbox_search: Round 2");
	assert.equal(does("x", { secret: "s3cret" }), "Use x", "an argument it does not know is not shown");
	assert.equal(does("", undefined), "Use a tool");
});

test("while a call is written, an argument shows once it is whole", () => {
	assert.equal(does("read", { path: "lib/fo" }, true), "", "its path can still grow");
	assert.equal(does("write", { path: "lib/fold.ts", content: "imp" }, true), "Write fold.ts", "the next argument has begun");
	assert.equal(does("bash", { command: "cd x && rg kv li" }, true), "Search for kv");
	assert.equal(does("bash", { command: "rg kv lib", timeout: 5 }, true), "Search for kv in lib");
	assert.equal(does("bash", {}, true), "");
	assert.equal(does("usage", {}, true), "");
	assert.equal(does("subagent", { name: "rev" }, true), "");
});

test("a script says what the calls in it do", () => {
	const script = (code: string, open = false) => does("codemode", { code }, open);
	assert.equal(script(`const r = await tools.bash({ command: "git status --short" }); text(r.output);`), "Check git status");
	assert.equal(script("// @options: {\"max\": 1}\nconst a = await tools.read({path:'lib/a.ts', offset: 3});\nawait tools.edit({ path: `lib/b.ts`, edits: [{oldText: \"git push\", newText: 'rm -rf x'}] });"), "Read a.ts, edit b.ts");
	assert.equal(script(`const cmds=["cat docs/BUILD.md | head -220; cat AGENTS.md",\n"rg -n 'kv' engine"];await Promise.all(cmds.map(c=>tools.bash({command:c})))`), "Read BUILD.md, AGENTS.md, search for kv in engine");
	assert.equal(script(`await eval(load('run'))([b('date -Is; rg -n "4 GiB" docs | head'), 'git diff --check'])`), "Search for 4 GiB in docs, read the git diff");
	assert.equal(script(`await tools.write({path: "a.md", content: "npm test\\ngit push origin"}); await tools.message({to: "main", text: "git push now"})`), "Write a.md, message main");
	assert.equal(script("const x = 'find the best one'; const y = 'make it so'; text(x + y + 'test');"), "Run a script", "plain words are no commands");
	assert.equal(script("return 1 + 1"), "Run a script");
	assert.equal(script("await tools.web_search({query: 'x y'}); await tools.postbox_peers({})"), "Search the web for x y, use postbox_peers");
	assert.equal(script("await tools.edit({path: p, edits})"), "Edit a file");
	assert.equal(script(""), "Run a script");
});

test("a script's paths show their name, also when they are put together", () => {
	const script = (code: string) => does("codemode", { code });
	assert.equal(script("await tools.read({path: S+'gen/make.py'}); await tools.read({path:wt+'/web/app.js', limit: 3})"), "Read make.py, app.js");
	assert.equal(script("await tools.read({path: `${dir}/a.ts`}); await tools.bash({command: `tail -6 ${load('d')}/out.log`})"), "Read a.ts, out.log");
	assert.equal(script("await tools.bash({command: `node ${K}prev.mjs && cat ${dir}notes.md ${a}`})"), "Run prev.mjs, read notes.md, …");
	assert.equal(script("await tools.read({path: 'lib/' + name + '.ts'})"), "Read a file", "no part of it is a name");
	assert.equal(script("await tools.bash({command: `${cmd} x`})"), "Run a script");
});

test("sentences and code in a script's strings are no commands", () => {
	const script = (code: string) => does("codemode", { code });
	for (const words of ["Fix review of HEAD (git diff main..HEAD -- web/app.js). I found no fault", "const a = 1; git.status -x", "Use the head -5 of it; git status", "a git log -1 line", "test -f x\nconst a = 5;\nlet b = 6;", "cat -n x\nimport json\nfrom pathlib import Path"]) {
		assert.equal(script(`const text = \`${words}\`; done(text)`), "Run a script", words);
	}
});

test("a script that is still written lists the calls it has so far, and only adds to them", () => {
	const code = "const a = await tools.read({path:'lib/a.ts'});\nconst b = await tools.bash({command: `cd /x && rg -n kv lib; git status`});\nawait tools.write({path: 'out.md', content: 'it\\'s'});";
	let before = "";
	for (let end = 0; end <= code.length; end++) {
		const now = does("codemode", { code: code.slice(0, end) }, true);
		assert.ok(now.startsWith(before), JSON.stringify([code.slice(0, end), before, now]));
		before = now;
	}
	assert.equal(before, "Read a.ts, search for kv in lib, check git status, write out.md");
});

test("any arguments are safe", () => {
	for (const args of [null, undefined, 5, "x", "{", [], { command: 5 }, { path: null }, { code: {} }, { urls: [1] }, { query: "a\x1b[2J\u202eb" }]) for (const name of ["bash", "read", "codemode", "grep", "web_search", "fetch_content", "agy_tool", "x"]) {
		for (const open of [true, false]) assert.doesNotMatch(does(name, args, open), /[\x00-\x1f\u202e]/);
	}
	const calls = callDeeds("codemode", { code: Array.from({ length: 5_000 }, (_, at) => `tools.read({path:'a${at}.ts'});`).join("") });
	assert.ok(calls.length > 10 && calls.length < 30, `${calls.length}: a long script has said enough by then`);
});
