// The worker thread of page-thread.ts: one page at a time, one answer for each.
// Plain JavaScript, because Node strips no types below node_modules, where an
// npm install puts this folder; the hook does it for the modules imported here.
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { parentPort } from "node:worker_threads";

// Nothing here prints: Node's warnings and a parser's messages would land in the TUI,
// and output that nobody reads keeps the process alive while this worker lives.
for (const stream of [process.stdout, process.stderr]) stream.write = () => true;

const HERE = new URL(".", import.meta.url).href;
registerHooks({
	load: (url, context, next) => url.startsWith(HERE) && url.endsWith(".ts")
		? { format: "module", shortCircuit: true, source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8")) }
		: next(url, context),
});

const { webFromHtml } = await import("./page-text.ts");
parentPort.on("message", ({ html, url, note }) => {
	let answer;
	try {
		answer = { value: webFromHtml(html, url, note) };
	} catch (error) {
		answer = { error: error instanceof Error ? error.message : String(error) };
	}
	parentPort.postMessage(answer);
});
parentPort.postMessage({ ready: true });
