import assert from "node:assert/strict";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

import { agentRoot } from './support/pi-runtime.mjs';
const { createJiti } = createRequire(join(agentRoot, "package.json"))("jiti");
const jiti = createJiti(import.meta.url, {
	alias: {
		"../lib/extras-config.ts": fileURLToPath(new URL("./fixtures/phase-config.mjs", import.meta.url)),
		[fileURLToPath(new URL("../lib/extras-config.ts", import.meta.url))]: fileURLToPath(new URL("./fixtures/phase-config.mjs", import.meta.url)),
		"@earendil-works/pi-coding-agent": fileURLToPath(new URL("./fixtures/phase-editor-api.mjs", import.meta.url)),
		"@earendil-works/pi-tui": createRequire(join(agentRoot, "package.json")).resolve("@earendil-works/pi-tui"),
	},
});
const phaseSpinner = await jiti.import("../extensions/phase-spinner.ts", { default: true });
const { TopBorderLink } = await jiti.import("../lib/top-border.ts");
const { MODE_SPINNERS, REDUCED_FRAME, slotGlyph } = await jiti.import("../lib/band/glyph.ts");
const { DISPLAY_SETTINGS_EVENT, FOLD_LIVE_EVENT, RUN_PHASE_EVENT, WORKING_STATUS_EVENT } = await jiti.import("../lib/extras-config.ts");
const { motionTime } = await jiti.import("../lib/band/clock.ts");
const { liveRow, offerLiveRow } = await jiti.import("../lib/live-row.ts");
const { CHAIN_STEP_EVENT } = await jiti.import("../lib/chain/run.ts");
const { foregroundAnsi } = await jiti.import("@earendil-works/pi-tui");
const { renderPiWave } = await jiti.import("../lib/cc-phase.ts");
const quietTheme = await jiti.import("./support/quiet-theme.ts");
const decision = await jiti.import("../lib/cache-compaction/decision.ts");
const waveGlyph = renderPiWave(200, { fg: (_tone, text) => text });
function assertNoWave(h, at, expected) {
	const row = h.render(at)[0];
	assert.ok(!row.startsWith(`─ ${waveGlyph} `), "no PI_WAVE glyph in the divider");
	assert.match(row, expected);
}

/** Pi's interactive layout: transcript, queued messages, status, widgets, editor, widgets, footer. */
function piLayout() {
	const box = () => ({ children: [], lines: [], render() { return [...this.lines]; } });
	const children = Array.from({ length: 7 }, box);
	children[0].children.push(box(), box(), box());
	return { children, document: children[0], queue: children[1], editorBox: children[4] };
}

const {setVerbs}=await import("./fixtures/phase-config.mjs");
function harness(t, events, { layout, nativeStatus = false, theme, verbs = "playful", sessionId, thinkingLevel, mode = "tui", readMs = 0 } = {}) {
 setVerbs(verbs);
	let now = 0;
	let idle = false;
	let pending = false;
	// Real time goes on while a line is drawn: each reading can cost `readMs`.
	t.mock.method(performance, "now", () => (now += readMs));
	const handlers = new Map();
	const entries = [];
	phaseSpinner({ on: (name, handler) => handlers.set(name, handler), events, registerEntryRenderer() {}, ...(thinkingLevel ? { getThinkingLevel: () => thinkingLevel } : {}), appendEntry: (type, data) => entries.push({type, data}) });
	const forwarded = [];
	const indicators = [];
	let shown;
	// Pi's own editor draws the status it is given in its top border.
	const base = {
		render: width => [nativeStatus && shown ? `─ ${shown.renderInBorder()} ─` : "─".repeat(width), "input"], getText: () => "", invalidate() {},
		setWorkingStatusIndicator: indicator => { forwarded.push(indicator); shown = indicator; },
	};
	let factory = () => base;
	const ctx = {
		mode,
		...(sessionId !== undefined ? { sessionManager: { getSessionId: () => sessionId } } : {}),
		isIdle: () => idle,
		hasPendingMessages: () => pending,
		ui: {
			getEditorComponent: () => factory,
			setEditorComponent: value => { factory = value; },
			setWorkingIndicator: options => indicators.push(options),
			theme: theme ?? { fg: (_tone, text) => text },
		},
	};
	const emit = (name, event = {}, at = now) => { now = at; if(name==="agent_start")idle=false; handlers.get(name)(event, ctx); };
	emit("session_start");
	let renders = 0;
	const requestRender = () => { renders++; };
	const tui = layout ? { requestRender, children: layout.children } : { requestRender };
	const editor = factory(tui, { borderColor: text => text }, {});
	layout?.editorBox.children.push(editor);
	t.after(() => emit("session_shutdown"));
	const update = (kind, delta, at) => emit("message_update", {
		assistantMessageEvent: { type: kind, delta }, message: { role: "assistant", content: [] },
	}, at);
	const finish = (output, at) => emit("message_end", {
		message: { role: "assistant", usage: { output }, stopReason: "stop" },
	}, at);
	// Pi clears the embedded indicator before showing each replacement.
	const show = (indicator, at = now) => {
		now = at;
		editor.setWorkingStatusIndicator(undefined);
		if (indicator) editor.setWorkingStatusIndicator(indicator);
	};
	return {
		emit, update, finish, show, forwarded, indicators, entries,
		escape: () => editor.decoration.onEscape(),
		setIdle: value => { idle = value; }, setPending: value => { pending = value; },
		get renders() { return renders; },
		advance: (at, ms) => { now = at; t.mock.timers.tick(ms); },
		render: (at = now) => { now = at; return editor.render(120); },
  renderAtWidth: (width,at=now)=>{now=at;return editor.render(width);},
		/** What shows between the transcript's last row and the status line: the document's end, then Pi's queue. */
		queue: (at = now, width = 120) => { now = at; return [...layout.document.children.slice(3).flatMap((child) => child.render(width)), ...layout.queue.render(width)]; },
		/** The row the transcript puts under a live folded line. */
		row: (at = now, width = 120) => { now = at; return [...liveRow(width)]; },
		settle: () => { idle = true; emit("agent_settled"); },
	};
}

test("live status stays in the divider, and the thinking tail is the transcript's end, not the queue's start",t=>{
 const events=eventBus(),layout=piLayout(),h=harness(t,events,{layout,verbs:null});h.render();h.emit("agent_start");
 h.emit("before_provider_request",{},1000);layout.queue.lines=QUEUED;
 assert.deepEqual(h.queue(),QUEUED);assert.match(h.render()[0],/Sending request… 00:00\.0 ↑/);
 events.emit(DISPLAY_SETTINGS_EVENT,{hidesLiveThinking:true});h.update("thinking_delta","thought ".repeat(200)+"newest",2000);
 const queue=h.queue(5000);assert.deepEqual(queue.slice(-QUEUED.length),QUEUED);assert.ok(queue.some(line=>line.includes("newest")));
 assert.deepEqual(layout.queue.render(120),QUEUED,"Pi keeps the queue at the bottom of the screen, so nothing of the thinking is in it");
 assert.ok(!queue.some(line=>line.includes("… (")),"no phase caption in the transcript area");
 for(const width of [80,130]){const row=h.renderAtWidth(width,15000)[0];assert.match(row,/Still thinking…/);assert.equal((row.match(/Time /g)??[]).length,1);assert.ok(!/\(\d+s/.test(row));}
});

test("while a folded line is live, the status line drops its spinner and the space it took, and its word holds still; it takes them back when the line settles", t => {
	const events = eventBus(), h = harness(t, events, { verbs: null });
	h.render(); h.emit("agent_start"); h.emit("before_provider_request", {}, 1000);
	h.update("thinking_delta", "plan", 2000);
	const slot = (row) => row.slice(0, row.indexOf("Thinking…"));
	assert.match(slot(h.render()[0]), /[\u2801-\u28ff]/, "its helix turns");
	events.emit(FOLD_LIVE_EVENT, { live: true });
	const yielded = h.render()[0];
	assert.match(yielded, /Thinking… 00:0/, "its words and clock stay");
	assert.doesNotMatch(slot(yielded), /[\u2800-\u28ff]/, "no spinner, not even a still one");
	assert.match(slot(yielded), /─ $/, "the word follows the divider's dash, with no blank slot");
	events.emit(FOLD_LIVE_EVENT, { live: false });
	assert.match(slot(h.render()[0]), /[\u2801-\u28ff]/, "the line settled: the helix is back");
});

test("the state behind the status line is told to the folded line on each change, and only then", t => {
	const events = eventBus(), told = [];
	events.on(RUN_PHASE_EVENT, value => told.push(value.phase));
	const h = harness(t, events, { verbs: null });
	h.render(); told.length = 0;
	h.emit("agent_start"); h.emit("before_provider_request", {}, 1000);
	assert.deepEqual(told, ["wait"], "preparing, sending and waiting are one state there");
	h.update("thinking_start", undefined, 2000);
	assert.match(h.render()[0], /Thinking…/);
	assert.deepEqual(told, ["wait", "think"], "thinking counts from its start, before it has text");
	h.update("toolcall_start", undefined, 3000);
	h.emit("tool_execution_start", { toolCallId: "s", toolName: "codemode", args: {} }, 4000);
	h.emit("tool_execution_start", { toolCallId: "s/1", toolName: "bash", args: {}, parentToolCallId: "s" }, 4100);
	h.emit("tool_execution_end", { toolCallId: "s/1", toolName: "bash" }, 4200);
	h.emit("tool_execution_end", { toolCallId: "s", toolName: "codemode" }, 4300);
	h.emit("tool_execution_update", { toolCallId: "s/1", toolName: "bash" }, 4350);
	assert.doesNotMatch(h.render()[0], /Running/, "output that arrives after its call ended does not bring the call back");
	h.update("thinking_start", undefined, 5000);
	assert.deepEqual(told, ["wait", "think", "tool", "run", "wait", "think"]);
	h.emit("tool_execution_start", { toolCallId: "p", toolName: "subagent", args: { wait: true } }, 6000);
	h.emit("tool_execution_end", { toolCallId: "p", toolName: "subagent" }, 6100);
	h.update("text_start", undefined, 7000);
	assert.deepEqual(told.slice(6), ["peer", "wait", "tool"], "a reply that has no visible words yet: the status line says Writing reply");
	h.finish(1, 8000); h.emit("agent_end"); h.settle();
	assert.equal(told.at(-1), undefined);
});

test("a label from another extension gives way once the model thinks, even with no text yet", t => {
	const events = eventBus(), h = harness(t, events, { verbs: null });
	h.render(); h.emit("agent_start"); h.emit("before_provider_request", {}, 1000);
	events.emit(WORKING_STATUS_EVENT, { message: "Waiting for 5 background tasks" });
	assert.match(h.render(1500)[0], /Waiting for 5 background tasks/);
	h.update("thinking_start", undefined, 2000);
	assert.match(h.render()[0], /Thinking…/);
	assert.doesNotMatch(h.render()[0], /background tasks/);
});

test("the folded line waits while another extension's label for a wait is up, whatever came before it", t => {
	const events = eventBus(), told = [];
	events.on(RUN_PHASE_EVENT, value => told.push(value.phase));
	const h = harness(t, events, { verbs: null });
	h.render(); h.emit("agent_start"); h.emit("before_provider_request", {}, 1000);
	h.update("thinking_start", undefined, 2000); h.update("thinking_delta", "plan", 2100);
	assert.equal(told.at(-1), "think");
	events.emit(WORKING_STATUS_EVENT, { message: "Waiting for 5 background tasks" });
	assert.match(h.render(3000)[0], /Waiting for 5 background tasks/);
	assert.equal(told.at(-1), "peer");
	h.update("thinking_delta", " more", 4000);
	assert.match(h.render()[0], /Thinking…/);
	assert.equal(told.at(-1), "think", "the label went, and both say so");
	events.emit(WORKING_STATUS_EVENT, { message: "Waiting for 1 subagent" });
	events.emit(WORKING_STATUS_EVENT, {});
	assert.equal(told.at(-1), "think", "taken back by its sender");
});

test("new characters of the live thinking tail show brighter, then fade; reduced motion keeps them dim", t => {
	const theme = { fg: (_tone, text) => text, getFgAnsi: key => (key === "text" ? "\x1b[38;2;240;240;240m" : "\x1b[38;2;100;100;100m"), getColorMode: () => "truecolor" };
	const bright = "\x1b[38;2;240;240;240m";
	for (const motion of ["full", "reduced"]) {
		const events = eventBus(), layout = piLayout(), h = harness(t, events, { layout, verbs: null, theme });
		h.render(); h.emit("agent_start"); h.emit("before_provider_request", {}, 1000);
		events.emit(DISPLAY_SETTINGS_EVENT, { hidesLiveThinking: true, motion });
		h.update("thinking_delta", "thought thought ", 2000);
		h.queue(2000);
		h.update("thinking_delta", "newest ", 2100);
		const lit = h.queue(2100).join("\n");
		assert.equal(lit.includes(`${bright} newest`), motion === "full", `${motion}: ${JSON.stringify(lit.slice(-60))}`);
		assert.ok(!h.queue(5000).join("\n").includes(bright), `${motion}: faded`);
	}
});

test("a compaction shows a live purple band at the end of the transcript, then hands off, or turns gray for a moment when cancelled", t => {
	const { quiet } = quietTheme;
	const { COMPACTION_PROGRESS_EVENT } = decision;
	const plain = lines => lines.map(line => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd()).filter(Boolean);
	t.mock.timers.enable({ apis: ["setInterval"] });
	for (const end of ["done", "cancelled"]) {
		const events = eventBus(), layout = piLayout(), h = harness(t, events, { layout, verbs: null, theme: quiet() });
		h.render();
		h.emit("session_before_compact", { reason: "threshold", preparation: { tokensBefore: 182_000 }, signal: new AbortController().signal }, 1000);
		assert.match(plain(h.queue(7200))[0], /compaction auto +182k   6\.2s$/);
		events.emit(COMPACTION_PROGRESS_EVENT, { sessionId: "s", text: "## Goal\nShip it.", chars: 16 });
		assert.ok(plain(h.queue(7300)).some(line => line.endsWith("Ship it.▍")), "the newest summary lines");
		if (end === "done") {
			h.emit("session_compact", { reason: "threshold", compactionEntry: {} }, 8000);
			assert.deepEqual(h.queue(8000), [], "the final band in the transcript takes its place");
		} else {
			h.emit("session_compact_failed", { reason: "threshold", aborted: true }, 8000);
			assert.match(plain(h.queue(8100))[0], /compaction auto +cancelled   7\.0s$/);
			assert.equal(plain(h.queue(8100)).length, 1);
			const before = h.renders;
			h.advance(10_100, 2_000);
			assert.ok(h.renders > before, "the frame without it is asked for");
			assert.deepEqual(h.queue(), [], "gone after a moment");
			const rests = h.renders;
			h.advance(12_100, 2_000);
			assert.equal(h.renders, rests, "and then nothing more");
		}
	}
});

test("the step stopwatch resets at phase/call/tool-title boundaries, not thinking wordings", t => {
	const h = harness(t, eventBus(), { layout: piLayout(), verbs: null });
	h.render(); h.emit("agent_start");
	h.emit("before_provider_request", {}, 100);
	assert.match(h.render(1300)[0], /Sending request… 00:01\.2/);
	h.emit("after_provider_response", { status: 200 }, 1500);
	h.emit("message_start", { message: { role: "assistant" } }, 1700);
	assert.match(h.render(1900)[0], /Waiting for the model… 00:00\.4/);
	h.update("thinking_delta", "first", 2000);
	assert.match(h.render(3400)[0], /Thinking… 00:01\.4/);
	h.update("thinking_delta", "more", 16000);
	assert.match(h.render(17000)[0], /Still thinking… 00:15\.0/);
	assert.match(h.render(48000)[0], /Deep in thought… 00:46\.0/);
	h.update("text_delta", "reply", 50000);
	assert.match(h.render(51200)[0], /Writing reply… 00:01\.2/);
	const call = (type, name, at) => h.emit("message_update", {
		assistantMessageEvent: { type, delta: "{}" }, message: { role: "assistant", content: [{ type: "toolCall", name }] },
	}, at);
	call("toolcall_start", "bash", 52000); call("toolcall_delta", "bash", 52300);
	assert.match(h.render(52600)[0], /Writing a command… 00:00\.6/);
	call("toolcall_start", "bash", 53000);
	assert.match(h.render(53200)[0], /Writing a command… 00:00\.2/);
	h.emit("message_update", { assistantMessageEvent: { type: "toolcall_delta", delta: "{}" }, message: { role: "assistant", content: [{ type: "toolCall", name: "write", arguments: { path: "docs/main.md" } }] } }, 53300);
	assert.match(h.render(53400)[0], /Writing main\.md… /);
	h.emit("tool_execution_start", { toolCallId: "a", toolName: "bash" }, 54000);
	assert.match(h.render(56000)[0], /Running bash… 00:02\.0/);
	h.emit("tool_execution_start", { toolCallId: "b", toolName: "read", args: { path: "lib/a.ts" } }, 57000);
	assert.match(h.render(57100)[0], /Running 2 tools… 00:00\.1/);
	h.emit("tool_execution_end", { toolCallId: "a", toolName: "bash" }, 58000);
	h.emit("tool_execution_update", {}, 58500);
	assert.match(h.render(59000)[0], /Reading a\.ts… 00:01\.0/);
	h.emit("tool_execution_end", { toolCallId: "b", toolName: "read" }, 59500);
	h.emit("tool_execution_start", { toolCallId: "c", toolName: "bash", args: { command: "npm test" } }, 59500);
	assert.match(h.render(59600)[0], /Running the tests… 00:00\.1/);
	h.emit("before_provider_request", {}, 60000);
	h.emit("before_provider_request", {}, 62000);
	assert.match(h.render(62300)[0], /Sending request… 00:00\.3/);
});

test("a numeric tool name cannot alias a parallel-tool count in the step clock", t => {
	const h = harness(t, eventBus(), { verbs: null });
	h.emit("agent_start");
	h.emit("tool_execution_start", { toolCallId: "a", toolName: "2" }, 1000);
	assert.match(h.render(2000)[0], /Running 2… 00:01\.0/);
	h.emit("tool_execution_start", { toolCallId: "b", toolName: "read" }, 3000);
	assert.match(h.render(3200)[0], /Running 2 tools… 00:00\.2/);
});

test("Pi status clocks start with the event, while native retry countdowns need no extra clock", async t => {
	const h = harness(t);
	h.show(indicator("compaction", "Compacting context... (Esc to cancel)"), 1000);
	assert.match(h.render(12400)[0], /Compacting context 00:11\.4 Esc cancel/);
	assert.doesNotMatch(h.render()[0], /Time /);
	h.show(undefined); await Promise.resolve();
	h.show(indicator("branchSummary", "Summarizing branch..."), 13000);
	assert.match(h.render(13200)[0], /Summarizing branch 00:00\.2/);
	h.show(indicator("retry", "Retrying (1/3) in 4s... (Esc to cancel)"), 14000);
	const countdown = h.render(15000)[0];
	assert.match(countdown, /Retrying \(1\/3\) in 4s Esc cancel/);
	assert.equal((countdown.match(/\d\d:\d\d\.\d/g) ?? []).length, 0, "idle retries already have their countdown");
	h.show(indicator("retry", "Retrying (2/3)..."), 16000);
	assert.match(h.render(16200)[0], /Retrying \(2\/3\) 00:02\.2/);
});

test("a compaction label mentioning in Ns cannot suppress its step clock", t => {
	const h=harness(t);
	h.show(indicator("compaction","Compacting in 4s..."),1000);
	assert.match(h.render(1500)[0],/Compacting in 4s 00:00\.5/);
	assert.doesNotMatch(h.render()[0],/Time /);
});

test("unset verbs selects descriptive phases and worked-for metadata",t=>{
 const layout=piLayout(),h=harness(t,eventBus(),{layout,verbs:null});h.render();h.emit("agent_start");
 h.emit("before_provider_request",{},1000);assert.match(h.render()[0],/Sending request… 00:00\.0 ↑/);
 h.finish(20,41000);h.emit("agent_end");h.settle();
 assert.equal(h.entries[0].data.past,undefined);assert.equal(h.entries[0].data.elapsedMs,41000);
});

test("real extension wires stream timing to the live and retained editor border", t => {
	const h = harness(t);
	h.emit("agent_start");
	h.emit("turn_start");
	h.emit("before_provider_request", {}, 100);
	h.emit("after_provider_response", { status: 200 }, 300);
	h.emit("message_start", { message: { role: "assistant" } }, 400);
	h.update("text_start", undefined, 500);
	h.update("thinking_delta", "thinking", 900);
	h.update("text_delta", "answer", 2900);
	h.finish(100, 5000);
	assert.match(h.render()[0], /TPS 20\.4 ─ TTFT 0\.8s ─ Time 00:05\.0/);
	assert.doesNotMatch(h.render()[0], /Decode/);
	assert.equal(h.render()[1], "input");
	h.setPending(true);
	h.emit("agent_end");
	h.emit("agent_settled"); // Not idle yet: queued work/retry must keep the span.
	h.emit("agent_start", {}, 10000);
	h.setPending(false);
	h.emit("before_provider_request", {}, 11000);
	h.update("toolcall_delta", "{}", 13400);
	h.update("text_delta", "next", 14400);
	h.finish(100, 15000);
	assert.match(h.render()[0], /TPS 22\.5 ─ TTFT 0\.8–2\.4s ─ Time 00:15\.0/);
	assert.doesNotMatch(h.render()[0], /Decode/);
	h.settle();
	h.emit("input");
	assert.match(h.render()[0], /TPS 22\.5 ─ TTFT 0\.8–2\.4s ─ Last 00:15\.0/);
	assert.doesNotMatch(h.render()[0], /Decode/);
	h.emit("agent_start", {}, 20000);
	assert.match(h.render()[0], /Time 00:00\.0/);
	assert.doesNotMatch(h.render()[0], /TTFT|Decode|TPS|•/);
});

test("TPS follows the stream while it flows, then the prompt's average, which the end line keeps", t => {
	const h = harness(t);
	h.emit("agent_start");
	h.emit("turn_start");
	h.emit("before_provider_request", {}, 0);
	for (let at = 1000; at <= 3000; at += 20) h.update("text_delta", "x".repeat(12), at);
	assert.match(h.render(3000)[0], /TPS 150\.0 ─ TTFT 1\.0s/, "the latest second: 12 characters every 20 ms");
	for (let at = 3100; at <= 4000; at += 100) h.update("text_delta", "x".repeat(12), at);
	assert.match(h.render(4000)[0], /TPS {2}30\.0 ─ TTFT/, "it falls as soon as the stream slows");
	assert.doesNotMatch(h.render(5100)[0], /TPS/, "after a silent second it shows the average, and there is none yet");
	h.finish(600, 5200);
	assert.match(h.render(5200)[0], /TPS 115\.4 ─ TTFT/, "600 tokens over the 5.2 s request");
	h.settle();
	assert.ok(Math.abs(h.entries.at(-1).data.tps - 600 / 5.2) < 1e-9, "the end line keeps the average");
});

test("a tool call whose arguments the provider holds stays calm, and turns red once its arguments stop", t => {
	const red = "\x1b[31m", h = harness(t, undefined, { verbs: [], theme: { fg: (tone, text) => (tone === "error" ? red : "") + text } });
	h.emit("agent_start");
	h.emit("turn_start");
	h.emit("before_provider_request", {}, 0);
	h.update("text_delta", "I'll start a reviewer.", 1000);
	h.update("toolcall_start", undefined, 1200);
	assert.ok(!h.render(31000)[0].includes(red), "30 s with a started call and no arguments is not a stall");
	h.update("toolcall_delta", "{\"name\":\"range", 31500);
	assert.ok(h.render(42000)[0].includes(red), "arguments that stop for 10 s are a stall again");
	h.update("toolcall_start", undefined, 43000);
	h.update("toolcall_end", undefined, 44000);
	assert.ok(h.render(55000)[0].includes(red), "a call whose arguments came whole in its end, then silence, is a stall");
});

test("Pi's working loader is held still only once this row covers it, and moves again after the run", t => {
	const h = harness(t);
	h.emit("agent_start");
	h.emit("turn_start");
	assert.deepEqual(h.indicators, [], "nothing covers the loader yet");
	h.render();
	h.emit("before_provider_request", {}, 100);
	assert.deepEqual(h.indicators, [{ frames: [REDUCED_FRAME] }]);
	h.update("text_delta", "answer", 900);
	h.render();
	h.emit("message_start", { message: { role: "assistant" } }, 1000);
	assert.equal(h.indicators.length, 1, "held once per run");
	h.settle();
	assert.deepEqual(h.indicators, [{ frames: [REDUCED_FRAME] }, undefined]);
});

test("reload clears retained timing and tool messages cannot finalize a model sample", t => {
	const h = harness(t);
	h.emit("agent_start");
	h.emit("before_provider_request", {}, 100);
	h.update("text_delta", "first", 200);
	h.emit("message_end", { message: { role: "toolResult", usage: { output: 999 } } }, 500);
	h.update("text_delta", "last", 1200);
	h.finish(40, 3000);
	h.settle();
	h.emit("input");
	assert.match(h.render()[0], /TPS 13\.8 ─ TTFT 0\.1s ─ Last/);
	assert.doesNotMatch(h.render()[0], /Decode/);
	h.emit("session_start");
	assert.doesNotMatch(h.render()[0], /TTFT|Decode|TPS|Last|Time/);
});

// Pi's indicator paints its own spinner; only its words should reach the border.
function indicator(kind, message) {
	return {
		kind,
		setMessage(next) { message = next; },
		renderInBorder: () => `\x1b[36m⠋\x1b[39m \x1b[2m${message}\x1b[22m`,
		renderSpinnerInBorder: () => "\x1b[36m⠋\x1b[39m",
		dispose() {},
	};
}

const COMPACT_FRAMES = new RegExp(`^─ (?:${MODE_SPINNERS.compaction.frames.map(f => f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")}) `);
const RETRY_FRAMES = new RegExp(`^─ (?:${MODE_SPINNERS.retry.frames.map(f => f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")}) `);

test("compaction replaces the phase slot with its own spinner, timer, and Pi's label", async t => {
	const h = harness(t);
	h.emit("agent_start");
	h.emit("context", {}, 1000);
	h.show(indicator("compaction", "Auto-compacting... (Esc to cancel)"), 2000);
	const line = h.render(9300)[0];
	assert.match(line, /Auto-compacting 00:07\.3 Esc cancel /);
	assert.match(line, /Time 00:09\.3 ─$/);
	assert.match(line, COMPACT_FRAMES);
	assert.doesNotMatch(line, /⠋|Prep|\.\.\./);
	h.show(undefined, 9400);
	await Promise.resolve();
	assert.match(h.render()[0], /…/);
});

test("retry keeps one event timer across attempts and yields to live request phases", async t => {
	const h = harness(t);
	h.emit("agent_start");
	const first = indicator("retry", "Retrying (1/3) in 4s... (Esc to cancel)");
	h.show(first, 1000);
	first.setMessage("Retrying (1/3) in 2s... (Esc to cancel)");
	let line = h.render(3000)[0];
	assert.match(line, /Retrying \(1\/3\) in 2s Esc cancel /);
	assert.match(line, RETRY_FRAMES);
	h.emit("before_provider_request", {}, 5000);
	assert.match(h.render(5500)[0], /… sending request 00:00\.5 ↑ /);
	h.show(indicator("retry", "Retrying (2/3) in 8s... (Esc to cancel)"), 8000);
	await Promise.resolve();
	assert.match(h.render(9000)[0], /Retrying \(2\/3\) in 8s /);
	h.show(undefined, 9500);
	await Promise.resolve();
	h.show(indicator("retry", "Retrying (1/3) in 4s... (Esc to cancel)"), 20000);
	assert.match(h.render(20000)[0], /Retrying \(1\/3\)/);
});

test("manual compaction shows while idle and the working indicator stays hidden", t => {
	const h = harness(t);
	const working = indicator("working", "Working...");
	h.show(working, 0);
	assert.doesNotMatch(h.render()[0], /Working/);
	const compaction = indicator("compaction", "Compacting context... (Esc to cancel)");
	h.show(compaction, 100);
	assert.match(h.render(1600)[0], /Compacting context 00:01\.5 Esc cancel/);
	assert.doesNotMatch(h.render()[0], /Time /);
	assert.equal(h.forwarded.at(-1), compaction);
});

function eventBus() {
	const handlers = new Map();
	return {
		emit: (channel, data) => { for (const handler of handlers.get(channel) ?? []) handler(data); },
		on: (channel, handler) => {
			const set = handlers.get(channel) ?? new Set();
			set.add(handler);
			handlers.set(channel, set);
			return () => set.delete(handler);
		},
	};
}

test("a recording borrows the idle top row, but live runs and statuses keep it", async t => {
	const events = eventBus();
	const voice = new TopBorderLink(events, "voice", () => {});
	voice.set(true); // Already recording when the session starts: the spinner's hello must learn it.
	const h = harness(t, events);
	assert.equal(voice.peerActive, false);
	h.emit("agent_start");
	assert.equal(voice.peerActive, true, "a run is busy");
	assert.match(h.render()[0], /Time 00:00\.0/, "the live run keeps the row");
	h.finish(10, 1000);
	h.settle();
	h.emit("input");
	assert.equal(voice.peerActive, false);
	assert.equal(h.render()[0], "─".repeat(120), "the last-run summary steps aside");
	voice.set(false);
	assert.match(h.render()[0], /Last 00:01\.0/, "and comes back afterwards");
	h.show(indicator("compaction", "Compacting context... (Esc to cancel)"), 2000);
	assert.equal(voice.peerActive, true, "an idle status is busy too");
	h.show(undefined, 3000);
	assert.equal(voice.peerActive, true, "Pi clears before each replacement, so a clear waits a tick");
	await Promise.resolve();
	assert.equal(voice.peerActive, false);
});

const QUEUED = ["", " Steering: check the logs", " ↳ Alt+Up to edit all queued messages"];

function laidOut(t, events, options = {}) {
	const layout = piLayout();
	const h = harness(t, events, { layout, ...options });
	h.render(); // Pi draws the editor once it is mounted, and the line finds its place then.
	return { h, layout };
}

test("the divider owns the phase and timer while queued messages remain untouched", t => {
	const { h, layout } = laidOut(t);
	h.emit("agent_start");
	h.emit("turn_start");
	h.emit("before_provider_request", {}, 100);
	layout.queue.lines = QUEUED;
	const top = h.render(1600)[0];
	assert.match(top,/… sending request 00:01\.5 ↑ .*Time 00:01\.6 ─$/);
	assert.deepEqual(h.queue(1600),QUEUED);
});

test("the divider names the step, times it separately from the run, and preserves native tools", t => {
	const { h } = laidOut(t);
	h.emit("agent_start");
	h.emit("message_start", { message: { role: "assistant" } }, 100);
	assert.match(h.render(125_100)[0], /… waiting for first token/);
	h.update("thinking_delta", "hm", 125_200);
	assert.match(h.render(126_200)[0], /… thinking 00:01\.0 ↓ \d+ tokens?/);
	h.update("text_delta", "ok", 126_300);
	assert.doesNotMatch(h.render()[0], /thought for 1s/);
	h.emit("message_update", {
		assistantMessageEvent: { type: "toolcall_delta", delta: "{}" },
		message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] },
	}, 126_400);
	assert.match(h.render()[0], /writing a command/);
	h.emit("tool_execution_start", { toolCallId: "a", toolName: "bash" }, 127_000);
	h.emit("tool_execution_start", { toolCallId: "b", toolName: "bash" }, 127_000);
	assert.match(h.render(129_900)[0], /… running 2 tools/);
});

test("changing Tool Display motion makes the spinner static immediately", t => {
	const events = eventBus(), layout = piLayout();
	const h = harness(t, events, { layout });
	h.render(); h.emit("agent_start");
	events.emit(DISPLAY_SETTINGS_EVENT, { motion: "reduced" });
	assert.ok(h.render(300)[0].startsWith("─ "+slotGlyph(MODE_SPINNERS.prep,0,{reduced:true}) + " "));
	assert.equal(h.render(300)[0].split("…")[0], h.render(800)[0].split("…")[0]);
 assert.match(h.render(800)[0],/00:00\.8/);
});

test("non-idle continuation retains one verb and one settled end line per prompt", t => {
	t.mock.method(Math, "random", () => 0);
	const { h } = laidOut(t);
	h.emit("agent_start");
	const word = h.render()[0].match(/^─ .{3} (.*?)…/)[1];
	h.update("text_delta", "answer", 500);
	h.emit("agent_end", {}, 1500);
	h.emit("agent_settled", {}, 1600);
	assert.equal(h.entries.length, 0, "not idle while continuation is pending");
	t.mock.method(Math, "random", () => .5);
	h.emit("agent_start", {}, 5000);
	assert.ok(h.render()[0].includes(word + "…"));
	h.emit("agent_end", {}, 7000);
	h.settle(); h.settle();
	assert.equal(h.entries.length, 1);
	assert.equal(h.entries[0].data.elapsedMs, 7000);
	assert.deepEqual(h.queue(7760), []);
	h.emit("agent_start", {}, 10000);
	h.emit("agent_end", {}, 12000);
	h.settle();
	assert.equal(h.entries[1].data.elapsedMs, 2000);
});

test("full motion redraws on the frame grid while preparing and sending, and skips unchanged frames", t => {
	t.mock.timers.enable({apis:["setInterval"]});
	const events=eventBus();
	const color={kind:"rgb",r:80,g:100,b:180};
	const theme={fg:(_key,text)=>text,colors:{accent:color,text:{kind:"rgb",r:240,g:240,b:240}},style:(text,options)=>foregroundAnsi(options.fg,"truecolor")+text+"\x1b[0m"};
	const h=harness(t,events,{layout:piLayout(),theme});
	events.emit(DISPLAY_SETTINGS_EVENT,{motion:"full"});h.render();h.emit("agent_start");
	const prepared=h.renders;
	h.advance(40,40);assert.equal(h.renders,prepared,"nothing redraws before the first frame");
	h.advance(240,200);assert.ok(h.renders>prepared,"the preparation clock advances on a frame");
	h.emit("before_provider_request",{},240);const sending=h.renders;
	h.advance(280,40);assert.equal(h.renders,sending,"the sending shimmer waits for the next frame too");
	h.advance(480,200);assert.ok(h.renders>sending,"the sending shimmer moves");
	assert.ok(h.renders-sending<=4,"at most one redraw a frame");
	const unchanged=h.renders;h.advance(480,40);assert.equal(h.renders,unchanged);
});

test("reduced motion keeps tenths ticking once a frame (8 redraws a second) and none while idle", t => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const events = eventBus(), h = harness(t, events, { layout: piLayout(), verbs: null });
	h.render(); h.emit("agent_start");
	events.emit(DISPLAY_SETTINGS_EVENT, { motion: "reduced" });
	const before = h.renders, glyph = h.render()[0].slice(0, 5);
	h.advance(80, 80);
	assert.equal(h.renders, before, "neither visible clock changed within its first tenth");
	for (let at = 160; at <= 1040; at += 80) h.advance(at, 80);
	// Frames at 120, 240, … 960 ms, 8 at most; this clock reads in 80ms steps, so two frames can show one tenth.
	assert.ok(h.renders - before >= 7 && h.renders - before <= 8, `${h.renders - before} redraws`);
	assert.ok(h.render()[0].startsWith(glyph), "the spinner holds still");
	assert.match(h.render()[0], /Preparing… 00:01\.0/);
	h.finish(1, 1040); h.emit("agent_end"); h.settle();
	const idle = h.renders;
	h.advance(2040, 1000);
	assert.equal(h.renders, idle);
});

test("a failed frame cannot strand a sign-off wave or the voice border",t=>{
 t.mock.timers.enable({apis:["setInterval"]});const events=eventBus(),voice=new TopBorderLink(events,"voice",()=>{});
 let fail=false;const theme={fg:(_key,text)=>{if(fail){fail=false;throw new Error("transient");}return text;}};
 const h=harness(t,events,{layout:piLayout(),theme});events.emit(DISPLAY_SETTINGS_EVENT,{motion:"full"});h.render();h.emit("agent_start");h.emit("agent_end",{},1000);h.settle();
 fail=true;h.advance(1040,40);h.advance(1760,720);assert.deepEqual(h.queue(),[]);assert.equal(voice.peerActive,false);voice.dispose();
});
test("a status cancels sign-off immediately and reduced preparation keeps its border clock moving",t=>{
 t.mock.timers.enable({apis:["setInterval"]});const events=eventBus(),h=harness(t,events,{layout:piLayout()});
 events.emit(DISPLAY_SETTINGS_EVENT,{motion:"full"});h.render();h.emit("agent_start");h.emit("agent_end",{},1000);h.settle();
 h.show(indicator("compaction","Compacting context..."),1100);assert.match(h.render()[0],/Compacting context/);
 h.show(undefined);h.emit("agent_start",{},2000);events.emit(DISPLAY_SETTINGS_EVENT,{motion:"reduced"});const before=h.renders;
 h.advance(3000,1000);assert.ok(h.renders>before);assert.match(h.render()[0],/Time 00:01\.0/);
});
test("idle input closes a delayed prior prompt, busy steering does not, and extension runs start fresh",t=>{
 const {h}=laidOut(t);t.mock.method(Math,"random",()=>0);h.emit("agent_start");const first=h.render()[0];
 h.emit("input",{},500);assert.equal(h.entries.length,0);h.finish(10,1000);h.emit("agent_end");h.setIdle(true);
 h.emit("input",{},1200);assert.equal(h.entries.length,1);t.mock.method(Math,"random",()=>.5);h.emit("agent_start",{},1300);assert.notEqual(h.render()[0],first);
 h.finish(5,2000);h.emit("agent_end");h.emit("agent_before_settle");h.setIdle(true);h.emit("before_agent_start");h.emit("agent_start",{},2100);assert.equal(h.entries.length,2,"an extension run without input closes the prior finished prompt");
});
test("known retry, overflow and queued continuations retain one prompt identity",t=>{
 for(const reason of ["retry","overflow","queued","boundary","length"]){

  const {h}=laidOut(t);h.emit("agent_start");const word=h.render()[0].match(/^─ .{3} (.*?)…/)[1];
  if(reason==="queued")h.setPending(true);
  h.emit("message_end",{message:{role:"assistant",stopReason:reason==="queued"||reason==="boundary"?"stop":reason==="length"?"length":"error",usage:{output:1}}},1000);h.emit("agent_end");
  if(reason==="boundary")h.emit("agent_before_settle");
  h.emit("agent_start",{},2000);assert.equal(h.entries.length,0);assert.ok(h.render()[0].includes(word+"…"));
  h.setPending(false);h.finish(1,3000);h.emit("agent_end");h.settle();assert.equal(h.entries.length,1);
 }
});
for (const reason of ["aborted", "stopped"]) test(`${reason} prompts finish without a divider wave`, t => {
	const { h } = laidOut(t);
	h.emit("agent_start");
	if (reason === "stopped") h.escape();
	h.emit("message_end", { message: { role: "assistant", stopReason: reason === "aborted" ? "aborted" : "stop", usage: { output: 0 } } }, 1200);
	h.emit("agent_end");
	assert.equal(h.entries.length, 1);
	assert.equal(h.entries[0].data.stopped, true);
	assertNoWave(h, 1400, /Last 00:01\.2/);
	h.settle();
	assert.equal(h.entries.length, 1);
	assertNoWave(h, 1500, /Last 00:01\.2/);
});
test("Escape during a retry countdown persists stopped metadata without a wave",t=>{
 const {h}=laidOut(t);h.emit("agent_start");
 h.emit("message_end",{message:{role:"assistant",stopReason:"error",usage:{output:0}}},1200);h.emit("agent_end");
 h.show(indicator("retry","Retrying (1/3) in 4s... (Esc to cancel)"),1500);
 h.escape();h.show(undefined);h.settle();
 assert.equal(h.entries.length,1);assert.equal(h.entries[0].data.stopped,true);
 assertNoWave(h, 1700, /Last 00:01\.5/);
});
test("overflow compaction before settlement protects the prompt identity",t=>{
 const {h}=laidOut(t);t.mock.method(Math,"random",()=>0);h.emit("agent_start");const word=h.render()[0].match(/^─ .{3} (.*?)…/)[1];
 h.finish(1,1000);h.emit("agent_end");h.emit("session_before_compact",{reason:"overflow"},1100);
 t.mock.method(Math,"random",()=>.5);h.emit("agent_start",{},2000);
 assert.equal(h.entries.length,0);assert.ok(h.render()[0].includes(word+"…"));
 h.finish(1,3000);h.emit("agent_end");h.settle();assert.equal(h.entries.length,1);assert.equal(h.entries[0].data.elapsedMs,3000);
});

test("a normal prompt plays PI_WAVE in the divider, then restores Last after 760ms", t => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const { h } = laidOut(t);
	h.emit("agent_start");
	h.finish(1, 1000);
	h.emit("agent_end");
	h.settle();
	assert.ok(h.render(1200)[0].startsWith(`─ ${waveGlyph} `));
	assert.doesNotMatch(h.render()[0], /Last/);
	h.advance(1760, 760);
	assertNoWave(h, 1760, /Last 00:01\.0/);
});
for (const interrupt of ["input", "status", "agent_start", "reduced motion"]) test(`${interrupt} cancels PI_WAVE in the divider immediately`, t => {
	const events = eventBus();
	const h = harness(t, events, { layout: piLayout(), verbs: null });
	h.render();
	h.emit("agent_start");
	h.finish(1, 1000);
	h.emit("agent_end");
	h.settle();
	assert.ok(h.render(1200)[0].startsWith(`─ ${waveGlyph} `), "the wave exists before interruption");
	if (interrupt === "status") h.show(indicator("compaction", "Compacting context..."), 1200);
	else if (interrupt === "reduced motion") events.emit(DISPLAY_SETTINGS_EVENT, { motion: "reduced" });
	else h.emit(interrupt, {}, 1200);
	assertNoWave(h, 1200, interrupt === "status" ? /Compacting context/ : interrupt === "agent_start" ? /Preparing…/ : /Last 00:01\.0/);
});
test("reduced motion skips the divider wave when a prompt ends", t => {
	const events = eventBus();
	const h = harness(t, events, { layout: piLayout() });
	h.render();
	events.emit(DISPLAY_SETTINGS_EVENT, { motion: "reduced" });
	h.emit("agent_start");
	h.finish(1, 1000);
	h.emit("agent_end");
	h.settle();
	assertNoWave(h, 1200, /Last 00:01\.0/);
});

test("a stale retry yields both the divider and thinking tail to the live request", t => {
	const events = eventBus();
	const { h } = laidOut(t, events);
	events.emit(DISPLAY_SETTINGS_EVENT, { hidesLiveThinking: true });
	h.emit("agent_start");
	h.show(indicator("retry", "Retrying (1/3) in 4s..."), 1000);
	h.emit("before_provider_request", {}, 1500);
	h.update("thinking_delta", "live thought", 1600);
	assert.match(h.render(1900)[0], /thinking/);
	assert.ok(h.queue().some(line => line.includes("live thought")));
	h.show(indicator("compaction", "Compacting context..."), 1900);
	assert.match(h.render()[0], /Compacting context/);
	assert.deepEqual(h.queue(), [], "an active status still hides live thinking");
});

test("live thinking's newest three lines sit above the queue without a phase caption", t => {
	const events=eventBus();
	const { h, layout } = laidOut(t,events);
	events.emit(DISPLAY_SETTINGS_EVENT,{hidesLiveThinking:true});
	h.emit("agent_start");
	h.update("thinking_delta", "thought ".repeat(200) + "newest", 100);
	layout.queue.lines = QUEUED;
	const lines = h.queue(3000);
	assert.match(h.render()[0],/thinking/);
	assert.equal(lines.length,4+QUEUED.length);
	assert.match(lines[1],/^  ┊ thought /);assert.match(lines[3],/newest$/);
	assert.deepEqual(lines.slice(4),QUEUED);
	h.update("thinking_end",undefined,3100);assert.deepEqual(h.queue(),QUEUED);
});

test("the spinner tail requires a loaded, enabled thinking host and reuses an unchanged tail",t=>{
 const events=eventBus(),layout=piLayout();let paints=0;
 const theme={fg:(_key,text)=>text,italic:text=>{paints++;return text;}};
 const h=harness(t,events,{layout,theme});h.render();h.emit("agent_start");
 h.update("thinking_delta","thought ".repeat(200),100);
 assert.equal(h.queue(3000).length,0,"Tool Display absent: native thinking remains in the transcript");
 events.emit(DISPLAY_SETTINGS_EVENT,{hidesLiveThinking:true});
 assert.equal(h.queue().length,4);
 const cached=paints;h.queue(3500);h.queue(3700);
 assert.equal(paints,cached,"timer frames reuse the thinking tail");
 events.emit(DISPLAY_SETTINGS_EVENT,{hidesLiveThinking:false});
 assert.equal(h.queue().length,0,"Tool Display off: no duplicate tail");
});

test("the spinner tail follows the published fold, ctrl+t and open-group state, never doubling the transcript's",t=>{
 const events=eventBus();
 const { h } = laidOut(t,events);
 h.emit("agent_start");
 h.update("thinking_delta","thought ".repeat(200)+"newest",100);
 const tail=(settings)=>{events.emit(DISPLAY_SETTINGS_EVENT,{hidesLiveThinking:true,...settings});return h.queue(3000).length>2;};
 assert.equal(tail({folds:true,thinkingVisible:false}),false,"a closed fold group has one line of it, not the tail");
 assert.deepEqual(h.queue(),[],"which is under its line, not here");
 assert.match(h.row()[0],/^  ┊ thought thought .*…$/);
 events.emit(DISPLAY_SETTINGS_EVENT,{thinkingVisible:undefined});
 assert.equal(tail({folds:true,thinkingToggled:true}),true,"ctrl+t asks for the thinking: the tail, as unfolded");
 assert.equal(tail({folds:true,thinkingToggled:true,liveOpen:true}),false,"the open group draws it");
 assert.equal(tail({folds:false,liveOpen:false,thinkingToggled:false,thinking:"collapsed"}),false,"collapsed: no live view");
 assert.equal(tail({thinkingToggled:true}),true,"until ctrl+t");
 assert.equal(tail({thinking:"full",thinkingToggled:false}),true);
});

const SUMMARY = "**Checking the layout**\n\nThe container keeps its children between frames. " + "The old shape held width, children and parts, and the new one adds a list. ".repeat(6);

test("a summary block that drops in whole is revealed at a readable pace, and waits for nothing once the thinking ends", t => {
	const events = eventBus();
	const { h } = laidOut(t, events);
	events.emit(DISPLAY_SETTINGS_EVENT, { hidesLiveThinking: true });
	h.emit("agent_start");
	h.update("thinking_delta", SUMMARY, 1000);
	const words = (at) => h.queue(at).join(" ").replace(/[^\w ]/g, "").trim().split(/ +/).length;
	assert.ok(words(1050) < 6, "it does not jump in");
	assert.match(h.queue(1500)[1], /^  ┊ Checking the layout$/, "its heading leads");
	assert.ok(words(1300) < words(2000) && h.queue(2000).length === 4, "it grows");
	assert.match(h.queue(3600).at(-1), /adds a list\.$/, "whole within 2.5 seconds");
	assert.match(h.queue(3600)[1], /^  ┊ Checking the layout$/, "and the heading stays above the newest lines");
	h.update("thinking_delta", ` ${SUMMARY}`, 4000);
	h.update("toolcall_start", undefined, 4100);
	assert.deepEqual(h.queue(), [], "a call takes over at once");
});

test("a closed fold group has one line of the thought right under its own, which stays while its calls run and goes when the reply speaks", t => {
	const { h, events } = foldedRun(t);
	h.update("thinking_delta", "**Checking the layout**\n\nThe container keeps its children between frames.", 1000);
	const line = ["  ┊ Checking the layout · The container keeps its children between frames."];
	assert.deepEqual(h.row(3000), line, "no blank row between the group's line and it");
	assert.deepEqual(h.queue(), [], "and nowhere else: not at the transcript's end, nor above the queue");
	h.update("toolcall_start", undefined, 3100);
	assert.deepEqual(h.row(), line, "the call is written");
	h.emit("tool_execution_start", { toolCallId: "a", toolName: "bash" }, 3200);
	assert.deepEqual(h.row(9000), line, "and runs, and says nothing of what it does");
	h.update("text_start", undefined, 9100);
	h.update("text_delta", "Done.", 9200);
	assert.deepEqual(h.row(), [""], "the thought goes, its row stays as long as the group's line is live");
	events.emit(FOLD_LIVE_EVENT, { live: false, row: false });
	assert.deepEqual(h.queue(), [], "the reply's own words take over");
	events.emit(FOLD_LIVE_EVENT, { live: true, row: true });
	events.emit(DISPLAY_SETTINGS_EVENT, { thinking: "collapsed" });
	h.update("thinking_delta", "More to think about here.", 9300);
	assert.deepEqual([h.row(12_000), h.queue()], [[], []], "the collapsed style shows none");
});

test("an open live line has no row, so nothing takes its place and the status line says what runs", t => {
	const { h, events } = foldedRun(t, { verbs: null });
	h.update("thinking_delta", "The container keeps its children between frames.", 1000);
	h.row(3000);
	h.emit("tool_execution_start", { toolCallId: "a", toolName: "read", args: { path: "a.ts" } }, 3100);
	assert.match(h.render(3200)[0], /^─ Running… /, "closed: the row says it");
	events.emit(FOLD_LIVE_EVENT, { live: true, row: false });
	assert.match(h.render(3300)[0], /^─ Reading a\.ts… /);
	assert.deepEqual(h.queue(), []);
});

test("the row is offered only by a session on screen, while a run is on, and goes with it", t => {
	const { h } = foldedRun(t);
	assert.deepEqual(h.row(100), [""]);
	const child = harness(t, eventBus(), { mode: "print" });
	assert.deepEqual(h.row(150), [""], "a subagent's session in the same process leaves it alone");
	child.emit("session_shutdown");
	assert.deepEqual(h.row(160), [""]);
	h.emit("agent_end", {}, 170);
	h.settle();
	assert.deepEqual(h.row(200), [], "no run, no row");
	h.emit("agent_start", {}, 300);
	assert.deepEqual(h.row(400), [""]);
	assert.equal(typeof globalThis[Symbol.for("pi-extras.live-row.v1")], "function");
	h.emit("session_shutdown");
	assert.equal(globalThis[Symbol.for("pi-extras.live-row.v1")], undefined, "nobody offers it now");
});

test("an older owner that leaves late does not take the newer owner's row", () => {
	const old = offerLiveRow(() => ["old"]);
	const current = offerLiveRow((width) => [`new ${width}`]);
	old();
	assert.deepEqual(liveRow(40), ["new 40"]);
	current();
	assert.deepEqual(liveRow(40), []);
});

test("when a line settles in the middle of a run, its words go with it: not left under a message, nor under the next line", t => {
	const { h, events } = foldedRun(t);
	h.emit("tool_execution_start", { toolCallId: "a", toolName: "read", args: { path: "a.ts" } }, 100);
	assert.equal(settle(h, 100, 2000)[0], "  ┊ Read a.ts");
	h.emit("tool_execution_end", { toolCallId: "a", toolName: "read" }, 2100);
	h.emit("before_provider_request", {}, 2200);
	events.emit(FOLD_LIVE_EVENT, { live: false, row: false });
	assert.deepEqual(h.queue(2300), [], "a steering message or a provider's error is the last thing now");
	events.emit(FOLD_LIVE_EVENT, { live: true, row: true });
	assert.deepEqual(h.row(2400), [""], "and the next line starts with none of it");
	h.update("thinking_delta", "The container keeps its children between frames.", 2500);
	settle(h, 2500, 4000);
	events.emit(FOLD_LIVE_EVENT, { live: false, row: false });
	events.emit(DISPLAY_SETTINGS_EVENT, { folds: false });
	assert.match(h.queue(4100).join("\n"), /keeps its children/, "folded mode off while it thinks: the thought goes on in the tail");
});

test("the status line names a call that the row has no words for, once it takes a while", t => {
	const { h } = foldedRun(t, { verbs: null });
	h.emit("tool_execution_start", { toolCallId: "a", toolName: "mcp__box__sort", args: {} }, 100);
	assert.match(settle(h, 100, 900)[1], /^─ Running… /, "a quick one does not flicker");
	const [row, status] = settle(h, 960, 2000);
	assert.equal(row, "");
	assert.match(status, /^─ Running .*sort… /);
	h.emit("tool_execution_end", { toolCallId: "a", toolName: "mcp__box__sort" }, 2100);
	h.emit("tool_execution_start", { toolCallId: "b", toolName: "read", args: { path: "a.ts" } }, 2200);
	const [named, short] = settle(h, 2200, 5000);
	assert.equal(named, "  ┊ Read a.ts");
	assert.match(short, /^─ Running… /, "the row says it");
	writes(h, "toolcall_start", "bash", {}, 5100);
	assert.match(settle(h, 5100, 7000)[1], /^─ Writing a command… /, "held back by its provider");
});

test("a script whose calls have no words is named all the way through", t => {
	const { h } = foldedRun(t, { verbs: null });
	h.emit("tool_execution_start", { toolCallId: "s", toolName: "codemode", args: { code: "text(1)" } }, 100);
	const seen = [settle(h, 1200, 2000)[1]];
	h.emit("tool_execution_start", { toolCallId: "s:1", parentToolCallId: "s", toolName: "mcp__box__sort", args: {} }, 2100);
	seen.push(settle(h, 3200, 4000)[1]);
	h.emit("tool_execution_end", { toolCallId: "s:1", toolName: "mcp__box__sort" }, 4100);
	const [row, status] = settle(h, 5200, 6000);
	assert.equal(row, "");
	assert.deepEqual([...seen, status].map((line) => /^─ ([^…]+)…/.exec(line)?.[1]), ["Running a script", "Running sort", "Running a script"]);
});

test("a new session in the same screen starts without the last one's row", t => {
	const { h } = foldedRun(t, { verbs: null });
	h.emit("session_start", {}, 100);
	h.emit("agent_start", {}, 200);
	h.emit("tool_execution_start", { toolCallId: "a", toolName: "read", args: { path: "a.ts" } }, 300);
	assert.match(h.render(400)[0], /Reading a\.ts… /);
});

/** A run in folded mode whose group line is live. */
function foldedRun(t, options) {
	const events = eventBus();
	const { h } = laidOut(t, events, options);
	events.emit(DISPLAY_SETTINGS_EVENT, { hidesLiveThinking: true, folds: true, thinking: "tail", thinkingVisible: false });
	h.emit("agent_start");
	events.emit(FOLD_LIVE_EVENT, { live: true, row: true });
	return { h, events };
}

test("the row under a live group's line never comes or goes: not before the first thought, for a status, or between turns", async t => {
	const { h, events } = foldedRun(t);
	const rows = [];
	const row = (at, says, why) => { const lines = h.row(at); rows.push(lines.length); assert.deepEqual(lines, [says], why ?? `at ${at}`); };
	row(100, "", "the model has not thought yet");
	h.emit("message_update", { assistantMessageEvent: { type: "thinking_start" }, message: { role: "assistant", content: [] } }, 200);
	row(250, "", "nor sent any text of it");
	h.update("thinking_delta", "The container keeps its children between frames.", 1000);
	const thought = "  ┊ The container keeps its children between frames.";
	row(3000, thought);
	events.emit(WORKING_STATUS_EVENT, { message: "Waiting for 1 background task (Watch CI checks for PR 296)" });
	assert.match(h.render(3100)[0], /Waiting for 1 background task/, "the status line says it");
	row(3200, thought, "and the thought stays");
	events.emit(WORKING_STATUS_EVENT, { message: undefined });
	row(3300, thought);
	h.show(indicator("retry", "Retrying (1/3) in 4s... (Esc to cancel)"), 3400);
	row(3500, thought, "a retry");
	h.show(undefined, 3600);
	await Promise.resolve();
	h.emit("tool_execution_start", { toolCallId: "a", toolName: "bash" }, 3700);
	h.emit("tool_execution_end", { toolCallId: "a", toolName: "bash" }, 3800);
	h.emit("turn_end", {}, 3900);
	h.emit("agent_end", {}, 4000);
	row(4100, thought, "a turn that ended while the group's line is still live");
	assert.deepEqual([...new Set(rows)], [1]);
	events.emit(FOLD_LIVE_EVENT, { live: false, row: false });
	assert.deepEqual(h.queue(4200), [], "it goes with the line above it");
	events.emit(FOLD_LIVE_EVENT, { live: true, row: true });
	assert.deepEqual(h.row(4300), [""], "and the next line starts with none of it");
});

/** A call as it streams, with the arguments it has so far. */
const writes = (h, type, name, args, at) => h.emit("message_update", { assistantMessageEvent: { type, delta: "{}" }, message: { role: "assistant", content: [{ type: "toolCall", name, arguments: args }] } }, at);
/** The row and the status line at `at`, drawn every frame since `from`, as the screen does. */
const settle = (h, from, at) => { for (let now = from; now < at; now += 60) h.row(now); return [h.row(at)[0], h.render(at)[0]]; };

test("the row says what a call does, from its writing to its end, and the next thought takes its place", t => {
	const { h } = foldedRun(t, { verbs: null });
	h.update("thinking_delta", "The container keeps its children between frames.", 1000);
	settle(h, 1000, 3000);
	writes(h, "toolcall_start", "bash", {}, 3100);
	assert.match(settle(h, 3100, 3300)[0], /The container keeps/, "nothing of it is known yet");
	writes(h, "toolcall_delta", "bash", { command: "cd /x && rg -n kv_pool engine && git sta" }, 3400);
	let [row, status] = settle(h, 3400, 6000);
	assert.equal(row, "  ┊ Search for kv_pool in engine");
	assert.match(status, /^─ Writing… 00:02\.9/, "the status line leaves it to the row");
	writes(h, "toolcall_end", "bash", { command: "cd /x && rg -n kv_pool engine && git status" }, 6100);
	h.emit("tool_execution_start", { toolCallId: "a", toolName: "bash", args: { command: "cd /x && rg -n kv_pool engine && git status" } }, 6200);
	[row, status] = settle(h, 6200, 8000);
	assert.equal(row, "  ┊ Search for kv_pool in engine, check git status");
	assert.match(status, /^─ Running… 00:01\.8/);
	h.emit("tool_execution_end", { toolCallId: "a", toolName: "bash" }, 8100);
	h.emit("before_provider_request", {}, 8200);
	assert.equal(settle(h, 8200, 12_000)[0], row, "it stays while the model is waited for");
	h.update("thinking_delta", "Only the pool itself counts them.", 12_100);
	assert.equal(settle(h, 12_100, 15_000)[0], "  ┊ Only the pool itself counts them.");
});

test("a script's calls show as they run, and its own list does not come back between them", t => {
	const { h } = foldedRun(t, { verbs: null });
	const code = "await tools.read({path:'a.ts'}); await tools.bash({command:'git status'})";
	writes(h, "toolcall_end", "codemode", { code }, 100);
	h.emit("tool_execution_start", { toolCallId: "s", toolName: "codemode", args: { code } }, 200);
	assert.equal(settle(h, 200, 2000)[0], "  ┊ Read a.ts, check git status");
	h.emit("tool_execution_start", { toolCallId: "s:1", parentToolCallId: "s", toolName: "read", args: { path: "a.ts" } }, 2100);
	assert.equal(settle(h, 2100, 5000)[0], "  ┊ Read a.ts");
	h.emit("tool_execution_end", { toolCallId: "s:1", toolName: "read" }, 5100);
	const [row, status] = settle(h, 5100, 8000);
	assert.equal(row, "  ┊ Read a.ts");
	assert.match(status, /^─ Running… /);
});

test("the row says which step of a chain runs, once that takes a while", t => {
	const { h, events } = foldedRun(t, { verbs: null });
	const command = "cargo fmt --check && cargo clippy && cargo test";
	h.emit("tool_execution_start", { toolCallId: "a", toolName: "bash", args: { command } }, 100);
	events.emit(CHAIN_STEP_EVENT, { toolCallId: "a", command: "cargo clippy", at: 2, of: 3 });
	assert.doesNotMatch(settle(h, 100, 900)[0], /2 of 3/);
	assert.equal(settle(h, 960, 5000)[0], "  ┊ Check the code with clippy (2 of 3)");
	for (const odd of [undefined, {}, { toolCallId: "zz", command: "x", at: 1, of: 2 }, { toolCallId: "a", command: 5, at: 1, of: 2 }]) events.emit(CHAIN_STEP_EVENT, odd);
	assert.equal(settle(h, 5060, 6000)[0], "  ┊ Check the code with clippy (2 of 3)");
});

test("the row and the status line name who is waited for; a hidden row leaves it all to the status line", t => {
	const { h, events } = foldedRun(t, { verbs: null });
	const args = { to: "reviewer", text: "Look", expectReply: true };
	h.emit("tool_execution_start", { toolCallId: "a", toolName: "message", args }, 100);
	const [row, status] = settle(h, 100, 3000);
	assert.equal(row, "  ┊ Wait for reviewer");
	assert.match(status, /^─ Waiting… /, "as the group's own line says");
	events.emit(DISPLAY_SETTINGS_EVENT, { thinking: "collapsed" });
	assert.match(h.render(3100)[0], /Waiting for reviewer… /);
	events.emit(DISPLAY_SETTINGS_EVENT, { thinking: "tail" });
	events.emit(FOLD_LIVE_EVENT, { live: false, row: false });
	assert.match(h.render(3200)[0], /Waiting for reviewer… /);
});

test("a model that does not think has the row for its calls", t => {
	const { h } = foldedRun(t, { thinkingLevel: "off", verbs: null });
	assert.deepEqual(h.row(100), [""], "it is there before the first of them, so nothing moves");
	h.emit("tool_execution_start", { toolCallId: "a", toolName: "read", args: { path: "a.ts" } }, 200);
	assert.equal(settle(h, 200, 2000)[0], "  ┊ Read a.ts");
});

test("a run that starts right after another one does not show its last thought", async t => {
	const { h, events } = foldedRun(t);
	h.update("thinking_delta", "The container keeps its children between frames.", 1000);
	assert.match(h.row(3000)[0], /keeps its children/);
	h.emit("agent_end", {}, 3100);
	h.emit("agent_start", {}, 3110);
	assert.deepEqual(h.row(3120), [""], "the row stays, empty");
	events.emit(FOLD_LIVE_EVENT, { live: false, row: false });
	assert.deepEqual(h.queue(3130), []);
});

test("a thought is written at every frame under a live group's line, and only its clock moves after that", t => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const theme = { fg: (_tone, text) => text, getFgAnsi: (key) => (key === "text" ? "\x1b[38;2;240;240;240m" : "\x1b[38;2;150;150;150m"), getBgAnsi: () => "\x1b[48;2;20;20;20m" };
	const { h } = foldedRun(t, { theme });
	// The timers run on until the first thought: a second without them is a stall, which slows the clock down.
	for (let at = 60; at <= 960; at += 60) h.advance(at, 60);
	h.update("thinking_delta", "The container keeps its children between frames, and draws them again only when one of them changed.", 1000);
	const drawn = new Set();
	for (let at = 1060; at <= 1600; at += 60) { h.advance(at, 60); drawn.add(h.row(at)[0]); }
	const before = h.renders;
	for (let at = 1660; at <= 2200; at += 60) { h.advance(at, 60); drawn.add(h.row(at)[0]); }
	assert.ok(h.renders - before >= 9, `${h.renders - before} redraws in 10 frames`);
	assert.ok(drawn.size >= 18, `${drawn.size} different frames in 20`);
});

test("the clock between two frames measures at the width the transcript drew, not the terminal's", t => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const theme = { fg: (_tone, text) => text, getFgAnsi: (key) => (key === "text" ? "\x1b[38;2;240;240;240m" : "\x1b[38;2;150;150;150m"), getBgAnsi: () => "\x1b[48;2;20;20;20m" };
	const { h } = foldedRun(t, { theme });
	h.row(900, 45);
	h.update("thinking_delta", "**Checking the layout**\n\nThe container keeps its children between frames.", 1000);
	const said = new Set();
	for (let at = 1060; at <= 1900; at += 60) { h.advance(at, 60); said.add(h.row(at, 45)[0].replace(/\x1b\[[0-9;]*m/g, "").trimEnd()); }
	assert.ok(said.has("  ┊ Checking the layout"), `too narrow for both, so the heading has the row first: ${JSON.stringify([...said])}`);
});

test("motion goes on while groups open and settle faster than a slow clock ticks", t => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	process.env.PI_EXTRAS_MOTION_CADENCE = "480";
	t.after(() => { delete process.env.PI_EXTRAS_MOTION_CADENCE; });
	const events = eventBus(), h = harness(t, events);
	h.emit("agent_start", {}, 1000);
	const from = motionTime(1000);
	for (let turn = 0, at = 1400; at <= 5000; turn++, at += 400) {
		h.advance(at, 400);
		if (turn % 4 === 3) events.emit(DISPLAY_SETTINGS_EVENT, { motion: "full" });
		else events.emit(FOLD_LIVE_EVENT, { live: turn % 2 === 0 });
	}
	const moved = motionTime(5000) - from;
	assert.ok(moved > 3000, `${moved} ms of motion in 4000`);
});

test("a live compaction goes on moving while groups open and settle faster than a slow clock ticks", t => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	process.env.PI_EXTRAS_MOTION_CADENCE = "480";
	t.after(() => { delete process.env.PI_EXTRAS_MOTION_CADENCE; });
	const events = eventBus(), h = harness(t, events, { layout: piLayout(), verbs: null, theme: quietTheme.quiet() });
	h.render();
	h.emit("session_before_compact", { reason: "threshold", preparation: { tokensBefore: 182_000 }, signal: new AbortController().signal }, 1000);
	const from = motionTime(1000);
	for (let turn = 0, at = 1400; at <= 5000; turn++, at += 400) {
		h.advance(at, 400);
		if (turn % 4 === 3) events.emit(DISPLAY_SETTINGS_EVENT, { motion: "full" });
		else events.emit(FOLD_LIVE_EVENT, { live: turn % 2 === 0 });
	}
	const moved = motionTime(5000) - from;
	assert.ok(moved > 3000, `${moved} ms of motion in 4000`);
});

test("a line begins with the first drawing of its loop, and a frame asks for the drawing that its redraw shows, though time goes on in between", t => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const painted = [];
	const theme = { fg: (_tone, text) => { if (/^[ \u2800-\u28ff]+$/.test(text) && text.trim()) painted.push(text); return text; } };
	const h = harness(t, eventBus(), { layout: piLayout(), verbs: null, theme, readMs: 0.05 });
	h.render();
	h.emit("agent_start", {}, 1000);
	h.update("thinking_delta", "plan", 1001);
	const first = slotGlyph(MODE_SPINNERS.think, 0);
	assert.equal(painted.at(-1), first, "the frame");
	h.render();
	assert.equal(painted.at(-1), first, "and its redraw");
	const wrong = [], shown = new Set();
	/** A frame, its redraw, then a word that streams in before the next frame, and the redraw for it. */
	const frame = (at, kind) => {
		h.advance(at, 60);
		const asked = painted.at(-1);
		h.render();
		if (painted.at(-1) !== asked) wrong.push(`${kind} at ${at}: ${asked} then ${painted.at(-1)}`);
		h.update(kind, "word by word ", at + 25);
		h.render(at + 40);
		if (painted.at(-1) !== asked) wrong.push(`${kind} at ${at + 40}: ${asked} then ${painted.at(-1)}`);
		shown.add(kind + asked);
	};
	for (let at = 1060; at <= 2920; at += 60) frame(at, "thinking_delta");
	assert.ok(shown.size > 24, `${shown.size} drawings of the braid`);
	h.update("text_delta", "Done. ", 2921);
	h.render();
	for (let at = 2980; at <= 4900; at += 60) frame(at, "text_delta");
	assert.ok([...shown].filter((glyph) => glyph.startsWith("text")).length > 16, "the wave moves too");
	assert.deepEqual(wrong, []);
});

test("the tail is laid out once for a width, also between two frames", t => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	let paints = 0;
	const { h, events } = (() => { const events = eventBus(); return { ...laidOut(t, events, { theme: { fg: (_key, text) => text, italic: (text) => { paints++; return text; } } }), events }; })();
	events.emit(DISPLAY_SETTINGS_EVENT, { hidesLiveThinking: true });
	h.emit("agent_start");
	h.update("thinking_delta", "thought ".repeat(200), 100);
	h.queue(4000, 100);
	const before = paints;
	for (let at = 4060; at <= 4600; at += 60) { h.advance(at, 60); h.queue(at, 100); }
	assert.equal(paints, before);
});

test("a run that ends or is stopped while it thinks leaves no thought behind", t => {
	const events = eventBus();
	const { h } = laidOut(t, events);
	events.emit(DISPLAY_SETTINGS_EVENT, { hidesLiveThinking: true, folds: true, thinking: "tail", thinkingVisible: false });
	h.emit("agent_start");
	h.update("thinking_delta", "The container keeps its children.", 1000);
	assert.match(h.row(2000)[0], /keeps its children/);
	h.emit("agent_end");
	assert.deepEqual(h.queue(2100), []);
	h.settle();
	h.emit("agent_start", {}, 5000);
	assert.deepEqual([h.row(5100), h.queue()], [[""], []], "nor in the next run");
});

test("an idle agent has no transcript status, and the divider shows the last run", t => {
	const { h, layout } = laidOut(t);
	h.emit("agent_start");
	h.finish(10, 1000);
	h.settle();
	layout.queue.lines = QUEUED;
	assert.deepEqual(h.queue(1760), QUEUED);
	assert.match(h.render(1760)[0], /Last 00:01\.0 ─$/);
});

test("Pi's statuses take the divider, idle or during a run", async t => {
	const { h } = laidOut(t);
	h.show(indicator("compaction", "Compacting context... (Esc to cancel)"), 100);
	assert.match(h.render(1600)[0],/Compacting context 00:01\.5 Esc cancel/);
	assert.doesNotMatch(h.render()[0], /Time /);
	assert.deepEqual(h.queue(),[]);
	h.show(undefined, 1700);
	await Promise.resolve();
	assert.deepEqual(h.queue(), []);
	h.emit("agent_start", {}, 2000);
	h.show(indicator("retry", "Retrying (1/3) in 4s... (Esc to cancel)"), 2000);
	assert.match(h.render(3000)[0],/Retrying \(1\/3\) in 4s Esc cancel/);
	assert.match(h.render()[0], /Time 00:01\.0 ─$/);
});

test("ending the session removes the thinking tail and leaves Pi's queue", t => {
	const events = eventBus();
	const { h, layout } = laidOut(t, events);
	events.emit(DISPLAY_SETTINGS_EVENT, { hidesLiveThinking: true });
	h.emit("agent_start");
	h.update("thinking_delta", "thought ".repeat(40) + "newest", 100);
	layout.queue.lines = QUEUED;
	assert.ok(h.queue(3000).some(line => line.includes("newest")), "thinking tail is visible before shutdown");
	h.emit("session_shutdown");
	assert.deepEqual(h.queue(3100), QUEUED);
});

test("without Pi's layout the phase stays in the editor border", t => {
	const h = harness(t);
	h.emit("agent_start");
	h.emit("before_provider_request", {}, 100);
	assert.match(h.render(600)[0], /^─ .+… sending request 00:00\.5 ↑ ─+ Time 00:00\.6 ─$/);
});

test("an idle status shows only in the divider, replacing Pi's native status", async t => {
	const layout = piLayout();
	const h = harness(t, undefined, { layout, nativeStatus: true });
	h.render();
	h.show(indicator("compaction", "Compacting context... (Esc to cancel)"), 100);
	assert.match(h.render(1600)[0],/Compacting context/);
	assert.deepEqual(h.queue(),[],"idle statuses only draw in the divider");
	h.show(undefined, 1700);
 await Promise.resolve();
	h.emit("agent_start", {}, 2000);
	h.finish(10, 3000);
	h.settle();
	h.show(indicator("compaction", "Compacting context... (Esc to cancel)"), 4000);
	assert.match(h.render(4500)[0],/Compacting context 00:00\.5/);
	assert.doesNotMatch(h.render()[0], /Time /);
});

test("a status ends when Pi disposes it, even if Pi no longer tells this editor", async t => {
	const { h } = laidOut(t);
	const compaction = indicator("compaction", "Compacting context... (Esc to cancel)");
	let disposed = 0;
	compaction.dispose = () => { disposed++; };
	h.show(compaction, 100);
	assert.match(h.render(600)[0],/Compacting context/);
	// Another extension replaced the editor: Pi hands the status over, then disposes it when compaction ends.
	compaction.dispose();
	await Promise.resolve();
	assert.equal(disposed, 1, "Pi's own dispose still runs");
	assert.doesNotMatch(h.render(700)[0], /Compacting context/);
	assert.deepEqual(h.queue(), []);
});

test("working-status event replaces Writing reply during background wait, scopes by session, sanitizes escapes, and clears on resume or settle", t => {
	const events = eventBus();
	const h = harness(t, events, { verbs: null, sessionId: "sess-a" });
	h.render();
	// Idle prompt ignores working-status events so stale events cannot stick.
	events.emit(WORKING_STATUS_EVENT, { sessionId: "sess-a", message: "Waiting for 1 background task", kind: "background-wait" });
	assert.doesNotMatch(h.render(100)[0], /Waiting for 1 background task/);

	h.emit("agent_start", {}, 1000);
	h.emit("before_provider_request", {}, 1000);
	h.update("text_delta", "Started watch.", 2000);
	assert.match(h.render(2100)[0], /Writing reply…/);

	// Wrong sessionId is ignored.
	events.emit(WORKING_STATUS_EVENT, { sessionId: "sess-other", message: "Waiting for wrong session", kind: "background-wait" });
	assert.match(h.render(2200)[0], /Writing reply…/);

	// Matching sessionId replaces Writing reply and strips ANSI / control / bidi sequences (including U+061C).
	events.emit(WORKING_STATUS_EVENT, {
		sessionId: "sess-a",
		message: "\x1b[31mWaiting for 3 background tasks\x1b[0m\u202e\u061c\n...",
		kind: "background-wait",
	});
	const waiting = h.render(3700)[0];
	assert.match(waiting, /Waiting for 3 background tasks/);
	assert.doesNotMatch(waiting, /Writing reply/);
	assert.doesNotMatch(waiting, /\x1b|\u202e|\u061c/);
	assert.match(waiting, /Time 00:02\.7 ─$/);

	// Suppressed retry indicator (retried request already started) falls through to workingStatus.
	h.show(indicator("retry", "Retrying (1/3) in 4s... (Esc to cancel)"), 3750);
	h.emit("before_provider_request", {}, 3800);
	events.emit(WORKING_STATUS_EVENT, { sessionId: "sess-a", message: "Waiting for 2 background tasks", kind: "background-wait" });
	assert.match(h.render(3900)[0], /Waiting for 2 background tasks/);
	h.show(undefined, 3950);

	// Higher-priority Pi status indicator (compaction) still takes precedence.
	h.show(indicator("compaction", "Compacting context... (Esc to cancel)"), 4000);
	assert.match(h.render(4200)[0], /Compacting context/);
	h.show(undefined, 4300);

	// New text delta clears the working-status override back to Writing reply.
	h.update("text_delta", " Done.", 4500);
	assert.match(h.render(4600)[0], /Writing reply…/);

	// Setting again and clearing explicitly restores Writing reply.
	events.emit(WORKING_STATUS_EVENT, { sessionId: "sess-a", message: "Waiting for 1 subagent", kind: "background-wait" });
	assert.match(h.render(5000)[0], /Waiting for 1 subagent/);
	events.emit(WORKING_STATUS_EVENT, { sessionId: "sess-a", message: undefined });
	assert.match(h.render(5100)[0], /Writing reply…/);

	// Tool execution start and prompt settle both clear any override.
	events.emit(WORKING_STATUS_EVENT, { sessionId: "sess-a", message: "Waiting for 1 background task", kind: "background-wait" });
	assert.match(h.render(5500)[0], /Waiting for 1 background task/);
	h.finish(10, 6000);
	h.settle();
	assert.doesNotMatch(h.render(7000)[0], /Waiting for 1 background task/);
});

test("cancelled compaction without session_compact clears on session_start, idle transition, signal abort, agent_start, input, and watchdog", t => {
	const COMPACT_MAX_MS = 10 * 60_000;
	t.mock.timers.enable({ apis: ["setInterval"] });

	// 1) session_start (/new, /fork) clears stale compaction and releases its timer.
	{
		const h = harness(t, eventBus(), { layout: piLayout(), verbs: null, theme: quietTheme.quiet() });
		h.render();
		h.emit("session_before_compact", { reason: "threshold", preparation: { tokensBefore: 180_000 }, signal: new AbortController().signal }, 1000);
		assert.ok(h.queue(1500).length > 0);
		h.emit("session_start", {}, 2000);
		assert.deepEqual(h.queue(2100), [], "session_start clears active compaction");
		const after = h.renders;
		h.advance(4000, 1900);
		assert.equal(h.renders, after, "frame timer stopped after session_start");
	}

	// 2) ctx.isIdle() transitioning false -> true clears cancelled compaction and stops timer.
	{
		const h = harness(t, eventBus(), { layout: piLayout(), verbs: null, theme: quietTheme.quiet() });
		h.render();
		h.setIdle(false);
		h.emit("session_before_compact", { reason: "threshold", preparation: { tokensBefore: 180_000 }, signal: new AbortController().signal }, 1000);
		assert.ok(h.queue(1500).length > 0);
		h.setIdle(true);
		h.advance(2000, 500);
		assert.deepEqual(h.queue(2100), [], "idle transition clears cancelled compaction");
		const after = h.renders;
		h.advance(4000, 1900);
		assert.equal(h.renders, after, "frame timer stopped after idle transition");
	}

	// 3) event.signal abort transitions compaction to cancelled and stops timer after CANCEL_SHOW_MS.
	{
		const h = harness(t, eventBus(), { layout: piLayout(), verbs: null, theme: quietTheme.quiet() });
		h.render();
		const ac = new AbortController();
		h.emit("session_before_compact", { reason: "threshold", preparation: { tokensBefore: 180_000 }, signal: ac.signal }, 1000);
		assert.ok(h.queue(1500).length > 0);
		ac.abort();
		assert.match(h.queue(1600).join("\n"), /cancelled/);
		h.advance(4000, 2400);
		assert.deepEqual(h.queue(4100), [], "aborted compaction clears after brief cancelled display");
		const after = h.renders;
		h.advance(6000, 1900);
		assert.equal(h.renders, after, "frame timer stopped after signal abort");
	}

	// 4) agent_start and non-queued input both clear stuck compaction.
	for (const trigger of ["agent_start", "input"]) {
		const h = harness(t, eventBus(), { layout: piLayout(), verbs: null, theme: quietTheme.quiet() });
		h.render();
		h.setIdle(true);
		h.emit("session_before_compact", { reason: "threshold", preparation: { tokensBefore: 180_000 }, signal: new AbortController().signal }, 1000);
		assert.ok(h.queue(1500).length > 0);
		h.emit(trigger, trigger === "input" ? { text: "hi", source: "interactive" } : {}, 2000);
		assert.deepEqual(h.queue(2100), [], `${trigger} clears stuck compaction`);
	}

	// 5) Watchdog clears stuck compaction after COMPACT_MAX_MS even when ctx.isIdle() stayed true.
	{
		const h = harness(t, eventBus(), { layout: piLayout(), verbs: null, theme: quietTheme.quiet() });
		h.render();
		h.setIdle(true);
		h.emit("session_before_compact", { reason: "threshold", preparation: { tokensBefore: 180_000 }, signal: new AbortController().signal }, 1000);
		assert.ok(h.queue(1500).length > 0);
		h.advance(1000 + COMPACT_MAX_MS, 200);
		assert.deepEqual(h.queue(1000 + COMPACT_MAX_MS + 100), [], "watchdog clears stuck compaction");
		const after = h.renders;
		h.advance(1000 + COMPACT_MAX_MS + 2000, 1900);
		assert.equal(h.renders, after, "frame timer stopped after watchdog");
	}
});

test("input without streamingBehavior while busy (isIdle() === false) keeps active compaction", t => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const h = harness(t, eventBus(), { layout: piLayout(), verbs: null, theme: quietTheme.quiet() });
	h.render();
	h.setIdle(false);
	h.emit("session_before_compact", { reason: "threshold", preparation: { tokensBefore: 180_000 }, signal: new AbortController().signal }, 1000);
	assert.ok(h.queue(1500).length > 0);
	h.emit("input", { text: "/usage", source: "interactive" }, 1600);
	assert.ok(h.queue(1700).length > 0, "busy input without streamingBehavior must keep active compaction");
});

test("agent_settled and already-aborted session_before_compact clear active compaction and request render", t => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	{
		const h = harness(t, eventBus(), { layout: piLayout(), verbs: null, theme: quietTheme.quiet() });
		h.render();
		h.emit("session_before_compact", { reason: "threshold", preparation: { tokensBefore: 180_000 }, signal: new AbortController().signal }, 1000);
		assert.ok(h.queue(1500).length > 0);
		h.emit("agent_settled", {}, 2000);
		assert.deepEqual(h.queue(2100), [], "agent_settled clears stale compaction");
		const after = h.renders;
		h.advance(4000, 1900);
		assert.equal(h.renders, after, "frame timer stopped after agent_settled");
	}
	{
		const h = harness(t, eventBus(), { layout: piLayout(), verbs: null, theme: quietTheme.quiet() });
		h.render();
		h.emit("session_before_compact", { reason: "threshold", preparation: { tokensBefore: 180_000 }, signal: new AbortController().signal }, 1000);
		assert.ok(h.queue(1500).length > 0);
		const before = h.renders;
		const aborted = new AbortController();
		aborted.abort();
		h.emit("session_before_compact", { reason: "threshold", preparation: { tokensBefore: 180_000 }, signal: aborted.signal }, 1600);
		assert.ok(h.renders > before, "already-aborted session_before_compact requests a render");
		assert.deepEqual(h.queue(1700), [], "already-aborted session_before_compact clears active compaction");
	}
});
