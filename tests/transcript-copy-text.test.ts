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

/** The lines without the indentation they share, as an editor's "dedent" gives them. */
const dedent = (lines: readonly string[]): string => {
	const kept = lines.filter((line) => line.trim() !== "");
	const shared = Math.min(...kept.map((line) => /^[ \t]*/.exec(line)![0].length));
	return lines.map((line) => line.slice(shared).trimEnd()).join("\n");
};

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
	assert.equal(copyText(rowsOn(50, ["       return settings.project().showHardwareCursor", "    ??", "    settings.global().showHardwareCursor;"]), deps([`{\n${wrapped}\n}`])), wrapped.trim());
	const closed = "\ttry { return shimmer(segments, tone); } catch { return undefined; }\n}";
	assert.equal(copyText(rowsOn(74, ["       try { return shimmer(segments, tone); } catch { return undefined; }", "    }"]), deps([`{\n${closed}\nnext one`])), closed, "one more level than its brace");
});

test("a selection that starts with a comment's opener keeps the rows' places", () => {
	const code = "\t/**\n\t * Moves the row to the right.\n\t */\n\tmove(): void;";
	assert.equal(copyText(rows("       /**", "        * Moves the row to the right.", "        */", "       move(): void;"), deps([`class Row {\n\tid = 1;\n\n${code}\n}`])), dedent(code.split("\n")));
});

test("a part of nested code is copied from its own first column, in the source's tabs, also after a wrapped line", () => {
	const code = "\t\tconst found = await search({ query, limit: 20, order: 'newest' });\n\t\tif (!found) {\n\t\t\treturn [];\n\t\t}\n\t};";
	const source = `Then:\n\n\`\`\`ts\n${code}\n\`\`\``;
	const shown = ["          const found = await search({ query, limit: 20, order: 'newest'", "    });", "          if (!found) {", "             return [];", "          }", "       };"];
	assert.equal(copyText(rowsOn(74, shown), deps([source])), "\tconst found = await search({ query, limit: 20, order: 'newest' });\n\tif (!found) {\n\t\treturn [];\n\t}\n};");
	const from: SelectedRow = { full: shown[2]!, text: "if (!found) {", from: 10, room: 74 };
	assert.equal(copyText([from, ...rowsOn(74, shown.slice(3, 5))], deps([source])), "if (!found) {\n\treturn [];\n}");
});

const PYTHON = "def total(rows):\n    result = 0\n    for row in rows:\n        result += row.size\n        return result\n";
const FIXED = PYTHON.replace("        return result", "\n    return result");

test("of two nearly equal blocks the one on the screen is copied, with its own indentation and blank lines", () => {
	const source = `Before:\n\n\`\`\`python\n${PYTHON}\`\`\`\n\nAfter:\n\n\`\`\`python\n${FIXED}\`\`\``;
	for (const code of [PYTHON, FIXED]) {
		const lines = code.trimEnd().split("\n");
		for (let from = 0; from < lines.length; from++) {
			for (let to = from + 1; to <= lines.length; to++) {
				if (lines[from]!.trim() === "" || lines[to - 1]!.trim() === "") continue;
				const part = lines.slice(from, to);
				assert.equal(copyText(rows(...part.map((line) => (line === "" ? "" : `    ${line}`))), deps([source])), dedent(part));
			}
		}
	}
});

test("a selection that starts with a closing mark has the blank lines after that one, not after another like it", () => {
	const source = "def one():\n    \"\"\"\n    if self.nodes is None:\n        pass\n\ndef two():\n    \"\"\"\n\n    if self.nodes is None:\n        pass";
	assert.equal(copyText(rows("    \"\"\"", "", "    if self.nodes is None:"), deps([source])), "\"\"\"\n\nif self.nodes is None:");
	assert.equal(copyText(rows("    \"\"\"", "    if self.nodes is None:"), deps([source])), "\"\"\"\nif self.nodes is None:");
});

test("text above a code block and the block keep one indentation each, also for a first line without letters", () => {
	const header = "  json                    copy";
	const copiedAs = (shown: string) => (shown === header ? null : undefined);
	const json = "{\n  \"name\": \"alpha\",\n  \"list\": [\n    1\n  ]\n}";
	const source = `The settings file is this one:\n\n\`\`\`json\n${json}\n\`\`\`\n\nSave it and start again.`;
	const shown = ["  The settings file is this one:", "", header, ...json.split("\n").map((line) => `    ${line}`), "", "", "  Save it and start again."];
	const text = `The settings file is this one:\n\n${json}\n\nSave it and start again.`;
	assert.equal(copyText(rows(...shown), deps([source], { copiedAs })), text);
	let looks = 0;
	const cut = copyText(rows(...shown), deps([source], { copiedAs, now: () => (looks++ < 4 ? 0 : 10_000) }));
	assert.equal(dedent(cut.split("\n").slice(2, 8)), json, "the block keeps its shape when the time ends inside it");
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
	assert.equal(copyText(rows("│ ● bash", "│   │ one", "│   │", "│   │ two"), deps()), "bash\none\n\ntwo");
	assert.equal(copyText(rows("  │   │ one", "  │   │   two"), deps()), "one\n  two");
});

test("bars the text itself has stay: a tree or a table in a message, in the editor, in a tool's output", () => {
	const tree = "src\n│   ├── a.ts\n│   └── b.ts\n└── c.ts";
	const inMessage = tree.split("\n").map((line, index) => `${index === 0 ? "❯" : " "} ${line}`);
	assert.equal(copyText(rows(...inMessage), deps([tree])), tree);
	assert.equal(copyText(rows(inMessage[1]!), deps([tree])), "│   ├── a.ts");
	assert.equal(copyText(rows("  │ heading", "  │   │ one", "  │   │ two"), deps(["heading\n  │ one\n  │ two"])), "heading\n  │ one\n  │ two", "a tool's output with a bar of its own");
	const box = ["┌─────┬───────┐", "│  1  │ alpha │", "│     │ bravo │", "└─────┴───────┘"];
	const table = box.join("\n");
	assert.equal(copyText(rows(...box.map((line) => `  ${line}`)), deps()), table, "in a reply");
	assert.equal(copyText(rows(...box.map((line) => `  │ ${line}`)), deps([table])), table, "in a rail");
	assert.equal(copyText(rows(...box.map((line) => `  │   │ ${line}`)), deps([table])), table, "in an open group under a reply");
	assert.equal(copyText(rows(...box.slice(1, 3).map((line) => `  │   │ ${line}`)), deps([table])), box.slice(1, 3).join("\n"), "some of its rows");
	assert.equal(copyText(rows(...box.slice(1, 3).map((line) => `  ${line}`)), deps()), box.slice(1, 3).join("\n"));
});

test("a nested list keeps its source's depths, and a list in code the screen's", () => {
	for (const step of [2, 3, 4]) {
		const source = ["- one item", "- two items", `${" ".repeat(step)}- nested item`, `${" ".repeat(step * 2)}- deeper item`, "- last item"].join("\n");
		assert.equal(copyText(drawn(source, 80), deps([source])), source, `${step} columns`);
	}
	const yaml = "jobs:\n  - name: build\n    steps:\n      - run: make all";
	const other = yaml.replace("      - run", "    - run");
	const source = `\`\`\`yaml\n${yaml}\n\`\`\`\n\n\`\`\`yaml\n${other}\n\`\`\``;
	for (const code of [yaml, other]) assert.equal(copyText(rows(...code.split("\n").map((line) => `    ${line}`)), deps([source])), code);
});

test("an open group's rows lose their rails also when its first and last line are selected", () => {
	assert.equal(copyText(rows("  ╭─ ↓40 2.0s", "  │   │ ✓ passed", "  │   │ foo │", "  ╰─ close"), deps()), "╭─ ↓40 2.0s\n  ✓ passed\n  foo │\n╰─ close");
});

test("a code block with a language is found where it is, without a look at every other text", () => {
	const header = "  sh                      copy";
	const copiedAs = (shown: string) => (shown === header ? null : undefined);
	const reply = "Run this one first:\n\n```sh\nmake all\n\tmake test\n```\n\nThen tell me what the last command of the two said to you.";
	let read = 0;
	const sources = function* () { yield reply; for (let index = 0; index < 1_000; index++) { read++; yield `other text ${index} with make and command`; } };
	const shown = ["  Run this one first:", "", header, "    make all", "       make test", "", "", "  Then tell me what the last command", "  of the two said to you."];
	assert.equal(copyText(rowsOn(40, shown), { sources, copiedAs, now: () => 0 }), "Run this one first:\n\nmake all\n\tmake test\n\nThen tell me what the last command of the two said to you.");
	assert.equal(read, 0);
});

test("a tree's only line in a folder and a compiler's empty gutter keep their bars", () => {
	const tree = ["pkg", "├── one", "│   └── init.py", "└── two"];
	assert.equal(copyText(rows(...tree.map((line) => `  ${line}`)), deps(["pkg\n├── one\n│   └── __init__.py\n└── two"])), tree.join("\n"), "Markdown took marks out of the name");
	assert.equal(copyText(rows("  │   └── init.py"), deps(["one\n  └── init.py"])), "└── init.py", "output that is indented itself");
	const error = "error: bad\n  │\n3 │ let x = 1;\n  │     ^\n  │";
	assert.equal(copyText(rows(...error.split("\n").map((line) => `  │ ${line}`)), deps([error])), error);
});

test("a tree keeps its bars when a file name is in it twice, or in another text", () => {
	const tree = ["├── index.ts", "├── lib", "│   ├── index.ts", "│   └── util.ts", "└── readme.md"];
	const shown = rows(...tree.map((line) => `  ${line}`));
	assert.equal(copyText(shown, deps([tree.join("\n")])), tree.join("\n"));
	assert.equal(copyText(shown, deps(["├── index.ts\n└── util.ts", tree.join("\n")])), tree.join("\n"));
	assert.equal(copyText(rows("  │   ├── index.ts", "  │   └── util.ts"), deps(["src\n  ├── index.ts\n  └── util.ts"])), "├── index.ts\n└── util.ts", "output that is an indented tree");
});

test("a later message with nearly the same words does not take a blank line away", () => {
	const messages = ["Again: we fix the bug.\n\nThen run the tests and look.", "First we fix the bug.\nThen run the tests twice."];
	const shown = ["  First we fix the bug.", "  Then run the tests twice.", "", "  Again: we fix the bug.", "", "  Then run the tests and look."];
	for (const sources of [messages, [...messages].reverse()]) {
		assert.equal(copyText(rows(...shown), deps(sources)), "First we fix the bug.\nThen run the tests twice.\n\nAgain: we fix the bug.\n\nThen run the tests and look.");
	}
});

test("a nested list keeps its depths after any kind of code block", () => {
	const list = "- one item\n  - nested item\n- two items";
	const before = ["1. ```bash\n   make all\n   ```", "```make all``` is the command.", "````md\n```\nmake all\n````"];
	for (const block of before) {
		const source = `${block}\n\n${list}`;
		assert.equal(copyText(rows("  - one item", "      - nested item", "  - two items"), deps([source])), list, block);
	}
	const code = "- one item\n      - nested item\n- two items";
	assert.equal(copyText(rows("    - one item", "          - nested item", "    - two items"), deps([`\`\`\`\`yaml\n\`\`\`\n${code}\n\`\`\`\``])), code, "inside the longer fence it is code");
});

test("a reply with many code blocks is read alone, however many texts there are", () => {
	const header = "  sh                      copy";
	const parts = ["alpha", "bravo", "charlie", "delta"];
	const reply = parts.map((name) => `Now run the ${name} command here:\n\n\`\`\`sh\nmake ${name}\nmake test-${name}\n\`\`\``).join("\n\n");
	let read = 0;
	const sources = function* () { yield reply; for (let index = 0; index < 1_000; index++) { read++; yield `other text ${index}: now run make with a command`; } };
	const shown = parts.flatMap((name) => [`  Now run the ${name} command here:`, "", header, `    make ${name}`, `    make test-${name}`, "", ""]);
	const copied = copyText(rows(...shown), { sources, copiedAs: (row) => (row === header ? null : undefined), now: () => 0 });
	assert.equal(copied, reply.replace(/```(?:sh)?\n?/g, "").replace(/\n{3,}/g, "\n\n").trim());
	assert.equal(read, 0);
});

test("a rail stays margin when another text has a table that starts like the output", () => {
	const table = "┌────┬──────┐\n│ id │ name │\n│ 7  │ x    │\n└────┴──────┘";
	const output = "id\n7\n9";
	assert.equal(copyText(rows("  │ id", "  │ 7", "  │ 9"), deps([table, output])), output);
	assert.equal(copyText(rows("  │ id", "  │ 7", "  │ 9"), deps(["  │ id\n  │ 7\n  │ 9", output])), output, "an older screen pasted into a message");
	assert.equal(copyText(rows("  │ left │", "  │ right │"), deps(["left │\nright │"])), "left │\nright │", "output that ends in bars");
});

test("of two like blocks each keeps its own kind of indentation", () => {
	const block = (step: string) => `function run() {\n${step}if (ready) {\n${step}${step}start();\n${step}}\n}`;
	const yaml = (step: string) => `jobs:\n${step}- name: build\n${step}${step}run: make all\n${step}- name: check`;
	const comment = (step: string) => `/**\n * Runs it.\n */\nfunction run() {\n${step}start();\n}`;
	for (const make of [block, yaml, comment]) {
		const steps = make === yaml ? ["  ", "    "] : ["\t", "    ", "  "];
		const source = steps.map((step) => `\`\`\`\n${make(step)}\n\`\`\``).join("\n\n");
		for (const step of steps) {
			const code = make(step);
			assert.equal(copyText(rows(...code.split("\n").map((line) => `    ${line.replaceAll("\t", "   ")}`)), deps([source])), code, JSON.stringify(step));
		}
	}
});

test("a selection of any size is copied, not handed back with its rails", () => {
	const count = 160_000;
	const copied = copyText(rowsOn(200, Array.from({ length: count }, (_, index) => `  │ line ${index}`)), deps());
	assert.equal(copied.length, Array.from({ length: count }, (_, index) => `line ${index}`).join("\n").length);
	assert.ok(copied.startsWith("line 0\nline 1\n"));
});

test("a quote's bar is margin, also on a reply's first row", () => {
	const source = "> quoted text here\n> and more of it\n\nThe answer to that.";
	assert.equal(copyText(rows("● │ quoted text here", "  │ and more of it", "", "  The answer to that."), deps([source])), "quoted text here\nand more of it\n\nThe answer to that.");
});

test("a selection that ends inside a wrapped line's last marks copies only up to there", () => {
	const source = "{\n\tcall({ query, limit: 20, order: 'newest' });\n}";
	const last: SelectedRow = { full: "    });", text: "    }", from: 0, room: 46 };
	assert.equal(copyText([...rowsOn(46, ["       call({ query, limit: 20, order: 'newest'"]), last], deps([source])), "call({ query, limit: 20, order: 'newest' }");
});

test("a link's address on the next row keeps the space in front of it", () => {
	const source = "Read [the long guide](https://example.com/some/long/address) first.";
	assert.equal(copyText(rowsOn(24, ["  Read the long guide", "  (https://example.com/some/long/address)", "  first."]), deps([source])), "Read the long guide (https://example.com/some/long/address) first.");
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

test("any part of a real code file comes back as it is on the screen, at any width", () => {
	const folder = new URL("../lib/transcript/", import.meta.url);
	const card = (source: string, width: number) => new AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text: source }], stopReason: "stop" } as never, false).render(width).map((line) => stripTerminalSequences(line).trimEnd());
	for (const file of readdirSync(folder)) {
		const code = readFileSync(new URL(file, folder), "utf8").trimEnd();
		const lines = code.split("\n");
		const source = `Here it is:\n\n\`\`\`ts\n${code}\n\`\`\``;
		const parts = Array.from({ length: Math.floor(lines.length / 17) }, (_, index) => ({ from: index * 17, to: index * 17 + 1 + (index * 7) % 30 }))
			.filter(({ from, to }) => to <= lines.length && lines[from]!.trim() !== "" && lines[to - 1]!.trim() !== "");
		for (const width of [60, 110, 400]) {
			// Where each line of the code starts on the screen: a longer source has the rows of the shorter one first.
			const shown = card(source, width);
			const starts = Array.from({ length: lines.length + 1 }, (_, count) => card(`Here it is:\n\n\`\`\`ts\n${lines.slice(0, count).join("\n")}${count > 0 ? "\n" : ""}\`\`\``, width).length - (count === 0 ? 1 : 0));
			const first = shown.findIndex((line) => line.includes("```ts")) + 1;
			const rowOf = (line: number) => first + starts[line]! - starts[0]!;
			for (const { from, to } of parts) {
				const copied = copyText(rowsOn(width, shown.slice(rowOf(from), rowOf(to))), deps(["noise", source]));
				assert.equal(copied, dedent(lines.slice(from, to)), `${file}, width ${width}, lines ${from + 1} to ${to}`);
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
