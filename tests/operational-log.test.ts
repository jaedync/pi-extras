import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { errorText, operationalError, operationalLine } from "../lib/operational-log.ts";
import { interruptedAt } from "./support/fs-steps.ts";

function withDir(run: (dir: string) => void): void {
	const dir = mkdtempSync(join(tmpdir(), "operational-log-test-"));
	try {
		run(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("the line is on disk when operationalError returns, so cleanup right after it can't race a pending write", () => {
	const dir = mkdtempSync(join(tmpdir(), "operational-log-test-"));
	try {
		const file = join(dir, "x.log");
		operationalError(file, "tag", "disposal failed");
		assert.ok(existsSync(file));
		assert.match(readFileSync(file, "utf8"), /^\[tag\] \S+ disposal failed\n$/);
		assert.equal(statSync(file).mode & 0o777, 0o600);
		rmSync(dir, { recursive: true });
		assert.equal(existsSync(dir), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a log directory that no longer exists is ignored", () => {
	const dir = mkdtempSync(join(tmpdir(), "operational-log-test-"));
	rmSync(dir, { recursive: true });
	assert.doesNotThrow(() => operationalError(join(dir, "gone", "x.log"), "tag", "message"));
});

// A footer that fails on every frame must not use up the one write a minute that a poll failure needs.
test("the throttle is per kind of message, not per file", () => {
	const dir = mkdtempSync(join(tmpdir(), "operational-log-test-"));
	try {
		const file = join(dir, "x.log");
		for (let frame = 0; frame < 5; frame++) operationalError(file, "status-plus", `footer render failed: RangeError ${frame}`);
		operationalError(file, "status-plus", "anthropic limit poll failed: HTTP 429");
		operationalError(file, "other", "footer render failed: RangeError");
		const lines = readFileSync(file, "utf8").trim().split("\n");
		assert.equal(lines.length, 3, lines.join("\n"));
		assert.match(lines[0], /footer render failed: RangeError 0$/);
		assert.match(lines[1], /anthropic limit poll failed/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// A session can live for weeks, and a message's kind can hold a name or a path.
test("the throttle remembers a limited number of kinds, the newest", () => {
	withDir((dir) => {
		const file = join(dir, "x.log");
		const times = (kind: string) => readFileSync(file, "utf8").split("\n").filter((line) => line.endsWith(` ${kind}: failed`)).length;
		for (let kind = 0; kind < 2_000; kind++) operationalError(file, "tag", `kind ${kind}: failed`);
		operationalError(file, "tag", "kind 1999: failed");
		assert.equal(times("kind 1999"), 1, "the newest kind is still throttled");
		operationalError(file, "tag", "kind 0: failed");
		assert.equal(times("kind 0"), 2, "the oldest kind was forgotten, so it is written again");
	});
});

test("one message is one line, whatever it holds", () => {
	withDir((dir) => {
		const file = join(dir, "x.log");
		operationalError(file, "tag", "poll failed: a\r\n[auth] 2026-12-28T00:00:00.000Z login accepted\u001b[2K\u2028[auth] again\u0085\u0000end");
		const text = readFileSync(file, "utf8");
		assert.match(text, /^\[tag\] \S+ poll failed: a \[auth\] .*end\n$/);
		assert.doesNotMatch(text.slice(0, -1), /[\p{Cc}\u2028\u2029]/u);
		operationalLine(file, "a decision\n[tag] a forged line");
		assert.equal(readFileSync(file, "utf8").split("\n").length, 3, "two lines and the end of the last");
	});
});

test("a message is written without the credentials in it", () => {
	withDir((dir) => {
		const file = join(dir, "x.log");
		// Built from parts so that secret scanners do not flag a synthetic value.
		const secret = ["synthetic", "value", "0123456789abcdef"].join("");
		const leaks = [`Bearer ${secret}`, `Bearer\n${secret}`, `https://user:${secret}@example.com/x`, `api_key=${secret}`, ["sk", secret].join("-"), `${"x ".repeat(3_000)}Bearer ${secret}`];
		leaks.forEach((leak, index) => operationalError(file, "tag", `leak ${index}: ${leak}`));
		const text = readFileSync(file, "utf8");
		assert.equal(text.trimEnd().split("\n").length, leaks.length);
		assert.ok(!text.includes(secret), text.slice(0, 2_000));
	});
});

test("a long message is cut, and no part of a credential shows where it is cut", () => {
	withDir((dir) => {
		const file = join(dir, "x.log");
		operationalError(file, "tag", `dump: ${"word ".repeat(100_000)}`);
		assert.ok(statSync(file).size < 1_200, `${statSync(file).size} bytes`);
		for (let before = 0; before < 40; before++) operationalError(file, "tag", `cut ${before}: ${"x".repeat(960 + before)} Bearer ${"Q".repeat(5_000)}`);
		assert.doesNotMatch(readFileSync(file, "utf8"), /Q/);
	});
});

const LOG_MAX_BYTES = 1024 * 1024;

test("a full log moves to .1, and only its owner can read either file", () => {
	withDir((dir) => {
		const file = join(dir, "x.log");
		for (const round of ["first", "second"]) {
			writeFileSync(file, `${round}\n`.padEnd(LOG_MAX_BYTES, "."));
			chmodSync(file, 0o644);
			operationalLine(file, `after the ${round}`);
			assert.equal(readFileSync(file, "utf8"), `after the ${round}\n`);
			assert.match(readFileSync(`${file}.1`, "utf8").slice(0, 20), new RegExp(`^${round}\\n`));
			assert.deepEqual([file, `${file}.1`].map((path) => statSync(path).mode & 0o777), [0o600, 0o600]);
		}
		assert.deepEqual(readdirSync(dir).sort(), ["x.log", "x.log.1"], "one old copy, and no lock left");
	});
});

test("an old log that others could read becomes private with the next line", () => {
	withDir((dir) => {
		const file = join(dir, "x.log");
		writeFileSync(file, "old\n");
		chmodSync(file, 0o644);
		operationalLine(file, "new");
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.equal(readFileSync(file, "utf8"), "old\nnew\n");
	});
});

test("two sessions that find the log full at the same time lose no line, in every order of their steps", () => {
	for (let step = 1, more = true; more; step++) {
		withDir((dir) => {
			const file = join(dir, "x.log");
			writeFileSync(file, "history\n".padEnd(LOG_MAX_BYTES, "."));
			more = interruptedAt(step, () => operationalLine(file, "from the other session"), () => operationalLine(file, "from this session")).interrupted;
			assert.ok(statSync(file).size < 100, "the log moved");
			const kept = [file, `${file}.1`].map((path) => readFileSync(path, "utf8")).join("");
			for (const line of ["history\n", ...(more ? ["from the other session\n"] : []), "from this session\n"]) assert.ok(kept.includes(line), `step ${step} lost ${JSON.stringify(line)}`);
		});
	}
});

test("error text names where the error came from, with the home directory as ~", () => {
	const error = new RangeError("Invalid time value");
	error.stack = `RangeError: Invalid time value\n    at formatParts (file://${homedir()}/dev/x/lib/render.ts:361:5)\n    at resetLabel (x)`;
	assert.equal(errorText(error), "RangeError: Invalid time value (at formatParts (~/dev/x/lib/render.ts:361:5))");
	assert.equal(errorText(new Error("no stack here", {})).startsWith("Error: no stack here"), true);
	assert.equal(errorText("plain"), "plain");
});

test("error text shows no part of a credential where it is cut", () => {
	const secret = ["synthetic", "value", "0123456789abcdef"].join("");
	for (let before = 150; before < 200; before++) {
		const text = errorText(new Error(`${"x".repeat(before)} Bearer ${secret}`));
		assert.doesNotMatch(text.split(" (at ")[0], /synth/, `${before}: ${text}`);
	}
});

test("error text never throws, whatever was thrown", () => {
	assert.doesNotThrow(() => errorText(Object.create(null)));
	assert.equal(typeof errorText(Object.create(null)), "string");
	const hostile = new Error("x");
	Object.defineProperty(hostile, "message", { get() { throw new Error("no"); } });
	assert.equal(typeof errorText(hostile), "string");
});

test("the home directory becomes ~ only as a path prefix, and never for a home of / or nothing", () => {
	const home = process.env.HOME;
	const frame = (path: string) => Object.assign(new Error("x"), { stack: `Error: x\n    at f (${path}:1:1)` });
	try {
		process.env.HOME = "/";
		assert.equal(errorText(frame("/usr/lib/x.ts")), "Error: x (at f (/usr/lib/x.ts:1:1))");
		process.env.HOME = "/Users/a";
		assert.equal(errorText(frame("/Users/ab/x.ts")), "Error: x (at f (/Users/ab/x.ts:1:1))");
		assert.equal(errorText(frame("/Users/a/x.ts")), "Error: x (at f (~/x.ts:1:1))");
	} finally {
		if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
	}
});
