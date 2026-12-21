import assert from "node:assert/strict";
import test from "node:test";
import { KEEPS_SPELLING } from "../lib/pi-paths.ts";
import { absolutePath, plural, shownPath } from "../lib/tool-display/kit.ts";

test("a path shows home as ~ only where home ends at a path separator", (t) => {
	const saved = process.env.HOME;
	t.after(() => { process.env.HOME = saved; });
	process.env.HOME = "/home/al";
	assert.equal(shownPath("/home/al"), "~");
	assert.equal(shownPath("/home/al/notes.md"), "~/notes.md");
	assert.equal(shownPath("/home/alice/secret.txt"), "/home/alice/secret.txt", "another user's home is not ours");
	assert.equal(shownPath("/home/al-backup/x"), "/home/al-backup/x");
});

test("plural counts in en-US digits, with the word in the right number", () => {
	assert.equal(plural(0, "line"), "0 lines");
	assert.equal(plural(1, "line"), "1 line");
	assert.equal(plural(999, "match", "matches"), "999 matches");
	assert.equal(plural(1_000, "line"), "1,000 lines");
	assert.equal(plural(1_234_567, "line"), "1,234,567 lines");
	assert.equal(plural(-1_500, "line"), "-1,500 lines");
	assert.equal(plural(2.5, "line"), "2.5 lines");
});

test("plural is cheap enough for every frame: a small count does not go through Intl", () => {
	const original = Number.prototype.toLocaleString;
	let calls = 0;
	Number.prototype.toLocaleString = function (this: number, ...args: Parameters<typeof original>) { calls++; return original.apply(this, args); };
	try {
		for (let count = 0; count < 1_000; count++) plural(count, "line");
	} finally {
		Number.prototype.toLocaleString = original;
	}
	assert.equal(calls, 0);
});

test("a leading @ is shown and linked as the Pi that runs reads it", () => {
	assert.equal(shownPath("@scope/readme.md"), KEEPS_SPELLING ? "@scope/readme.md" : "scope/readme.md");
	assert.equal(absolutePath("@scope/readme.md", "/work"), KEEPS_SPELLING ? "/work/@scope/readme.md" : "/work/scope/readme.md");
});
