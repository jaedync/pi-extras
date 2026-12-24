import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import test from "node:test";
import { refresh, type Refreshed, type Source, survey } from "../lib/session-log/refresh.ts";
import { closeIndex, openIndex, readMeta } from "../lib/session-log/store.ts";
import { assistant, at, header, injected, named, said, type SessionPlace, sessionPlace, toolResult, user } from "./support/session-files.ts";

/** Every fact the agent can see, without the row ids, which depend on the order of the work. */
export function contents(db: DatabaseSync) {
	// Fails when the full-text index and the messages differ.
	db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES('integrity-check', 1)");
	return {
		messages: db.prepare("SELECT session, seq, time, kind, role, project, text, copy FROM messages ORDER BY session, seq").all().map((row) => ({ ...row })),
		sessions: db.prepare("SELECT * FROM sessions ORDER BY file").all().map((row) => ({ ...row })),
	};
}

interface Index extends SessionPlace {
	readonly db: DatabaseSync;
	refresh(exclude?: readonly string[]): Pick<Refreshed, "files" | "out" | "bytes"> | undefined;
	texts(where?: string): unknown[];
	hits(words: string): unknown[];
}

function index(t: { after(done: () => void): void }): Index {
	const place = sessionPlace();
	const db = openIndex(join(place.dir, "index.db"));
	t.after(() => { closeIndex(db); place.done(); });
	const source = (exclude: readonly string[] = []): Source => ({ root: place.root, exclude });
	return {
		...place, db,
		refresh: (exclude) => {
			const done = refresh(db, source(exclude));
			return done && { files: done.files, out: done.out, bytes: done.bytes };
		},
		texts: (where = "1") => db.prepare(`SELECT text FROM messages WHERE ${where} ORDER BY session, seq`).all().map((row) => row.text),
		hits: (words) => db.prepare("SELECT m.session, m.text FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid WHERE messages_fts MATCH ? ORDER BY m.session, m.seq").all(words).map((row) => [row.session, row.text]),
	};
}

const MAIN = "--work-app--/2026_main.jsonl";

test("user and assistant text and shown injected messages go in; tool output, thinking and hidden messages stay out", (t) => {
	const log = index(t);
	log.write(MAIN, header("main") + named("n1", 1, "First name") + user("a", 2, "please add the flag") + assistant("b", 3, "I added it") + toolResult("c", 4, "file contents")
		+ injected("d", 5, "intercom_message", "peer says hi") + injected("e", 6, "relay-state", "noise", false) + injected("f", 7, "shell-job-complete", "job output") + injected("g", 7, "pull-link-auto", [{ type: "text", text: "a page" }])
		+ said("h", 8, "user", [{ type: "text", text: "two" }, { type: "image", data: "x" }, { type: "text", text: "parts" }]) + said("i", 9, "assistant", [{ type: "thinking", thinking: "only a thought" }]) + said("j", 9, "user", "  \n ")
		+ named("n2", 10, "Second name"));
	log.refresh();
	assert.deepEqual(contents(log.db), {
		messages: [
			{ session: "main", seq: 1, time: at(2), kind: "main", role: "user", project: "/work/app", text: "please add the flag", copy: 0 },
			{ session: "main", seq: 2, time: at(3), kind: "main", role: "assistant", project: "/work/app", text: "I added it", copy: 0 },
			{ session: "main", seq: 3, time: at(5), kind: "main", role: "intercom_message", project: "/work/app", text: "peer says hi", copy: 0 },
			{ session: "main", seq: 4, time: at(8), kind: "main", role: "user", project: "/work/app", text: "two\nparts", copy: 0 },
		],
		sessions: [{ session: "main", kind: "main", parent: null, project: "/work/app", name: "Second name", started: at(0), file: join(log.root, MAIN) }],
	});
	const everything = readFileSync(join(log.dir, "index.db"), "latin1") + readFileSync(join(log.dir, "index.db-wal"), "latin1");
	for (const secret of ["file contents", "secret thought", "only a thought", "job output", "a page"]) assert.ok(!everything.includes(secret), secret);
});

test("a subagent's session names its kind and its parent, and a fork names the session it came from", (t) => {
	const log = index(t);
	log.write(MAIN, header("main") + user("a", 1, "do it"));
	log.write("subagents/main/2026_child.jsonl", header("child", 5) + user("b", 6, "the brief"));
	log.write("--work-app--/2026_fork.jsonl", header("fork", 9, { parentSession: join(log.root, "--work-app--/2026-01-01T00-00-00-000Z_main.jsonl") }) + user("a", 1, "do it") + user("c", 10, "go on"));
	log.refresh();
	assert.deepEqual(log.db.prepare("SELECT session, kind, parent FROM sessions ORDER BY session").all().map((row) => ({ ...row })), [
		{ session: "child", kind: "subagent", parent: "main" }, { session: "fork", kind: "main", parent: "main" }, { session: "main", kind: "main", parent: null },
	]);
	assert.deepEqual(log.db.prepare("SELECT kind, role FROM messages WHERE text = 'the brief'").all().map((row) => ({ ...row })), [{ kind: "subagent", role: "user" }]);
});

test("a message that a fork repeats is found once, in the older session, and the fork can still be read whole", (t) => {
	const log = index(t);
	log.write("--work-app--/z_old.jsonl", header("old", 0) + user("a", 1, "shared question") + assistant("b", 2, "shared answer"));
	log.write("--work-app--/a_fork.jsonl", header("fork", 9) + user("a", 1, "shared question") + assistant("b", 2, "shared answer") + user("c", 10, "new question"));
	log.refresh();
	assert.deepEqual(log.hits("shared"), [["old", "shared question"], ["old", "shared answer"]]);
	assert.deepEqual(log.db.prepare("SELECT seq, text, copy FROM messages WHERE session = 'fork' ORDER BY seq").all().map((row) => ({ ...row })), [
		{ seq: 1, text: "shared question", copy: 1 }, { seq: 2, text: "shared answer", copy: 1 }, { seq: 3, text: "new question", copy: 0 },
	]);
	rmSync(join(log.root, "--work-app--/z_old.jsonl"));
	log.refresh();
	assert.deepEqual(log.hits("shared"), [["fork", "shared question"], ["fork", "shared answer"]], "the copy takes its place");
	contents(log.db);
});

test("only the new bytes of a file that grew are read, and half a line waits for its end", (t) => {
	const log = index(t);
	const first = header("main") + user("a", 1, "one"), next = assistant("b", 2, "two ünï"), bytes = Buffer.from(next);
	const file = log.write(MAIN, first);
	assert.deepEqual(log.refresh(), { files: 1, out: 0, bytes: Buffer.byteLength(first) });
	assert.deepEqual(log.refresh(), { files: 0, out: 0, bytes: 0 });
	const cut = bytes.indexOf(0xc3) + 1;
	appendFileSync(file, bytes.subarray(0, cut));
	assert.deepEqual(log.refresh(), { files: 1, out: 0, bytes: cut });
	assert.deepEqual(log.texts(), ["one"]);
	appendFileSync(file, bytes.subarray(cut));
	assert.deepEqual(log.refresh(), { files: 1, out: 0, bytes: bytes.length }, "the half line is read again, nothing before it");
	assert.deepEqual(log.texts(), ["one", "two ünï"]);
	assert.deepEqual(log.db.prepare("SELECT seq FROM messages ORDER BY seq").all().map((row) => row.seq), [1, 2]);
});

test("a file that was cut, rewritten, replaced or removed leaves nothing behind", (t) => {
	const log = index(t);
	const first = header("main") + user("a", 1, "one"), both = first + user("b", 2, "two");
	const file = log.write(MAIN, both);
	log.refresh();
	truncateSync(file, Buffer.byteLength(first));
	log.refresh();
	assert.deepEqual(log.texts(), ["one"]);
	writeFileSync(file, header("main") + user("a", 1, "changed text, longer than both were before it was written again") + user("c", 3, "three"));
	log.refresh();
	assert.deepEqual(log.texts(), ["changed text, longer than both were before it was written again", "three"]);
	assert.deepEqual(log.hits("two"), []);
	const same = readFileSync(file, "utf8").replace("three", "seven");
	writeFileSync(file, same);
	utimesSync(file, 1_800_000_000, 1_800_000_000);
	log.refresh();
	assert.deepEqual(log.hits("seven"), [["main", "seven"]], "the same size with another time");
	const other = log.write("elsewhere.txt", header("main") + user("a", 1, "from another file"));
	renameSync(other, file);
	log.refresh();
	assert.deepEqual(log.texts(), ["from another file"]);
	rmSync(file);
	assert.deepEqual(log.refresh(), { files: 0, out: 1, bytes: 0 });
	assert.deepEqual(contents(log.db), { messages: [], sessions: [] });
});

test("lines that are no JSON, blank lines and a file with no header do no harm", (t) => {
	const log = index(t);
	log.write(MAIN, `${header("main")}{"type":"message","id":"x"\n\n[1]\nnull\n"text"\n{"type":"message"}\n{"type":"message","id":7,"message":{"role":"user","content":[null,{"type":"text"}]}}\n${user("a", 1, "good")}`);
	log.write("--work-app--/bare.jsonl", user("b", 2, "no header"));
	log.write("--work-app--/empty.jsonl", "");
	log.write("--work-app--/notes.json", header("not a session"));
	log.refresh();
	assert.deepEqual(log.texts(), ["no header", "good"]);
	assert.deepEqual(log.db.prepare("SELECT session, project FROM messages WHERE text = 'no header'").all().map((row) => ({ ...row })), [{ session: "bare", project: "" }], "the file's name stands in");
});

test("a file or folder that can't be read is left out, and links are not followed", { skip: process.getuid?.() === 0 || process.platform === "win32" }, (t) => {
	const log = index(t);
	const file = log.write(MAIN, header("main") + user("a", 1, "one"));
	log.write("--other--/x.jsonl", header("other") + user("b", 1, "two"));
	mkdirSync(join(log.dir, "outside"));
	writeFileSync(join(log.dir, "outside", "o.jsonl"), header("outside") + user("c", 1, "outside"));
	symlinkSync(join(log.dir, "outside"), join(log.root, "--link--"));
	symlinkSync(join(log.dir, "outside", "o.jsonl"), join(log.root, "--work-app--", "o.jsonl"));
	log.refresh();
	assert.deepEqual(log.texts(), ["one", "two"]);
	chmodSync(file, 0);
	chmodSync(join(log.root, "--other--"), 0);
	appendFileSync(join(log.dir, "outside", "o.jsonl"), "\n");
	log.refresh();
	chmodSync(join(log.root, "--other--"), 0o700);
	assert.deepEqual(log.texts(), [], "what the user closed is not searched either");
});

test("sessions of an excluded folder stay out, with the subagents that they started, and come and go with the setting", (t) => {
	const log = index(t);
	log.write(MAIN, header("main") + user("a", 1, "public"));
	log.write("--private--/2026_priv.jsonl", header("priv", 0, { cwd: "/private/case" }) + user("b", 1, "private words"));
	log.write("subagents/priv/2026_kid.jsonl", header("kid", 2, { cwd: "/tmp/tree" }) + user("c", 3, "private brief"));
	log.write("--private-not--/2026_near.jsonl", header("near", 0, { cwd: "/private-not" }) + user("d", 1, "near"));
	log.refresh(["/private"]);
	assert.deepEqual(log.texts(), ["public", "near"]);
	assert.deepEqual(log.db.prepare("SELECT session FROM sessions ORDER BY session").all().map((row) => row.session), ["main", "near"], "an excluded session is not listed");
	assert.ok(!readFileSync(join(log.dir, "index.db"), "latin1").includes("private words"));
	log.append("--private--/2026_priv.jsonl", user("e", 5, "more private words"));
	assert.equal(survey(log.db, { root: log.root, exclude: ["/private"] }).bytes, 0, "its new bytes are no work to wait for");
	log.refresh(["/private"]);
	assert.deepEqual(log.texts(), ["public", "near"]);
	log.refresh([]);
	assert.deepEqual(log.texts(), ["private brief", "public", "near", "private words", "more private words"]);
	assert.ok(survey(log.db, { root: log.root, exclude: [join(log.root, "--private--")] }).stale, "a folder of session files can be named too");
	log.refresh([join(log.root, "--private--")]);
	assert.deepEqual(log.texts(), ["public", "near"]);
	assert.deepEqual(log.hits("private"), []);
	contents(log.db);
});

test("while something is excluded, a subagent whose main session is not known stays out", (t) => {
	const log = index(t);
	const main = log.write("--private--/2026_priv.jsonl", header("priv", 0, { cwd: "/private" }) + user("a", 1, "private words"));
	log.write("subagents/priv/2026_kid.jsonl", header("kid", 2, { cwd: "/private.worktrees/fix" }) + user("b", 3, "private brief"));
	log.write("subagents/kid/2026_grandkid.jsonl", header("grandkid", 4, { cwd: "/tmp/tree" }) + user("c", 5, "private detail"));
	log.write(MAIN, header("main") + user("d", 1, "public"));
	log.write("subagents/main/2026_other.jsonl", header("other", 2) + user("e", 3, "public brief"));
	const seen = ["public", "public brief"];
	log.refresh(["/private"]);
	assert.deepEqual(log.texts(), seen);
	rmSync(main);
	log.refresh(["/private"]);
	assert.deepEqual(log.texts(), seen);
	log.write("--work-app--/2026_priv.jsonl", header("priv", 0) + user("a", 1, "moved"));
	log.refresh(["/private"]);
	assert.deepEqual(log.texts("text LIKE 'private%'"), ["private detail", "private brief"], "its main session is here, and is not excluded");
	rmSync(join(log.root, "--work-app--/2026_priv.jsonl"));
	log.refresh([]);
	assert.deepEqual(log.texts("text LIKE 'private%'"), ["private detail", "private brief"]);
});

test("a fork of an excluded session stays out, through any number of forks", (t) => {
	const log = index(t);
	const from = (path: string): Record<string, unknown> => ({ parentSession: join(log.root, path) });
	const origin = log.write("--private--/2026-01-01_priv.jsonl", header("priv", 0, { cwd: "/private" }) + user("a", 1, "private words"));
	// The names put each fork before its origin.
	log.write("--b--/2026-01-02_fork1.jsonl", header("fork1", 2, from("--private--/2026-01-01_priv.jsonl")) + user("a", 1, "private words") + user("b", 3, "more"));
	log.write("--a--/2026-01-03_fork2.jsonl", header("fork2", 4, from("--b--/2026-01-02_fork1.jsonl")) + user("a", 1, "private words"));
	log.write("subagents/fork2/2026_kid.jsonl", header("kid", 5) + user("c", 6, "private brief"));
	log.write("--a--/2026-01-04_near.jsonl", header("near", 6, from(MAIN)) + user("d", 7, "public"));
	log.refresh(["/private"]);
	assert.deepEqual(log.texts(), ["public"]);
	log.refresh([]);
	assert.equal(log.texts().length, 6);
	log.refresh(["/private"]);
	assert.deepEqual(log.texts(), ["public"]);
	rmSync(origin);
	log.refresh(["/private"]);
	assert.deepEqual(log.hits("private").length, 2, "nothing tells any more where the fork came from");
});

test("a fork stays out also when its origin was renamed, lies elsewhere or can't be read", { skip: process.getuid?.() === 0 || process.platform === "win32" }, (t) => {
	const log = index(t);
	const PRIVATE = { cwd: "/private" }, exclude = ["/private", join(log.dir, "vault")];
	const fork = (id: string, parentSession: string): void => { log.write(`--work-app--/2026_${id}.jsonl`, header(id, 2, { parentSession }) + user("a", 1, "private words")); };
	fork("renamed", log.write("--private--/private notes.jsonl", header("priv", 0, PRIVATE) + user("a", 1, "private words")));
	const elsewhere = join(log.dir, "elsewhere"), vault = join(log.dir, "vault");
	for (const folder of [elsewhere, vault]) mkdirSync(folder);
	writeFileSync(join(elsewhere, "2026_far.jsonl"), header("far", 0, PRIVATE));
	fork("far-fork", join(elsewhere, "2026_far.jsonl"));
	writeFileSync(join(elsewhere, "2026_between.jsonl"), header("between", 0, { parentSession: join(elsewhere, "2026_far.jsonl") }));
	fork("far-fork-of-fork", join(elsewhere, "2026_between.jsonl"));
	fork("vault-fork", join(vault, "2026_gone.jsonl"));
	symlinkSync(vault, join(log.dir, "link"));
	fork("link-fork", join(log.dir, "link", "2026_gone.jsonl"));
	const closed = log.write("--private--/2026_closed.jsonl", header("closed", 0, PRIVATE));
	fork("closed-fork", closed);
	writeFileSync(join(elsewhere, "2026_public.jsonl"), header("public"));
	fork("public-fork", join(elsewhere, "2026_public.jsonl"));
	const sessions = (): unknown[] => log.db.prepare("SELECT session FROM sessions").all().map(({ session }) => session);
	log.refresh(exclude);
	assert.deepEqual(sessions(), ["public-fork"]);
	chmodSync(closed, 0);
	log.refresh(exclude);
	assert.deepEqual(sessions(), ["public-fork"]);
	assert.equal(survey(log.db, { root: log.root, exclude }).stale, false);
	log.refresh();
	assert.equal(sessions().length, 8);
});

test("a file that was written again and is longer than before counts as old text to take out", (t) => {
	const log = index(t);
	const file = log.write(MAIN, header("main") + user("a", 1, "marzipan password"));
	log.refresh();
	writeFileSync(file, header("main") + user("a", 1, "REDACTED ".repeat(50)));
	const source: Source = { root: log.root, exclude: [] };
	assert.equal(survey(log.db, source).messagesOut, 1);
	log.append(MAIN, "");
	log.write("--work-app--/2026_new.jsonl", header("new") + user("b", 1, "new"));
	assert.equal(refresh(log.db, source, { quick: { bytes: 10, messages: 10 } }), undefined);
	assert.deepEqual(log.texts(), []);
});

test("a folder that was reached through a link is excluded by its real path too, also when it is away", { skip: process.platform === "win32" }, (t) => {
	const log = index(t);
	const real = join(log.dir, "vol", "private"), link = join(log.dir, "home");
	mkdirSync(real, { recursive: true });
	symlinkSync(join(log.dir, "vol"), link);
	log.write(MAIN, header("main", 0, { cwd: join(link, "private", "case") }) + user("a", 1, "private words"));
	log.refresh([real]);
	assert.deepEqual(log.texts(), []);
	renameSync(join(log.dir, "vol"), join(log.dir, "away"));
	log.refresh([real]);
	assert.deepEqual(log.texts(), []);
});

test("messages are taken out in parts, and a removal that was stopped goes on or is undone", (t) => {
	const log = index(t);
	const texts = Array.from({ length: 7 }, (_, i) => `private ${i}`);
	log.write("--private--/2026_priv.jsonl", header("priv", 0, { cwd: "/private" }) + texts.map((text, i) => user(`p${i}`, i, text)).join(""));
	log.write(MAIN, header("main") + user("a", 1, "public"));
	log.refresh();
	const out: Source = { root: log.root, exclude: ["/private"] }, stop = new Error("stopped");
	assert.equal(survey(log.db, out).messagesOut, 7);
	assert.equal(refresh(log.db, out, { quick: { bytes: 1_000_000, messages: 6 } }), undefined);
	assert.equal(survey(log.db, out).messagesOut, 7, "too much for a call");
	const stopped = (): void => assert.throws(() => refresh(log.db, out, { commitMessages: 3, onCommit: () => { throw stop; } }), stop);
	stopped();
	assert.equal(survey(log.db, out).messagesOut, 4);
	log.refresh();
	assert.deepEqual(log.texts(), ["public", ...texts]);
	stopped();
	stopped();
	log.refresh(["/private"]);
	assert.deepEqual(log.texts(), ["public"]);
	contents(log.db);
});

test("a file that another replaces between the reading of its header and of its messages is read again", (t) => {
	const log = index(t);
	for (const id of ["one", "two"]) log.write(`--work-app--/2026_${id}.jsonl`, header(id) + user(id, 1, "public"));
	const source: Source = { root: log.root, exclude: ["/private"] };
	let replaced = "";
	refresh(log.db, source, { commitEvery: 1, onCommit: () => {
		if (replaced) return;
		replaced = ["one", "two"].find((id) => log.db.prepare("SELECT 1 FROM sessions WHERE session = ?").get(id) === undefined) ?? assert.fail("both are read");
		log.write(`--work-app--/2026_${replaced}.jsonl`, header(replaced, 0, { cwd: "/private" }) + user(replaced, 1, "private words"));
	} });
	assert.deepEqual(log.texts(), ["public"]);
	log.refresh(source.exclude);
	assert.deepEqual(log.texts(), ["public"]);
	log.refresh();
	assert.equal(log.texts("text = 'private words'").length, 1);
});

test("an index that is half way to other exclusions answers for none", (t) => {
	const log = index(t);
	log.write(MAIN, header("main") + user("a", 1, "public"));
	for (const id of ["p1", "p2"]) log.write(`--private--/2026_${id}.jsonl`, header(id, 0, { cwd: "/private" }) + user(id, 1, "private words"));
	log.refresh(["/private"]);
	const stop = new Error("stopped");
	assert.throws(() => refresh(log.db, { root: log.root, exclude: [] }, { commitEvery: 1, onCommit: () => { throw stop; } }), stop);
	assert.equal(log.hits("private").length, 1);
	assert.equal(survey(log.db, { root: log.root, exclude: ["/private"] }).complete, false);
	log.refresh(["/private"]);
	assert.deepEqual(log.texts(), ["public"]);
});

test("a line that is too long for a message is passed over", (t) => {
	const log = index(t);
	log.write(MAIN, header("main") + user("a", 1, "x".repeat(33 * 1024 * 1024)) + user("b", 2, "after it"));
	log.refresh();
	assert.deepEqual(log.texts(), ["after it"]);
});

test("removed text does not stay in the file", (t) => {
	const log = index(t);
	const file = log.write(MAIN, header("main") + user("a", 1, "zanzibar ".repeat(2_000)));
	log.write("--work-app--/other.jsonl", header("other") + user("b", 1, "kept"));
	log.refresh();
	rmSync(file);
	log.refresh();
	closeIndex(log.db);
	const db = join(log.dir, "index.db");
	assert.ok(!existsSync(`${db}-wal`) || statSync(`${db}-wal`).size === 0);
	assert.ok(!readFileSync(db, "latin1").includes("zanzibar"));
	log.db.open();
});

test("a refresh with too much to read does nothing", (t) => {
	const log = index(t);
	log.write(MAIN, header("main") + user("a", 1, "one"));
	const source = { root: log.root, exclude: [] };
	assert.equal(refresh(log.db, source, { quick: { bytes: 10, messages: 10 } }), undefined);
	assert.deepEqual(log.texts(), []);
	assert.equal(survey(log.db, source).complete, false);
});

test("a stopped build goes on where it was, and says how far it is", (t) => {
	const log = index(t);
	for (let i = 0; i < 6; i++) log.write(`--work-app--/${i}.jsonl`, header(`s${i}`, i) + user(`m${i}`, 10 + i, `text ${i}`));
	const stop = new Error("stopped");
	const seen: number[] = [];
	assert.throws(() => refresh(log.db, { root: log.root, exclude: [] }, { commitEvery: 1, onCommit: ({ files }) => { seen.push(files); if (files === 3) throw stop; } }), stop);
	assert.deepEqual(seen, [1, 2, 3]);
	assert.equal(JSON.parse(readMeta(log.db, "progress") ?? "{}").files, 3);
	const left = survey(log.db, { root: log.root, exclude: [] });
	assert.deepEqual([left.complete, left.changed.length], [false, 3]);
	log.refresh();
	assert.equal(survey(log.db, { root: log.root, exclude: [] }).stale, false);
	assert.equal(survey(log.db, { root: log.root, exclude: [] }).complete, true);
	assert.equal(survey(log.db, { root: log.root, exclude: ["/x"] }).complete, false, "an index made for other exclusions may not answer");
	assert.equal(log.texts().length, 6);
});
