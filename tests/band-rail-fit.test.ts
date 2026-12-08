import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { paintLine, type Seg } from "../lib/band/band.ts";
import { theme } from "./support/tool-rows.ts";

const gap: Seg = { text: "   ", color: "dim" };
const writing: Seg[] = [{ text: "writing", color: "dim" }, gap, { text: "426 chars", color: "dim" }, gap, { text: "5.6s", color: "text" }];
const title: Seg[] = [{ text: "{} codemode, JavaScript", color: "text" }];

test("on a narrow row the rail drops its first parts before the title loses its name", () => {
	const line = stripTerminalSequences(paintLine(theme, undefined, { width: 40, indent: 2, left: title, rail: writing, leftKeep: 16 }));
	assert.match(line, /\{\} codemode/, line);
	assert.match(line, /5\.6s $/, `the time stays: ${line}`);
	assert.match(line, /… {2}426 chars {3}5\.6s $/, `a dropped part takes its gap with it: ${line}`);
	const room = stripTerminalSequences(paintLine(theme, undefined, { width: 36, indent: 2, left: title, rail: writing, leftKeep: 16 }));
	assert.match(room, /\{\} codemode, JavaScript {2,}5\.6s $/, `the rail leaves the gap before the title too: ${room}`);
});

test("without leftKeep the rail stays whole and the title is cut, for rows whose rail is their data", () => {
	const line = stripTerminalSequences(paintLine(theme, undefined, { width: 40, indent: 2, left: title, rail: writing }));
	assert.match(line, /writing {3}426 chars {3}5\.6s $/);
});

test("a wide row keeps the whole rail", () => {
	const line = stripTerminalSequences(paintLine(theme, undefined, { width: 120, indent: 2, left: title, rail: writing, leftKeep: 16 }));
	assert.match(line, /writing {3}426 chars {3}5\.6s $/);
});

test("rail fitting keeps every row inside its width, and the last rail part whenever any rail shows", () => {
	for (let width = 1; width <= 90; width++) {
		for (const left of [title, [{ text: "ls", color: "text" }] as Seg[], [] as Seg[]]) {
			const line = stripTerminalSequences(paintLine(theme, undefined, { width, indent: 2, left, rail: writing, leftKeep: 16 }));
			assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
			if (/writing|chars/.test(line)) assert.match(line, /5\.6s $/, `${width}: a first part shows without the last: ${line}`);
		}
	}
});
