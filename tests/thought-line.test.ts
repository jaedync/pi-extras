/** The one line of live thinking under a folded run, streamed at every speed a model has. */
import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { FADED_MS, overwriteColors, WRITE_RATE } from "../lib/band/overwrite.ts";
import { ThoughtLine } from "../lib/tool-display/thought-line.ts";

const theme = {
	fg: (_key: string, text: string) => `\x1b[38;2;150;150;150m${text}\x1b[39m`,
	getFgAnsi: (key: string) => (key === "text" ? "\x1b[38;2;240;240;240m" : "\x1b[38;2;150;150;150m"),
	getBgAnsi: () => "\x1b[48;2;20;20;20m",
};
const colors = overwriteColors(theme)!;
const plain = (painted: string) => painted.replace(/\x1b\[[0-9;]*m/g, "");
const SENTENCES = [
	"The old shape held the width and the height of every row.",
	"The new one adds a list of entries beside them, so a reader can tell which rows changed.",
	"That needs a test first.",
	"I will write one that draws the same frame two times and counts what was painted.",
	"Good.",
	"Then the cache can go in.",
];
/** Sentences that all differ from their first letter on, as those of a real thought do. */
const LONG = Array.from({ length: 200 }, (_, at) => `${"ABCDEFGHIJKLMNOPQRSTUVW"[at % 23]}${at} ${["holds the width and the height of its row", "adds a list of entries beside them, so a reader can tell which rows changed", "needs a test first", "draws the same frame two times and counts what was painted"][at % 4]}.`);
const PROSE = LONG.slice(0, 40).join(" ");
const FRAME = 60;

interface Frame { readonly now: number; readonly text: string; readonly painted: string; readonly arrived: string }

/** Streams `text` at `rate` characters a second, a frame at a time, and `after` ms more once it ended. */
function stream(text: string, rate: number, { room = 100, after = 4_000, line = new ThoughtLine(), from = 0 } = {}): { frames: Frame[]; line: ThoughtLine; now: number } {
	const frames: Frame[] = [];
	const took = (text.length / rate) * 1_000;
	let now = from, ended = false;
	for (; now <= from + took + after; now += FRAME) {
		const arrived = text.slice(0, Math.floor(((now - from) / 1_000) * rate));
		const over = arrived.length >= text.length;
		if (!ended) line.note(arrived, over);
		ended = over;
		const painted = line.draw(room, now, colors);
		frames.push({ now, painted, text: plain(painted), arrived });
	}
	return { frames, line, now };
}
/** Columns from the left that hold the same in both. */
const same = (a: string, b: string) => { let at = 0; while (at < a.length && a[at] === b[at]) at++; return at; };

test("while the line keeps up, a frame changes only what the writing edge passed", () => {
	const step = Math.ceil((FRAME * WRITE_RATE) / 1_000) + 1;
	for (const rate of [20, 35, 50]) {
		const { frames } = stream(PROSE, rate, { after: 0 });
		frames.slice(1).forEach((frame, index) => {
			const before = frames[index]!.text;
			assert.ok(visibleWidth(frame.text) <= 100, `${rate}/s at ${frame.now}: fits`);
			// What is new sits in one run of a few columns; ahead of it only old words, or the room they left.
			const edge = [...frame.text].map((char, at) => (char !== " " && char !== (before[at] ?? " ") ? at : -1)).filter((at) => at >= 0);
			if (edge.length === 0) return;
			assert.ok(edge.at(-1)! - edge[0]! < step + 1, `${rate}/s at ${frame.now}: ${JSON.stringify([before, frame.text])}`);
		});
	}
});

test("a slow model's words show as they come, over the sentence before", () => {
	const { frames } = stream(`${SENTENCES[0]} ${SENTENCES[1]}`, 40, { after: 0 });
	// The sentence before rests a moment first, so the new one starts a little late and catches up.
	const second = frames.filter((frame) => frame.arrived.length > SENTENCES[0]!.length + 60);
	assert.ok(second.length > 10);
	for (const frame of second) {
		const so_far = frame.arrived.slice(SENTENCES[0]!.length + 1);
		assert.ok(same(frame.text, so_far) >= so_far.length - 6, `${JSON.stringify(frame.text)} follows ${JSON.stringify(so_far)}`);
	}
	const crossing = frames.find((frame) => frame.arrived.length > SENTENCES[0]!.length + 30)!;
	assert.match(crossing.text, /^The new one adds .* of every row\.$/, "the old sentence's end is still there");
});

test("a fast model skips sentences rather than speed up, and what shows is always whole and lasts", () => {
	const frames = stream(LONG.join(" "), 4_000).frames.filter((frame) => !frame.text.includes("─"));
	const read = frames.filter((frame, index) => index + 1 < frames.length && frame.text !== "" && frames[index + 1]!.text[0] !== frame.text[0]);
	assert.ok(read.length >= 2);
	for (const frame of read) for (const part of frame.text.split(/(?<=\.) /)) assert.ok(LONG.includes(part), JSON.stringify(frame.text));
	const slow = stream(PROSE, 200).frames;
	const shown = [...new Set(slow.map((frame) => frame.text).filter((text) => LONG.includes(text)))];
	assert.ok(shown.length >= 8, `several sentences are read on the way: ${shown.length}`);
});

test("words that stream are written in; a sentence that was ready turns over whole, so the two look different", () => {
	const looks = (rate: number) => stream(wide.slice(0, 200).join(" ").slice(0, rate * 12), rate, { room: 130, after: 0 }).frames.map((frame) => frame.text);
	assert.ok(!looks(60).some((text) => text.includes("─")), "nothing turns while the words are live");
	const fast = looks(900).slice(looks(900).findIndex((text) => text.includes("─")));
	assert.ok(fast.filter((text, index) => text.includes("─") && !fast[index - 1]?.includes("─")).length >= 3);
	for (const text of fast) assert.ok(text.includes("─") || wide.includes(text), `half a line: ${text}`);
});

test("a sentence that is still open, or that waited only a moment, is written in", () => {
	const shows = (first: string, then: string) => {
		const line = new ThoughtLine();
		line.note(first, false);
		const seen = watch(line, 0, 1_800, 220);
		line.note(then, false);
		return [...seen, ...watch(line, 1_860, 900, 220)];
	};
	const open = `The container keeps its children ${"and all that belongs to them ".repeat(5)}`.trim();
	assert.ok(open.length > 150 && !shows(SENTENCES[0]!, `${SENTENCES[0]} ${open}`).some((text) => text.includes("─")), "open");
	assert.ok(!shows(SENTENCES[0]!, `${SENTENCES[0]} ${SENTENCES[3]}`).some((text) => text.includes("─")), "one short sentence behind");
	assert.ok(shows(SENTENCES[0]!, `${SENTENCES[0]} ${wide.slice(0, 3).join(" ")}`).some((text) => text.includes("─")), "three behind");
});

test("a sentence that has been there for less than a second is written in", () => {
	const line = new ThoughtLine();
	line.note(SENTENCES[0]!, false);
	const seen = watch(line, 0, 600, 120);
	line.note(`${SENTENCES[0]} ${SENTENCES[2]} And`, false);
	seen.push(...watch(line, 660, 2_000, 120));
	assert.ok(seen.includes(SENTENCES[2]!), "its turn came");
	assert.ok(!seen.some((text) => text.includes("─")), "written in");
});

test("a new thought's first sentence is written in, whatever the thought before it had", () => {
	const line = new ThoughtLine();
	line.note(SENTENCES[1]!, true);
	watch(line, 0, 4_000, 120);
	line.note(SENTENCES[2]!, false);
	const seen = watch(line, 4_060, 1_500, 120);
	assert.equal(seen.at(-1), SENTENCES[2]);
	assert.ok(!seen.some((text) => text.includes("─")));
});

test("a new heading's first sentence is written in, whatever the heading before it had", () => {
	const line = new ThoughtLine();
	line.note(`**One**\n\n${SENTENCES[1]}`, false);
	watch(line, 0, 4_000, 120);
	line.note(`**One**\n\n${SENTENCES[1]}\n\n**Two**\n\n${SENTENCES[2]} And`, false);
	const seen = watch(line, 4_060, 1_500, 120);
	assert.ok(seen.includes(`Two · ${SENTENCES[2]}`));
	assert.ok(!seen.some((text) => text.includes("─")));
});

test("a short line that is all written lets the old words fade, also when the model goes far ahead", () => {
	const line = new ThoughtLine();
	line.note(wide[0]!, true);
	watch(line, 0, 4_000, 130);
	line.note(`${SENTENCES[2]} And`, false);
	const seen = watch(line, 4_060, 240, 130);
	assert.ok(seen.at(-1)!.startsWith(SENTENCES[2]!) && seen.at(-1)!.length > SENTENCES[2]!.length, `old words still show: ${seen.at(-1)}`);
	line.note(`${SENTENCES[2]} And ${wide.slice(1, 6).join(" ")}`, false);
	assert.ok(!watch(line, 4_360, 400, 130).some((text) => text.includes("─")));
});

test("once the model is far past a line that is still written, the rest of it turns over too", () => {
	const whole = (rate: number) => stream(wide.join(" ").slice(0, rate * 3), rate, { room: 130, after: 0 }).frames.find((frame) => frame.text === wide[0])!.now;
	const written = (wide[0]!.length * 1_000) / WRITE_RATE;
	assert.ok(whole(1_000) <= written - 300, `${whole(1_000)} ms`);
	assert.ok(whole(130) >= written - FRAME, `${whole(130)} ms`);
	const over = stream(SENTENCES[0]!, 500, { after: 2_000 });
	const { frames } = stream(wide.join(" ").slice(0, 3_000), 1_000, { room: 130, after: 0, line: over.line, from: over.now });
	const first = frames.slice(0, frames.findIndex((frame) => frame.text === wide[0]));
	assert.ok(first.some((frame) => frame.text.startsWith(wide[0]!.slice(0, 12)) && frame.text.includes("─")), "the old words behind the pen show their edge");
});

test("a sentence that was all there for a second turns over too, however little waits", () => {
	const last = "That gives each of the rows a place of its own.";
	for (const ends of [true, false]) {
		const line = new ThoughtLine();
		line.note(`${SENTENCES[0]} ${last}`, ends);
		const seen = watch(line, 0, 6_000, 120);
		assert.ok(seen.some((text) => text.includes("─")), `ended: ${ends}`);
		for (const text of seen.slice(seen.indexOf(SENTENCES[0]!))) assert.ok(text.includes("─") || text === SENTENCES[0] || text === last, `ended: ${ends}, half a line: ${text}`);
	}
});

test("a finished line that gets a short sentence more shows no old words, however much comes after it", () => {
	const line = new ThoughtLine();
	const second = "The key lacks the width of it.";
	line.note(`${wide[0]} ${second}`, false);
	const before = watch(line, 0, 4_000, 130);
	assert.equal(before.at(-1), second);
	line.note(`${wide[0]} ${second} Good. ${wide.slice(1, 4).join(" ")}`, false);
	for (const text of watch(line, 4_060, 300, 130)) assert.ok(text.startsWith(second) && !text.includes("─") && !/holds|row beside/.test(text), text);
});

test("text under several later headings counts as ahead", () => {
	const line = new ThoughtLine();
	const one = `**One**\n\n${wide[0]}`;
	line.note(one, false);
	let now = 0;
	for (; now < 600; now += FRAME) line.draw(130, now, colors);
	line.note(`${one}\n\n**Two**\n\n${wide.slice(1, 9).join(" ")}\n\n**Three**\n\nThen the short end of it all.`, false);
	while (plain(line.draw(130, now, colors)).startsWith("One")) now += FRAME;
	assert.ok(now >= 2_400, `went on after ${now} ms`);
});

test("a line that got narrow and wide again has all its words, also one of an earlier thought", () => {
	const line = new ThoughtLine();
	line.note(wide[0]!, true);
	watch(line, 0, 4_000, 130);
	line.note("", false);
	assert.ok(visibleWidth(plain(line.draw(60, 4_060, colors))) <= 60);
	assert.equal(plain(line.draw(130, 4_120, colors)), wide[0]);
});

test("what came before a heading does not count as ahead", () => {
	const line = new ThoughtLine();
	const text = `**One**\n\n${wide.slice(0, 9).join(" ")}\n\n**Two**\n\n${SENTENCES[0]} ${SENTENCES[5]}`;
	line.note(text, false);
	const other = watch(line, 0, 2_000, 130).findIndex((shown) => shown.startsWith("Two · Then"));
	assert.ok(other > 0 && other * FRAME <= 1_500, `went on after ${other * FRAME} ms`);
});

test("what a call does is always written in", () => {
	const line = new ThoughtLine();
	line.note(wide.slice(0, 20).join(" "), true);
	for (let now = 0; now < 3_000; now += FRAME) line.draw(120, now, colors);
	line.call(["Run the tests of the whole package and then the ones of the other package too"], true);
	const seen = watch(line, 3_000, 2_000, 120);
	assert.ok(!seen.some((text) => text.includes("─")));
	assert.ok(seen.some((text) => /^Run the te/.test(text) && !text.includes("other package")));
});

/** Each line that was written in full, and how long after its first letter the next one began. */
function lasted(frames: readonly Frame[], sentences: readonly string[]): Array<{ readonly text: string; readonly ms: number }> {
	const starts = frames.filter((frame, index) => frame.text !== "" && (index === 0 || frames[index - 1]!.text === "" || (sentences.includes(frames[index - 1]!.text) && frames[index - 1]!.text !== frame.text)));
	return starts.slice(0, -1).map((start, index) => {
		const end = starts[index + 1]!.now;
		return { text: frames.findLast((frame) => frame.now < end)!.text, ms: end - start.now };
	});
}
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVW";
const wide = Array.from({ length: 1_200 }, (_, at) => `${LETTERS[at % 23]}${at} holds the width and the height of its row beside a list of the entries that changed since then.`);

test("while the model is far ahead, a line stays as long as it takes to read", () => {
	for (const rate of [400, 1_600, 8_000]) {
		const read = lasted(stream(wide.join(" ").slice(0, rate * 14), rate, { room: 120, after: 0 }).frames, wide);
		assert.ok(read.length >= 3, `${rate}/s: ${read.length}`);
		for (const { ms, text } of read) assert.ok(ms >= 2_400 && ms <= 3_200, `${rate}/s: ${ms} ms for ${text}`);
	}
});

test("no line stays longer than three seconds, however wide it is", () => {
	const long = wide.map((sentence) => `${sentence.slice(0, -1)}, and it says the same of each of the rows that come after this one in the list.`);
	const read = lasted(stream(long.join(" ").slice(0, 14_000), 1_000, { room: 240, after: 0 }).frames, long);
	assert.ok(read.length >= 3);
	for (const { ms } of read) assert.ok(ms >= 2_800 && ms <= 3_200, `${ms} ms`);
});

test("text under later headings counts as ahead too", () => {
	const line = new ThoughtLine();
	const first = `**One**\n\n${wide[0]}`;
	const later = `${first}\n\n**Two**\n\n${wide.slice(1, 9).join(" ")}`;
	let now = 0;
	for (; now < 600; now += FRAME) { line.note(first, false); line.draw(130, now, colors); }
	line.note(later, false);
	while (plain(line.draw(130, now, colors)).startsWith("One")) now += FRAME;
	assert.ok(now >= 2_400, `went on after ${now} ms`);
});

test("the choice counts the words that fit beside the heading", () => {
	const late = "The list has a row for each of the files that are in there, so I'll keep the key.";
	const text = `**Checking the layout of it**\n\n${wide[0]} ${late} ${"It goes on for a while in here. ".repeat(12)}`;
	const said = (room: number) => new Set(stream(text, 6_000, { room, after: 0 }).frames.concat(watchOn(text, room)).map((frame) => frame.text));
	assert.ok([...said(150)].some((line) => line.includes("I'll keep the key")), "it fits, and counts");
	assert.ok(![...said(90)].some((line) => line.includes("The list has a row")), "it does not, so the sentence is a plain one");
});

test("a short line needs less time, also when the model is far ahead", () => {
	const short = Array.from({ length: 900 }, (_, at) => `${LETTERS[at % 23]}${at} holds the width of its own row.`);
	const read = lasted(stream(short.join(" ").slice(0, 8_000), 800, { room: 120, after: 0 }).frames, short);
	assert.ok(read.length >= 5);
	for (const { ms, text } of read) assert.ok(ms >= 900 && ms <= 1_500, `${ms} ms for ${text}`);
});

test("a line that keeps up shows every sentence in turn, whatever each says", () => {
	const mixed = wide.slice(0, 20).map((sentence, at) => (at % 3 === 0 ? sentence.replace("holds", "is wrong and never holds") : sentence));
	const read = lasted(stream(mixed.join(" "), 70, { room: 130, after: 0 }).frames, mixed);
	assert.deepEqual(read.map(({ text }) => text), mixed.slice(0, read.length));
	assert.ok(read.length >= 18);
});

test("a call, the end of the thought and the next thought do not wait for a line to be read", () => {
	const far = wide.slice(0, 40).join(" ");
	const over = (after: (line: ThoughtLine, now: number) => void): number => {
		const line = new ThoughtLine();
		line.note(far.slice(0, 200), false);
		let now = 0;
		for (; now < 600; now += FRAME) line.draw(120, now, colors);
		line.note(far, false);
		for (; now < 1_200; now += FRAME) line.draw(120, now, colors);
		const before = plain(line.draw(120, now, colors));
		after(line, now);
		while (plain(line.draw(120, now, colors)).slice(0, 3) === before.slice(0, 3)) now += FRAME;
		return now;
	};
	assert.ok(over(() => {}) >= 2_400, "it waits while the thought goes on");
	assert.ok(over((line) => line.call(["Run the tests"], true)) <= 1_700);
	assert.ok(over((line) => line.note(far, true)) <= 1_700);
	assert.ok(over((line) => { line.note(far, true); line.note(wide.slice(40, 60).join(" "), false); }) <= 1_700);
});

test("each line of words stays a moment after its last one", () => {
	const { frames } = stream(PROSE, 2_000);
	let since = 0;
	const rests: number[] = [];
	frames.forEach((frame, index) => {
		if (index > 0 && frame.text !== frames[index - 1]!.text) {
			if (frame.now - since > 2 * FRAME) rests.push(frame.now - since);
			since = frame.now;
		}
	});
	assert.ok(rests.length >= 1);
	for (const rest of rests) assert.ok(rest >= 400, `rested ${rest}`);
});

test("a thought that ended rests on its last sentence, and then costs nothing", () => {
	const { frames, line, now } = stream(`${SENTENCES[0]} ${SENTENCES[1]} So two wri`, 900, { after: 6_000 });
	assert.equal(frames.at(-1)!.text, SENTENCES[1]);
	assert.equal(line.moving(now), false);
	assert.equal(line.draw(100, now + 60, colors), line.draw(100, now + 120, colors));
});

test("a heading leads its sentences and keeps its place; a new block's heading is written over it", () => {
	const block = (heading: string, words: string) => `**${heading}**\n\n${words}`;
	const text = `${block("Checking the layout", `${SENTENCES[0]} ${SENTENCES[1]}`)}\n\n${block("Planning the test", SENTENCES[3]!)}`;
	const { frames } = stream(text, 45, { room: 140, after: 5_000 });
	const at = frames.findIndex((frame) => frame.text.startsWith("Checking the layout · "));
	const next = frames.findIndex((frame) => frame.text.startsWith("P"));
	assert.ok(at > 0 && next > at);
	for (const frame of frames.slice(at, next)) assert.ok(frame.text.startsWith("Checking the layout · "), frame.text);
	assert.equal(frames.at(-1)!.text, `Planning the test · ${SENTENCES[3]}`);
});

test("on a narrow line the heading goes first, alone, and then its words have all of it", () => {
	const { frames } = stream(`**Checking the layout**\n\n${SENTENCES[0]}`, 200, { room: 34, after: 6_000 });
	const texts = new Set(frames.map((frame) => frame.text));
	assert.ok(texts.has("Checking the layout"));
	assert.ok(texts.has("The old shape held the width and…"));
	assert.equal(frames.at(-1)!.text, "The old shape held the width and…");
});

test("every line is the start of a sentence, at every speed and width", () => {
	const long = Array.from({ length: 30 }, (_, at) => `${"ABCDEFGHIJKLMNOPQRSTUVW"[at % 23]}${at} holds the width and the height of its row, ${"and the list of entries beside them ".repeat(1 + (at % 4))}too.`);
	for (const rate of [40, 200, 2_000]) for (const room of [40, 100, 160]) {
		const { frames } = stream(long.join(" "), rate, { room });
		const rested = new Set(frames.filter((frame, index) => frame.text !== "" && frames.slice(index, index + 6).every((next) => next.text === frame.text)).map((frame) => frame.text));
		assert.ok(rested.size >= 1, `${rate}/s in ${room}`);
		for (const text of rested) assert.ok(long.some((sentence) => sentence.startsWith(text.replace(/…$/, ""))), `${rate}/s in ${room}: ${text}`);
	}
});

test("a slow model's long sentence fills the line once, and then the line stands still until the next one", () => {
	const long = `The container keeps its children between frames, ${"and it goes on for a while, ".repeat(10)}until it ends.`;
	const { frames } = stream(`${long} ${SENTENCES[0]}`, 40, { room: 60 });
	const full = frames.findIndex((frame) => frame.text.endsWith("…"));
	const next = frames.findIndex((frame) => frame.arrived.length > long.length + 1);
	assert.ok(full > 0 && next - full > 50);
	assert.equal(new Set(frames.slice(full, next).map((frame) => frame.text)).size, 1);
	assert.equal(frames.at(-1)!.text, SENTENCES[0]);
});

test("the next reply's thought is written over the one before", () => {
	const first = stream(SENTENCES[0]!, 500, { after: 2_000 });
	const second = stream(SENTENCES[3]!, 500, { after: 600, line: first.line, from: first.now });
	assert.equal(second.frames[0]!.text, SENTENCES[0], "it stays until there are words to put there");
	assert.ok(second.frames.some((frame) => /^I will wri.*every row\.$/.test(frame.text)));
	assert.equal(stream("", 1, { after: 3_000, line: first.line, from: second.now }).frames.at(-1)!.text, SENTENCES[3]);
});

test("a line that gets narrower or wider keeps to its room", () => {
	const line = new ThoughtLine();
	for (let step = 0; step < 200; step++) {
		const room = 20 + ((step * 7) % 90);
		line.note(PROSE.slice(0, step * 12), false);
		assert.ok(visibleWidth(plain(line.draw(room, step * FRAME, colors))) <= room, `step ${step}`);
	}
});

test("nothing shows before the first word or after it is cleared", () => {
	const line = new ThoughtLine();
	assert.equal(line.draw(80, 0, colors), "");
	line.note("The old shape", false);
	assert.notEqual(line.draw(80, 60, colors), "");
	line.clear();
	assert.equal(line.draw(80, 120, colors), "");
	assert.equal(line.moving(120), false);
});

/** SENTENCES[3], or its start where the line has no room for more. */
const AT_END = /(?:^| · )I will write .*(?:painted\.|…)$/;
/** The line at the end of `text` rests and says its last sentence, whatever `text` does on the way. */
function comesToRest(text: string, says: RegExp, why: string, options: { rate: number; room: number }) {
	const { frames, line, now } = stream(text, options.rate, { room: options.room, after: 12_000 });
	assert.match(frames.at(-1)!.text, says, why);
	assert.equal(line.moving(now), false, `${why}: moves`);
}

test("a line that was whole and gets more words writes them too, at every speed and width", () => {
	const joined = `${SENTENCES[0]} Good. ${SENTENCES[1]} ${SENTENCES[3]}`;
	const dots = `Version 0.51.2 of the package holds the row. ${SENTENCES[3]}`;
	for (const rate of [15, 20, 30, 40, 60, 200]) for (let room = 40; room <= 140; room += 20) {
		comesToRest(joined, AT_END, `short sentence, ${rate}/s in ${room}`, { rate, room });
		comesToRest(dots, AT_END, `dots in a number, ${rate}/s in ${room}`, { rate, room });
	}
});

test("a thought that pauses at a sentence's end goes on after it", () => {
	const line = new ThoughtLine();
	const at = (now: number, text: string) => { line.note(text, false); return plain(line.draw(100, now, colors)); };
	for (let now = 0; now < 5_000; now += FRAME) at(now, SENTENCES[0]!);
	const more = `${SENTENCES[0]} It works. ${SENTENCES[3]}`;
	let last = "";
	for (let now = 5_000; now < 15_000; now += FRAME) last = at(now, more);
	assert.equal(last, SENTENCES[3]);
});

test("a link before the next heading leaves the line free for it, and its address never shows", () => {
	const text = `Look at [the mode](https://example.com/${"a/long/path/".repeat(12)}page) first.\n\n**Planning the change**\n\n${SENTENCES[3]}`;
	for (const rate of [30, 90, 200, 600]) for (const room of [50, 80, 110]) {
		comesToRest(text, AT_END, `${rate}/s in ${room}`, { rate, room });
		for (const frame of stream(text, rate, { room }).frames) assert.doesNotMatch(frame.text, /https|a\/long|\]\(/);
	}
});

test("a line is never wider than its room, also where parts measure less than the whole", () => {
	const line = new ThoughtLine();
	const text = "\u103c\u0e33 \u0e01\u0e33\u0e33 \u1031\u0e33 word \u0e33";
	for (let now = 0; now < 3_000; now += FRAME) {
		line.note(text.slice(0, 1 + now / 100), false);
		for (const room of [1, 2, 5, 9]) assert.ok(visibleWidth(line.draw(room, now, colors)) <= room, `${room} at ${now}`);
	}
});

test("a long fast thought costs little: a frame is well under a millisecond", () => {
	const long = PROSE.repeat(40);
	const line = new ThoughtLine();
	let spent = 0, frames = 0;
	for (let now = 0, end = 0; end < long.length; now += FRAME, end += 400, frames++) {
		line.note(long.slice(0, end), false);
		const before = performance.now();
		line.draw(120, now, colors);
		spent += performance.now() - before;
	}
	assert.ok(spent / frames < 3, `${(spent / frames).toFixed(3)} ms a frame`);
	assert.ok(FADED_MS < 1_000);
});

/** `text` arrives at once and the thought goes on: what shows over the next seconds. */
function watchOn(text: string, room: number): Frame[] {
	const line = new ThoughtLine();
	line.note(text, false);
	return watch(line, 0, 12_000, room).map((shown, index) => ({ now: index * FRAME, text: shown, painted: shown, arrived: text }));
}

/** Draws `line` a frame at a time from `from` for `ms`, and gives what showed. */
function watch(line: ThoughtLine, from: number, ms: number, room = 100): string[] {
	const seen: string[] = [];
	for (let now = from; now <= from + ms; now += FRAME) seen.push(plain(line.draw(room, now, colors)));
	return seen;
}
const rested = (seen: readonly string[]) => seen.filter((text, at) => text !== "" && text !== seen[at - 1] && seen.slice(at, at + 6).every((next) => next === text));

test("a call's words go over the thought, stay while it runs, and the next thought goes over them", () => {
	const { line, now } = stream(SENTENCES[0]!, 500, { after: 2_000 });
	line.call(["search for kv in lib", "check git status"], true);
	const seen = watch(line, now, 6_000);
	assert.ok(seen.some((text) => /^Search for.*every row\.$/.test(text)), "written over it");
	assert.equal(seen.at(-1), "Search for kv in lib, check git status");
	const after = stream(SENTENCES[3]!, 500, { after: 2_000, line, from: now + 6_060 });
	assert.equal(after.frames.at(-1)!.text, SENTENCES[3]);
});

test("a call that is still written grows on the line, and goes on once it is all there", () => {
	const line = new ThoughtLine();
	line.call(["search for kv"], false);
	assert.equal(watch(line, 0, 1_500).at(-1), "Search for kv");
	line.call(["search for kv in lib"], false);
	const grown = watch(line, 1_560, 400);
	assert.ok(grown.every((text) => text.startsWith("Search for kv")), "what is there stays");
	assert.equal(grown.at(-1), "Search for kv in lib");
	line.call(["search for kv in lib", "check git status"], true);
	assert.equal(watch(line, 2_020, 1_000).at(-1), "Search for kv in lib, check git status");
});

test("a burst of calls shows some of them for a second each, and ends on the last", () => {
	const line = new ThoughtLine();
	const seen: string[] = [];
	for (let at = 0; at < 40; at++) {
		line.call([`read file-${at}.ts`], true);
		seen.push(...watch(line, at * 120, 60));
	}
	seen.push(...watch(line, 4_800, 4_000));
	const stood = rested(seen);
	assert.ok(stood.length >= 3 && stood.length <= 8, `${stood.length}: ${stood}`);
	assert.equal(seen.at(-1), "Read file-39.ts");
	assert.ok(seen.slice(20).every((text) => text.startsWith("Read file-")), "what both lines say stays where it is");
});

test("a list too long for the line is cut; while the call is written, the line goes on with the rest", () => {
	const parts = Array.from({ length: 6 }, (_, at) => `search for thing-${at} in folder-${at}`);
	const running = new ThoughtLine();
	running.call(parts, true);
	assert.deepEqual([...new Set(rested(watch(running, 0, 8_000, 60)))], ["Search for thing-0 in folder-0, search for thing-1 in…"], "a call that runs keeps the start");
	const written = new ThoughtLine();
	const seen: string[] = [];
	for (let at = 1; at <= 6; at++) {
		written.call(parts.slice(0, at), false);
		seen.push(...watch(written, at * 2_000, 1_940, 60));
	}
	const stood = [...new Set(rested(seen))];
	assert.equal(stood[0], "Search for thing-0 in folder-0");
	assert.ok(stood.includes("Search for thing-1 in folder-1, search for thing-2 in…"), JSON.stringify(stood));
	assert.match(stood.at(-1)!, /thing-5/);
});

test("the same words again change nothing, and a call without words leaves the line as it is", () => {
	const line = new ThoughtLine();
	line.call(["read a.ts"], true);
	const now = 5_000;
	watch(line, 0, now);
	line.call(["read a.ts"], true);
	line.call([], false);
	assert.equal(line.draw(100, now + 60, colors), line.draw(100, now + 120, colors));
	assert.equal(line.moving(now + 120), false);
	assert.equal(plain(line.draw(100, now + 180, colors)), "Read a.ts");
	line.clear();
	assert.equal(line.draw(100, now + 240, colors), "");
});

test("a call's line keeps to any room, and to a line that changes its room", () => {
	const line = new ThoughtLine();
	line.call(["search for 缓存的世代编号 in lib/fold", "check git status", "run the tests"], false);
	for (let step = 0; step < 300; step++) {
		const room = 1 + ((step * 7) % 90);
		assert.ok(visibleWidth(plain(line.draw(room, step * FRAME, colors))) <= room, `step ${step}`);
	}
});
