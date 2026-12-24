/** A large page is read on a worker thread, so the session and its other agents go on meanwhile. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { pullWeb, webFromHtml } from "../lib/link-context/adapters/web.ts";
import { PageThread } from "../lib/link-context/page-thread.ts";
import { context, fakeFetch, html } from "./support/link-fetch.ts";

const LIB = new URL("../lib/link-context/", import.meta.url);
const WORKER = new URL("page-worker.mjs", LIB);

/** A document viewer's page: each text fragment in its own placed span. */
const viewer = (pages: number, word = "fragment") => `<html><head><title>Viewer</title></head><body><main>${Array.from({ length: pages }, (_, page) =>
	`<div class="page">${Array.from({ length: 100 }, (_, i) => `<span class="a" style="left:${i}px;top:${page}px">${word} ${page}x${i}<span class="w1"></span></span>`).join("")}</div>`).join("")}</main></body></html>`;

/** The result of `work`, and how often a timer of this thread ran before it came. */
async function ticks<T>(work: Promise<T>): Promise<[T, number]> {
	let count = 0;
	const timer = setInterval(() => count++, 1);
	try {
		return [await work, count];
	} finally {
		clearInterval(timer);
	}
}

test("a large page is read off the main thread, with the same result", async () => {
	const page = viewer(60);
	const { fetcher } = fakeFetch(html("e.test/doc", page));
	const [pulled, count] = await ticks(pullWeb("https://e.test/doc", context(fetcher)));
	assert.deepEqual(pulled, webFromHtml(page, "https://e.test/doc"));
	assert.match(pulled.markdown, /fragment 59x99/);
	assert.ok(count >= 5, `this thread ran ${count} timers during the read`);
});

test("an abort stops the read at once, and the next page is still read", async () => {
	const thread = new PageThread(WORKER);
	const controller = new AbortController();
	const order: string[] = [];
	const slow = assert.rejects(thread.read({ html: viewer(400), url: "https://e.test/slow" }, controller.signal), /stop now/).then(() => order.push("slow"));
	const waiting = new AbortController();
	const dropped = assert.rejects(thread.read({ html: viewer(1), url: "https://e.test/dropped" }, waiting.signal), /not needed/).then(() => order.push("dropped"));
	const next = thread.read({ html: viewer(2, "second"), url: "https://e.test/next" }).then((pulled) => {
		order.push("next");
		return pulled;
	});
	waiting.abort(new Error("not needed"));
	await dropped;
	controller.abort(new Error("stop now"));
	await slow;
	assert.match((await next).markdown, /second 1x99/);
	assert.deepEqual(order, ["dropped", "slow", "next"]);
	await assert.rejects(thread.read({ html: "", url: "https://e.test/late" }, controller.signal), /stop now/);
});

test("an error of the reader reaches the caller, and the worker goes on", async () => {
	const thread = new PageThread(WORKER);
	await assert.rejects(thread.read({ html: "<p>no title</p>", url: "not a url" }), /Invalid URL/);
	assert.match((await thread.read({ html: viewer(1), url: "https://e.test/" })).markdown, /fragment 0x99/);
});

test("without a worker, pages are read on this thread", async () => {
	const thread = new PageThread(new URL("file:///nowhere/page-worker.mjs"));
	const job = { html: viewer(1), url: "https://e.test/", note: "_A note._" };
	const expected = webFromHtml(job.html, job.url, job.note);
	assert.deepEqual(await Promise.all([thread.read(job), thread.read(job)]), [expected, expected]);
	assert.deepEqual(await thread.read(job), expected);
});

test("when no thread can start, pages are read on this thread, and none waits for ever", async () => {
	// Node refuses such an address in `new Worker` itself, as it does when the system has no thread left.
	const thread = new PageThread(new URL("https://e.test/page-worker.mjs"));
	const job = { html: viewer(1), url: "https://e.test/" };
	const expected = webFromHtml(job.html, job.url);
	assert.deepEqual(await Promise.all([thread.read(job), thread.read(job)]), [expected, expected]);
	assert.deepEqual(await thread.read(job), expected);
});

test("a page that takes too long gives an error, and the next page is still read", async () => {
	const endless = `import { parentPort } from "node:worker_threads";
		parentPort.on("message", ({ url }) => { if (url.endsWith("/endless")) while (true); parentPort.postMessage({ value: { title: url } }); });
		parentPort.postMessage({ ready: true });`;
	const thread = new PageThread(new URL(`data:text/javascript,${encodeURIComponent(endless)}`), 3_000);
	const stuck = assert.rejects(thread.read({ html: "", url: "https://e.test/endless" }), /took more than 3 seconds/);
	const next = thread.read({ html: "", url: "https://e.test/next" });
	await stuck;
	assert.equal((await next).title, "https://e.test/next");
});

test("the worker runs from node_modules, where Node strips no types itself", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "page-thread-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const modules = join(root, "node_modules");
	const lib = join(modules, "pi-extras/lib/link-context");
	mkdirSync(join(modules, "pi-extras"), { recursive: true });
	cpSync(fileURLToPath(LIB), lib, { recursive: true });
	cpSync(fileURLToPath(new URL("../package.json", import.meta.url)), join(modules, "pi-extras/package.json"));
	const parser = createRequire(import.meta.url).resolve("node-html-parser/package.json");
	symlinkSync(join(parser, ".."), join(modules, "node-html-parser"), "dir");
	const worker = new Worker(pathToFileURL(join(lib, "page-worker.mjs")), { execArgv: [], stdout: true, stderr: true });
	t.after(() => worker.terminate());
	const next = () => new Promise((resolve, reject) => {
		worker.once("message", resolve);
		worker.once("error", reject);
	});
	assert.deepEqual(await next(), { ready: true });
	const job = { html: viewer(1), url: "https://e.test/" };
	const answer = next();
	worker.postMessage(job);
	assert.deepEqual(await answer, { value: webFromHtml(job.html, job.url) });
});

test("copies of the module share one worker, which does not keep the process alive", () => {
	const child = spawnSync(process.execPath, ["--input-type=module"], {
		encoding: "utf8",
		// Less than the 30 seconds after which an idle worker ends by itself.
		timeout: 20_000,
		input: `
			import { Worker } from "node:worker_threads";
			const threads = new Set();
			const post = Worker.prototype.postMessage;
			Worker.prototype.postMessage = function (...args) { threads.add(this.threadId); return post.apply(this, args); };
			const first = await import("${new URL("page-thread.ts", LIB).href}");
			const second = await import("${new URL("page-thread.ts", LIB).href}?copy=2");
			const page = "<title>Long</title><p>" + "word ".repeat(10000) + "</p>";
			const read = await Promise.all([first, second].map((copy) => copy.readPage({ html: page, url: "https://e.test/" })));
			console.log(JSON.stringify([first.readPage !== second.readPage, read.map((pulled) => pulled.title), threads.size]));
		`,
	});
	assert.equal(child.status, 0, `${child.error ?? ""}${child.stderr}`);
	assert.equal(child.stderr, "");
	assert.deepEqual(JSON.parse(child.stdout), [true, ["Long", "Long"], 1]);
});
