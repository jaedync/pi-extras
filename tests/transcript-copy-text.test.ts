import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { AssistantMessageComponent, getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { Markdown, stripTerminalSequences } from "@earendil-works/pi-tui";
import { copyText, type CopyDeps, type SelectedRow } from "../lib/transcript/copy-text.ts";

initTheme("dark");

const deps = (sources: readonly string[] = [], over: Partial<CopyDeps> = {}): CopyDeps => ({ sources: () => sources, copiedAs: () => undefined, now: () => 0, ...over });
const rowsOn = (room: number, full: readonly string[]): SelectedRow[] => full.map((line) => ({ full: line.trimEnd(), text: line.trimEnd(), from: 0, room }));
/** Rows on a wide screen, where none of them can have been wrapped. */
const rows = (...full: string[]) => rowsOn(200, full);
const drawn = (source: string, width: number) => rowsOn(width, new Markdown(source, 2, 0, getMarkdownTheme()).render(width).map((line) => stripTerminalSequences(line)));

test("a line the screen wrapped is copied as one line", () => {
	const source = "The hub reads only the herdr agent list, which now returns no agents at all.";
	const shown = drawn(source, 34);
	assert.ok(shown.length > 2);
	assert.equal(copyText(shown, deps([source])), source);
});

test("line breaks the source has stay, in lists and between paragraphs", () => {
	const source = "First paragraph that is long enough to wrap twice here.\n\nSecond one.\n\n- item one is also long enough to wrap\n- item two\n  - nested item\n\nLast.";
	for (const width of [24, 30, 41, 80]) assert.equal(copyText(drawn(source, width), deps([source])), source, `width ${width}`);
});

test("a long word cut by the edge joins without a space", () => {
	const url = `https://example.com/${"path/segment".repeat(6)}`;
	const source = `See ${url} for more`;
	assert.equal(copyText(drawn(source, 30), deps([source])).replace(/ \(https.*$/, ""), source);
});

test("the margin, the rail and the status glyph are not copied", () => {
	assert.equal(copyText(rows("● Ran it.", "  Then this."), deps()), "Ran it.\nThen this.");
	assert.equal(copyText(rows("❯ fix the bug"), deps()), "fix the bug");
	assert.equal(copyText(rows("  │ user  1m0s", "  │   sys  2s"), deps()), "user  1m0s\n  sys  2s");
	assert.equal(copyText(rows("● Steps", "  - one", "    two"), deps()), "Steps\n- one\n  two");
});

test("a selection that starts and ends inside rows keeps to the selected part", () => {
	const source = "alpha beta gamma delta epsilon zeta eta theta";
	const part: SelectedRow[] = [{ full: "● alpha beta gamma delta", text: "beta gamma delta", from: 8, room: 26 }, { full: "  epsilon zeta eta theta", text: "  epsilon zeta", from: 0, room: 26 }];
	assert.equal(copyText(part, deps([source])), "beta gamma delta epsilon zeta");
	assert.equal(copyText([{ full: "  epsilon zeta", text: "on", from: 7, room: 26 }], deps()), "on");
});

test("rows no source has keep their breaks, and so does code", () => {
	assert.equal(copyText(rows("  one two three four", "  five six seven eight"), deps(["something else"])), "one two three four\nfive six seven eight");
	const code = "const first = compute(alpha);\nconst second = compute(beta);";
	assert.equal(copyText(rows("    const first = compute(alpha);", "    const second = compute(beta);"), deps([`text\n\n\`\`\`ts\n${code}\n\`\`\``])), code);
});

test("code keeps its indentation, as tabs where the source has tabs", () => {
	const code = "func main() {\n\tfmt.Println(greeting)\n\t\treturn nothing\n}";
	const source = `Run:\n\n\`\`\`go\n${code}\n\`\`\`\n`;
	assert.equal(copyText(rows("    func main() {", "       fmt.Println(greeting)", "          return nothing", "    }"), deps([source])), code);
});

test("a row with a label copies without it, and a row that is only a label not at all", () => {
	const as = (shown: string) => (shown.trim() === "sh    copy" ? null : shown.trim() === "│ a quote   copy" ? 4 : undefined);
	assert.equal(copyText(rows("  intro", "   sh    copy", "   ls -la", "  after"), deps([], { copiedAs: as })), "intro\n ls -la\nafter");
	assert.equal(copyText(rows("  │ a quote   copy"), deps([], { copiedAs: as })), "a quote");
});

test("blank rows at the ends of a selection are left out", () => {
	assert.equal(copyText(rows("", "  text", "", ""), deps()), "text");
	assert.equal(copyText(rows("", "  "), deps()), "");
});

test("the search for sources ends on time, and the rows keep their breaks", () => {
	let now = 0;
	const source = "words that wrap over the edge of the screen here";
	const slow = deps([], { now: () => now, sources: function* () { now = 10_000; yield source; } });
	assert.equal(copyText(rowsOn(28, ["  words that wrap over the", "  edge of the screen here"]), slow), "words that wrap over the\nedge of the screen here");
});

const CODE = "export function alpha(value: number) {\n\tif (value > 1) {\n\t\treturn value + 1;\n\t}\n\n\treturn value;\n}\n\nexport function beta(value: number) {\n\treturn value - 1;\n}\n\n// ---\n\nexport const gamma = [\n\t1,\n];";

test("rows with no letters keep the source's line breaks and indentation around them", () => {
	const source = `Here:\n\n\`\`\`ts\n${CODE}\n\`\`\`\n\nDone.`;
	const shown = CODE.split("\n").map((line) => `    ${line.replaceAll("\t", "   ")}`);
	assert.equal(copyText(rows(...shown), deps([source])), CODE);
	for (let from = 0; from < shown.length; from++) {
		if (shown[from]!.trim() === "") continue;
		for (let to = from + 1; to <= shown.length; to++) {
			if (shown[to - 1]!.trim() === "") continue;
			assert.equal(copyText(rows(...shown.slice(from, to)), deps([source])).split("\n").length, to - from, `rows ${from} to ${to}`);
		}
	}
});

test("a table and a rule copy with the rows they have on the screen", () => {
	const source = "Before the table is this line.\n\n| name | size |\n|---|---|\n| alpha | one |\n| bravo | two |\n\n---\n\nAfter the table is this line.";
	const shown = drawn(source, 80);
	const first = shown.findIndex((row) => row.text.trim() !== "");
	const last = shown.findLastIndex((row) => row.text.trim() !== "");
	assert.equal(copyText(shown, deps([source])), shown.slice(first, last + 1).map((row) => row.text.slice(2)).join("\n"));
});

test("marks on a row of their own go to the line they are from", () => {
	const wrapped = "\treturn settings.project().showHardwareCursor ?? settings.global().showHardwareCursor;";
	assert.equal(copyText(rowsOn(50, ["       return settings.project().showHardwareCursor", "    ??", "    settings.global().showHardwareCursor;"]), deps([`{\n${wrapped}\n}`])), wrapped);
	const closed = "\ttry { return shimmer(segments, tone); } catch { return undefined; }\n}";
	assert.equal(copyText(rowsOn(74, ["       try { return shimmer(segments, tone); } catch { return undefined; }", "    }"]), deps([`{\n${closed}\nnext one`])), closed);
});

test("a selection that starts with a comment's opener keeps its indentation", () => {
	const code = "\t/**\n\t * Moves the row to the right.\n\t */\n\tmove(): void;";
	assert.equal(copyText(rows("       /**", "        * Moves the row to the right.", "        */", "       move(): void;"), deps([`class Row {\n\tid = 1;\n\n${code}\n}`])), code);
});

test("nested code is copied with its source's indentation on every row, also after a wrapped line", () => {
	const code = "\t\tconst found = await search({ query, limit: 20, order: 'newest' });\n\t\tif (!found) {\n\t\t\treturn [];\n\t\t}\n\t};";
	const source = `Then:\n\n\`\`\`ts\n${code}\n\`\`\``;
	const shown = ["          const found = await search({ query, limit: 20, order: 'newest'", "    });", "          if (!found) {", "             return [];", "          }", "       };"];
	assert.equal(copyText(rowsOn(74, shown), deps([source])), code);
	const from: SelectedRow = { full: shown[2]!, text: "if (!found) {", from: 10, room: 74 };
	assert.equal(copyText([from, ...rowsOn(74, shown.slice(3, 5))], deps([source])), "if (!found) {\n\t\t\treturn [];\n\t\t}", "a selection that starts at the text starts with it");
});

test("a heading with no blank line under it in the source is copied without one", () => {
	const source = "## The heading of this part\nThe text right under the heading.";
	assert.match(copyText(drawn(source, 80), deps([source])), /The heading of this part\nThe text right under/);
});

test("rows that are lines of their own never take a joint from a text that has them in one", () => {
	const list = "- alpha handler loaded\n- bravo handler loaded\n- charlie handler loaded";
	for (const quoted of ["you said alpha handler loaded, bravo handler loaded, charlie handler loaded", "you said - alpha handler loaded - bravo handler loaded - charlie handler loaded"]) {
		assert.equal(copyText(drawn(list, 100), deps([quoted, list])), list);
		assert.equal(copyText(drawn(list, 100), deps([quoted])), list, "nor when no other text has them");
	}
});

test("a glyph or a rule the text itself has is copied", () => {
	assert.equal(copyText(rows("  ✓ passed one", "  ✓ passed two"), deps()), "✓ passed one\n✓ passed two");
	assert.equal(copyText(rows("  ❯ npm test"), deps()), "❯ npm test");
	assert.equal(copyText(rows("    │   ├── a.ts", "    │   └── b.ts"), deps()), "│   ├── a.ts\n│   └── b.ts", "in a code card");
	assert.equal(copyText(rows("  │ │   ├── a.ts", "  │ │   └── b.ts"), deps()), "│   ├── a.ts\n│   └── b.ts", "in a tool's rail");
	assert.equal(copyText(rows("  │ ✓ passed one", "  │ ✓ passed two"), deps()), "✓ passed one\n✓ passed two", "in a tool's rail");
	assert.equal(copyText(rows("  │ a │ b │"), deps()), "│ a │ b │", "a table's row");
});

test("the rule of an open group, and the rail inside it, are margin", () => {
	assert.equal(copyText(rows("│ ● bash", "│   │ one", "│   │", "│   │ two"), deps()), "bash\n  one\n\n  two");
	assert.equal(copyText(rows("  │   │ one", "  │   │   two"), deps()), "one\n  two");
});

test("a link near a row's end does not leave a break in its paragraph", () => {
	const source = "Read [the long guide](https://example.com/a/b/c) before you start with any of the work, and then ask.";
	const text = "Read the long guide before you start with any of the work, and then ask.";
	assert.equal(copyText(rowsOn(34, ["  Read the long guide before you", "  start with any of the work, and", "  then ask."]), deps([source])), text);
});

test("a large copy keeps to its time, whatever the text", () => {
	const line = (index: number) => `2026-12-21 10:00:${index % 60} INFO worker ${index % 7} request done status 200 in ${index % 90} ms`;
	const source = Array.from({ length: 4_000 }, (_, index) => line(index)).join("\n");
	const shown = rows(...source.split("\n").map((each) => `  │ ${each}`));
	for (const sources of [[source], ["noise ".repeat(200_000), source.replaceAll("INFO", "WARN")]]) {
		// A clock that each look moves on: past the budget no source is read any more.
		let looks = 0;
		let readLate = 0;
		const texts = function* () { for (const each of sources) { if (looks > 200) readLate++; yield each; } };
		assert.equal(copyText(shown, deps([], { now: () => looks++, sources: texts })), source);
		assert.equal(readLate, 0);
	}
	assert.equal(copyText(shown, deps([source])), source, "and in full where the time allows it");
});

test("any part of a real code file comes back exactly, at any width", () => {
	const folder = new URL("../lib/transcript/", import.meta.url);
	for (const file of readdirSync(folder)) {
		const source = `Here it is:\n\n\`\`\`ts\n${readFileSync(new URL(file, folder), "utf8").trimEnd()}\n\`\`\``;
		for (const width of [50, 80, 170]) {
			const shown = rowsOn(width, new AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text: source }], stopReason: "stop" } as never, false).render(width).map((line) => stripTerminalSequences(line)));
			for (let from = 5; from + 30 < shown.length; from += 37) {
				const copied = copyText(shown.slice(from, from + 30), deps(["noise", source]));
				assert.ok(source.includes(copied), `${file}, width ${width}, row ${from}:\n${copied}`);
			}
		}
	}
});

test("any plain text comes back as it was, at any width", () => {
	let seed = 7;
	const next = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit;
	const word = () => Array.from({ length: 1 + next(11) }, () => "abcdefghijklmnopqrstuvwxyz"[next(26)]).join("");
	for (let round = 0; round < 60; round++) {
		const sentence = () => Array.from({ length: 3 + next(30) }, word).join(" ");
		const source = Array.from({ length: 1 + next(5) }, sentence).join("\n\n");
		const width = 20 + next(90);
		assert.equal(copyText(drawn(source, width), deps(["noise", source])), source, `round ${round}, width ${width}`);
	}
});
