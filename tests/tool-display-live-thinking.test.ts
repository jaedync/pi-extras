/** Where a reply's live thinking shows: in the transcript, under it in the phase spinner's tail, or nowhere. */
import assert from "node:assert/strict";
import test from "node:test";
import { AssistantMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { livePlace, liveTailPlace } from "../lib/tool-display/live-thinking.ts";
import { installThinkingTail, markAside, type ThinkingHost, type ThinkingMode } from "../lib/tool-display/thinking.ts";

initTheme("dark");

const LIVE = Array.from({ length: 8 }, (_, index) => `step ${index + 1} of the plan`).join("\n\n");
const live = (text = LIVE) => ({ role: "assistant", content: [{ type: "thinking", thinking: text }] }) as never;
const plain = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).replace(/\u00a0/g, " ").trim()).filter((line) => line !== "");

function host(over: Partial<ThinkingHost> = {}): ThinkingHost {
	return { mode: () => "tail", hiddenAtStart: () => true, theme: () => undefined, gutter: () => true, summary: () => "∴ Thought for 1.0s", ...over };
}

function streaming(hide = true): AssistantMessageComponent {
	const reply = new AssistantMessageComponent(undefined, hide);
	reply.updateContent(live(), true);
	return reply;
}

const click = (reply: AssistantMessageComponent) =>
	reply.handleMouse({ type: "click", button: "left", x: 2, y: 1, width: 60, height: 20 } as never);

test("the live thinking has one place: open fold group, the spinner's tail, one line under a closed group, inline when visible, or none", () => {
	const place = (folded: boolean, open: boolean, mode: ThinkingMode, thinkingVisible: boolean) => livePlace({ folded, open, mode, thinkingVisible });
	for (const mode of ["tail", "collapsed", "full"] as const) {
		assert.equal(place(true, true, mode, false), "inline", "an open group shows its tail inline");
		assert.equal(place(true, true, mode, true), "inline", "thinking visible shows inline in full");
		assert.equal(place(true, false, mode, false), mode === "collapsed" ? "none" : "line", "a closed group: one calm line under its own");
		assert.equal(place(true, false, mode, true), "inline", "ctrl+t visible shows inline in full, never swallowed");
		assert.equal(place(false, false, mode, true), "inline", "unfolded with ctrl+t visible shows inline in full");
	}
	assert.equal(place(false, false, "tail", false), "tail");
	assert.equal(place(false, false, "full", false), "tail");
	assert.equal(place(false, false, "collapsed", false), "none", "collapsed: no live view while hidden");
	assert.equal(livePlace({ folded: false, open: false, mode: "collapsed", thinkingVisible: false, aside: true }), "inline", "no spinner draws an aside reply's tail");
});

test("the phase spinner draws the tail by the same rule, from what Tool Display publishes", () => {
	assert.equal(liveTailPlace({ hidesLiveThinking: true, folds: false, thinking: "tail", thinkingVisible: false }), "tail");
	assert.equal(liveTailPlace({ hidesLiveThinking: false, folds: false, thinking: "tail", thinkingVisible: false }), undefined, "Pi draws thinking itself");
	assert.equal(liveTailPlace({ hidesLiveThinking: true, folds: true, thinking: "tail", thinkingVisible: false }), "line", "under a closed group");
	assert.equal(liveTailPlace({ hidesLiveThinking: true, folds: true, thinking: "collapsed", thinkingVisible: false }), undefined);
	assert.equal(liveTailPlace({ hidesLiveThinking: true, folds: true, thinking: "tail", thinkingVisible: true }), undefined, "inline full thinking replaces spinner tail");
	assert.equal(liveTailPlace({ hidesLiveThinking: true, folds: false, thinking: "tail", thinkingVisible: true }), undefined, "inline full thinking replaces spinner tail");
	assert.equal(liveTailPlace({ hidesLiveThinking: true, folds: true, thinking: "tail", thinkingVisible: false, liveOpen: true }), undefined, "the open group shows it");
	assert.equal(liveTailPlace({ hidesLiveThinking: true, folds: false, thinking: "collapsed", thinkingVisible: false }), undefined);
});

test("in an open fold group the live thinking shows as its tail when hidden, and a click or ctrl+t shows it in full", () => {
	let mode: ThinkingMode = "tail";
	const undo = installThinkingTail(host({ mode: () => mode, opens: () => true }));
	try {
		const reply = streaming();
		const tail = plain(reply.render(60));
		assert.equal(tail.length, 3, "the newest three lines");
		assert.match(tail.at(-1)!, /step 8 of the plan$/);
		click(reply);
		assert.equal(plain(reply.render(60)).length, 8, "a click: every step");
		click(reply);
		reply.setHideThinkingBlock(false);
		assert.equal(plain(reply.render(60)).length, 8, "ctrl+t: every step");
		reply.setHideThinkingBlock(true);
		assert.equal(plain(reply.render(60)).length, 3, "ctrl+t back to hidden: compact tail");
		mode = "collapsed";
		reply.updateContent(live(), true);
		assert.equal(plain(reply.render(60)).length, 3, "collapsed has no live label; in an open group it shows the tail");
	} finally {
		undo();
	}
});

test("outside an open group live thinking stays out of the transcript while hidden, and shows in full when ctrl+t reveals thinking", () => {
	for (const over of [{}, { opens: () => false }] as Partial<ThinkingHost>[]) {
		const undo = installThinkingTail(host(over));
		try {
			const reply = streaming(true);
			assert.deepEqual(plain(reply.render(60)), []);
			reply.setHideThinkingBlock(false);
			assert.equal(plain(reply.render(60)).length, 8, "ctrl+t shows full thinking inline");
			reply.setHideThinkingBlock(true);
			assert.deepEqual(plain(reply.render(60)), [], "hiding again returns live thinking to the spinner tail");
		} finally {
			undo();
		}
	}
	const undoFolded = installThinkingTail(host({ folds: () => true }));
	try {
		const reply = streaming(true);
		assert.deepEqual(plain(reply.render(60)), []);
	} finally {
		undoFolded();
	}
});

test("Tool Display hears Pi's hide-thinking setting from each reply it builds and from ctrl+t", () => {
	const heard: boolean[] = [];
	const undo = installThinkingTail(host({ hidden: (hide) => { heard.push(hide); } }));
	try {
		const reply = streaming(true);
		assert.equal(heard.at(-1), true);
		reply.setHideThinkingBlock(false);
		assert.equal(heard.at(-1), false);
		const aside = new AssistantMessageComponent(undefined, true);
		markAside(aside);
		aside.updateContent(live(), true);
		assert.equal(heard.at(-1), false, "a reply drawn outside Pi's transcript keeps the setting it was made with");
	} finally {
		undo();
	}
});

test("a reply drawn outside Pi's transcript shows its live thinking itself, as no spinner draws it there", () => {
	const undo = installThinkingTail(host());
	try {
		const reply = new AssistantMessageComponent(undefined, true);
		markAside(reply);
		reply.updateContent(live(), true);
		assert.equal(plain(reply.render(60)).length, 3, "the tail");
		reply.updateContent({ role: "assistant", content: [{ type: "thinking", thinking: LIVE }, { type: "text", text: "Done." }] } as never, false);
		assert.deepEqual(plain(reply.render(60)), ["∴ Thought for 1.0s", "● Done."], "once done, the label as in Pi's transcript");
	} finally {
		undo();
	}
});

test("an empty thinking block at the end does not make the reply's finished thinking live", () => {
	const undo = installThinkingTail(host());
	try {
		const reply = new AssistantMessageComponent(undefined, true);
		reply.updateContent({ role: "assistant", content: [{ type: "thinking", thinking: "Plan." }, { type: "text", text: "Said." }, { type: "thinking", thinking: "" }] } as never, true);
		assert.deepEqual(plain(reply.render(60)), ["∴ Thought for 1.0s", "● Said."]);
	} finally {
		undo();
	}
});

test("a label reads the time of its own run, counted as the timer counts runs, empty ones too", () => {
	const undo = installThinkingTail(host({ summary: (_message, run) => `∴ run ${run}` }));
	try {
		const reply = new AssistantMessageComponent({ role: "assistant", content: [{ type: "thinking", thinking: "" }, { type: "text", text: "Let me look." }, { type: "thinking", thinking: "Mull after." }], stopReason: "stop" } as never, true);
		assert.ok(plain(reply.render(60)).includes("∴ run 1"), plain(reply.render(60)).join(" / "));
	} finally {
		undo();
	}
});

test("live thinking starts in the same column as a tail and in full, so a click does not move it", () => {
	const undo = installThinkingTail(host());
	try {
		const reply = new AssistantMessageComponent(undefined, true);
		markAside(reply);
		reply.updateContent(live(), true);
		const column = () => {
			const lines = reply.render(60).map((line) => stripTerminalSequences(line).replace(/\u00a0/g, " "));
			const last = lines.filter((line) => line.includes("step 8 of the plan")).at(-1)!;
			return last.search(/\S/);
		};
		const tail = column();
		click(reply);
		assert.equal(column(), tail, "in full");
		reply.updateContent({ role: "assistant", content: [{ type: "thinking", thinking: LIVE }, { type: "text", text: "Done." }] } as never, false);
		assert.equal(column(), tail, "finished, still in full as the click left it");
	} finally {
		undo();
	}
});
