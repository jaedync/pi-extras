import assert from "node:assert/strict";
import { test } from "node:test";
import { getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { Markdown, stripTerminalSequences } from "@earendil-works/pi-tui";
import { copyText, type CopyDeps, type SelectedRow } from "../lib/transcript/copy-text.ts";

initTheme("dark");

const deps = (sources: readonly string[] = [], over: Partial<CopyDeps> = {}): CopyDeps => ({ sources: () => sources, copiedAs: () => undefined, now: () => 0, ...over });
const rows = (...full: string[]): SelectedRow[] => full.map((line) => ({ full: line, text: line.trimEnd(), from: 0 }));
const drawn = (source: string, width: number) => rows(...new Markdown(source, 2, 0, getMarkdownTheme()).render(width).map((line) => stripTerminalSequences(line)));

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
	const part: SelectedRow[] = [{ full: "● alpha beta gamma delta", text: "beta gamma delta", from: 8 }, { full: "  epsilon zeta eta theta", text: "  epsilon zeta", from: 0 }];
	assert.equal(copyText(part, deps([source])), "beta gamma delta epsilon zeta");
	assert.equal(copyText([{ full: "  epsilon zeta", text: "on", from: 7 }], deps()), "on");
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
	assert.equal(copyText(rows("  words that wrap over the", "  edge of the screen here"), slow), "words that wrap over the\nedge of the screen here");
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
