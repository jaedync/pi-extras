import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "typebox/value";
import {
	buildRecord, createFeedbackLog, feedbackPath, KINDS, MAX_PER_SESSION, MAX_TEXT, PARAMETERS, SEVERITIES, type FeedbackInput,
} from "../lib/tool-feedback/core.ts";
import { DESCRIPTION, GUIDELINES, lastToolError, registerToolFeedback, TOOL_NAME } from "../lib/tool-feedback/index.ts";
import { markChildSession } from "../lib/child-session.ts";

const base: FeedbackInput = {
	tool: "artifact_publish",
	kind: "refused-wrongly",
	what_happened: "The safety scan refused a page that had no private text.",
	expected: "The page publishes, or the error names the matched text.",
	severity: "medium",
};

function scratch(): string {
	return mkdtempSync(join(tmpdir(), "tool-feedback-"));
}

const meta = (session = "s-1") => ({ session, cwd: "/work/project", model: "anthropic/claude-opus-5-5" });
const lines = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean);

test("schema accepts a full report and rejects bad kinds, empty text and extra keys", () => {
	assert.deepEqual([...KINDS], ["gap", "bug", "confusing", "slow", "refused-wrongly", "other"]);
	assert.deepEqual([...SEVERITIES], ["low", "medium", "high"]);
	assert.equal(Value.Check(PARAMETERS, base), true);
	assert.equal(Value.Check(PARAMETERS, { ...base, workaround: "Used bash with curl." }), true);
	assert.equal(Value.Check(PARAMETERS, { ...base, kind: "annoying" }), false);
	assert.equal(Value.Check(PARAMETERS, { ...base, severity: "critical" }), false);
	assert.equal(Value.Check(PARAMETERS, { ...base, what_happened: "" }), false);
	assert.equal(Value.Check(PARAMETERS, { ...base, expected: undefined }), false);
	assert.equal(Value.Check(PARAMETERS, { ...base, tool: "" }), false);
	assert.equal(Value.Check(PARAMETERS, { ...base, what_happened: "x".repeat(MAX_TEXT + 1) }), false);
	assert.equal(Value.Check(PARAMETERS, { ...base, session: "forged" }), false);
});

test("buildRecord adds the session facts, trims text and redacts credentials in every field", () => {
	const { record, redacted } = buildRecord({
		...base,
		tool: "  fetch_content ",
		what_happened: "  The call with gh" + "p_abcdefghijklmnopqrstuvwxyz0123456789 failed.\n\n  Twice. ",
		workaround: "curl -H 'Authorization: " + "Bearer abcdefghijklmnop123456' instead",
	}, { ...meta(), time: "2026-11-30T18:00:00.000Z", last_error: "HTTP 403 for token sk" + "-abcdefghijklmnopqrstuvwxyz" }, {});
	assert.equal(record.v, 1);
	assert.equal(record.time, "2026-11-30T18:00:00.000Z");
	assert.equal(record.session, "s-1");
	assert.equal(record.cwd, "/work/project");
	assert.equal(record.model, "anthropic/claude-opus-5-5");
	assert.equal(record.tool, "fetch_content");
	assert.equal(record.what_happened, "The call with *** failed. Twice.");
	assert.ok(!JSON.stringify(record).includes("abcdefghijklmnop123456"));
	assert.ok(!JSON.stringify(record).includes("sk" + "-abcdefghijklmnopqrstuvwxyz"));
	assert.equal(redacted, 3);
	assert.equal(record.redacted, 3);
});

test("buildRecord refuses a kind or severity outside the schema", () => {
	assert.throws(() => buildRecord({ ...base, kind: "annoying" as never }, meta(), {}), /kind/);
	assert.throws(() => buildRecord({ ...base, severity: "critical" as never }, meta(), {}), /severity/);
	assert.throws(() => buildRecord({ ...base, what_happened: "   " }, meta(), {}), /what_happened/);
});

test("feedbackPath follows the override, then XDG_STATE_HOME, then ~/.local/state", () => {
	assert.equal(feedbackPath({ PI_EXTRAS_TOOL_FEEDBACK_FILE: "/x/f.jsonl" }, "/h"), "/x/f.jsonl");
	assert.equal(feedbackPath({ XDG_STATE_HOME: "/state" }, "/h"), "/state/pi-extras/tool-feedback.jsonl");
	assert.equal(feedbackPath({}, "/h"), "/h/.local/state/pi-extras/tool-feedback.jsonl");
});

test("the log only appends: earlier lines stay byte for byte, and the file is private", () => {
	const dir = scratch();
	try {
		const file = join(dir, "state", "tool-feedback.jsonl");
		mkdirSync(join(dir, "state"));
		const before = '{"old":true}\nnot json at all\n';
		writeFileSync(file, before);
		chmodSync(file, 0o644);
		const log = createFeedbackLog(file);
		assert.equal(log.record(base, meta(), {}).status, "recorded");
		assert.equal(log.record({ ...base, tool: "subagent", kind: "gap" }, meta(), {}).status, "recorded");
		const text = readFileSync(file, "utf8");
		assert.ok(text.startsWith(before));
		const rows = lines(file).slice(2).map((line) => JSON.parse(line));
		assert.deepEqual(rows.map((row) => row.tool), ["artifact_publish", "subagent"]);
		assert.equal(statSync(file).mode & 0o777, 0o600);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the log makes its folder with owner-only access", () => {
	const dir = scratch();
	try {
		const file = join(dir, "new", "deeper", "tool-feedback.jsonl");
		createFeedbackLog(file).record(base, meta(), {});
		assert.equal(statSync(join(dir, "new", "deeper")).mode & 0o777, 0o700);
		assert.equal(lines(file).length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an identical item in the same session is written once, also after a reload", () => {
	const dir = scratch();
	try {
		const file = join(dir, "tool-feedback.jsonl");
		const log = createFeedbackLog(file);
		assert.equal(log.record(base, meta(), {}).status, "recorded");
		assert.equal(log.record(base, meta(), {}).status, "duplicate");
		// Case, spacing and the other fields do not make a new problem.
		assert.equal(log.record({ ...base, what_happened: base.what_happened.toUpperCase().replace(/ /g, "  "), severity: "high", expected: "Something else." }, meta(), {}).status, "duplicate");
		assert.equal(log.record(base, meta("s-2"), {}).status, "recorded");
		assert.equal(log.record({ ...base, kind: "confusing" }, meta(), {}).status, "recorded");
		// A new log object (a /reload or a resumed session) reads the file for the session's earlier items.
		assert.equal(createFeedbackLog(file).record(base, meta(), {}).status, "duplicate");
		assert.equal(lines(file).length, 3);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test(`a session records at most ${MAX_PER_SESSION} items`, () => {
	const dir = scratch();
	try {
		const file = join(dir, "tool-feedback.jsonl");
		const log = createFeedbackLog(file);
		for (let n = 0; n < MAX_PER_SESSION; n++) {
			assert.equal(log.record({ ...base, what_happened: `Problem number ${n}.` }, meta(), {}).status, "recorded");
		}
		assert.equal(log.record({ ...base, what_happened: "One more problem." }, meta(), {}).status, "limit");
		assert.equal(log.record({ ...base, what_happened: "One more problem." }, meta("s-2"), {}).status, "recorded");
		assert.equal(lines(file).length, MAX_PER_SESSION + 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a session's earlier records count after a reload whatever the log size", () => {
	const dir = scratch();
	try {
		const file = join(dir, "tool-feedback.jsonl");
		const log = createFeedbackLog(file);
		for (let n = 0; n < MAX_PER_SESSION; n++) {
			assert.equal(log.record({ ...base, what_happened: `Problem number ${n}.` }, meta(), {}).status, "recorded");
		}
		const filler = JSON.stringify({ v: 1, time: "2026-01-01T00:00:00.000Z", session: "other", cwd: "/", tool: "bash", kind: "other", severity: "low", what_happened: "x".repeat(900), expected: "e", redacted: 0 });
		writeFileSync(file, readFileSync(file, "utf8") + `${filler}\n`.repeat(5000));
		const before = lines(file).length;
		const reloaded = createFeedbackLog(file);
		assert.equal(reloaded.record({ ...base, what_happened: "Problem number 0." }, meta(), {}).status, "duplicate");
		assert.equal(reloaded.record({ ...base, what_happened: "One more problem." }, meta(), {}).status, "limit");
		assert.equal(lines(file).length, before);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the guideline says when to call, when not to call, once per problem, and to continue", () => {
	const text = GUIDELINES.join(" ");
	assert.match(text, /once/i);
	assert.match(text, /workaround/i);
	assert.match(text, /error does not explain/i);
	assert.match(text, /continue the task/i);
	assert.match(text, /own mistake/i);
	assert.match(text, /command or test/i);
	assert.match(DESCRIPTION, /no network/i);
	assert.match(DESCRIPTION, /credential/i);
	// ASD-STE100: descriptive sentences of 25 words or fewer.
	for (const sentence of [...GUIDELINES, DESCRIPTION].join(" ").split(/(?<=[.!?])\s+/)) {
		assert.ok(sentence.split(/\s+/).filter(Boolean).length <= 25, sentence);
	}
});

type Registered = { name: string; promptGuidelines?: string[]; promptSnippet?: string; execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; details?: unknown }> };

function fakeContext(session: string, branch: unknown[] = []) {
	const sessionManager = { getSessionId: () => session, getBranch: () => branch };
	return { cwd: "/work/project", model: { provider: "anthropic", id: "claude-opus-5-5" }, sessionManager };
}

test("the tool records the session id, cwd, model, child flag and the tool's last error", async () => {
	const dir = scratch();
	const previous = process.env.PI_EXTRAS_TOOL_FEEDBACK_FILE;
	try {
		const file = join(dir, "tool-feedback.jsonl");
		process.env.PI_EXTRAS_TOOL_FEEDBACK_FILE = file;
		let tool: Registered | undefined;
		registerToolFeedback({ registerTool: (definition: Registered) => { tool = definition; } } as never);
		assert.equal(tool?.name, TOOL_NAME);
		assert.equal(TOOL_NAME, "tool_feedback");
		assert.deepEqual(tool?.promptGuidelines, [...GUIDELINES]);
		assert.ok(tool?.promptSnippet);
		const branch = [
			{ type: "message", message: { role: "toolResult", toolName: "artifact_publish", isError: true, content: [{ type: "text", text: "old error" }] } },
			{ type: "message", message: { role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "exit 1" }] } },
			{ type: "message", message: { role: "toolResult", toolName: "artifact_publish", isError: true, content: [{ type: "text", text: "refused: 1 finding(s)" }] } },
			{ type: "message", message: { role: "toolResult", toolName: "artifact_publish", isError: false, content: [{ type: "text", text: "ok" }] } },
		];
		const ctx = fakeContext("sess-42", branch);
		markChildSession(ctx.sessionManager);
		const first = await tool!.execute("call-1", base, undefined, undefined, ctx);
		assert.match(first.content[0]!.text, /^Recorded\./);
		assert.match(first.content[0]!.text, /continue the task/i);
		const again = await tool!.execute("call-2", base, undefined, undefined, ctx);
		assert.match(again.content[0]!.text, /already recorded/i);
		const rows = lines(file).map((line) => JSON.parse(line));
		assert.equal(rows.length, 1);
		assert.equal(rows[0].session, "sess-42");
		assert.equal(rows[0].cwd, "/work/project");
		assert.equal(rows[0].model, "anthropic/claude-opus-5-5");
		assert.equal(rows[0].child, true);
		assert.equal(rows[0].last_error, "refused: 1 finding(s)");
	} finally {
		if (previous === undefined) delete process.env.PI_EXTRAS_TOOL_FEEDBACK_FILE;
		else process.env.PI_EXTRAS_TOOL_FEEDBACK_FILE = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a credential in the report is replaced, and the result says so", async () => {
	const dir = scratch();
	const previous = process.env.PI_EXTRAS_TOOL_FEEDBACK_FILE;
	try {
		const file = join(dir, "tool-feedback.jsonl");
		process.env.PI_EXTRAS_TOOL_FEEDBACK_FILE = file;
		let tool: Registered | undefined;
		registerToolFeedback({ registerTool: (definition: Registered) => { tool = definition; } } as never);
		const result = await tool!.execute("c", { ...base, what_happened: "It printed gh" + "p_abcdefghijklmnopqrstuvwxyz0123456789 in the error." }, undefined, undefined, fakeContext("s"));
		assert.match(result.content[0]!.text, /looked like a credential/);
		assert.ok(!readFileSync(file, "utf8").includes("gh" + "p_abcdefghijklmnopqrstuvwxyz0123456789"));
	} finally {
		if (previous === undefined) delete process.env.PI_EXTRAS_TOOL_FEEDBACK_FILE;
		else process.env.PI_EXTRAS_TOOL_FEEDBACK_FILE = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("lastToolError reads only the newest error of the named tool, trimmed", () => {
	const long = "e".repeat(2000);
	const branch = [
		{ type: "message", message: { role: "toolResult", toolName: "read", isError: true, content: [{ type: "text", text: long }] } },
	];
	assert.equal(lastToolError(branch, "read")!.length <= 400, true);
	assert.equal(lastToolError(branch, "bash"), undefined);
	assert.equal(lastToolError(branch, "read:png"), "e".repeat(400), "a program after the colon still finds the tool's error");
	assert.equal(lastToolError([], "read"), undefined);
});

test("the tool is not registered when toolFeedback.enabled is false", async () => {
	const dir = scratch();
	try {
		const config = join(dir, "pi-extras.json");
		writeFileSync(config, JSON.stringify({ toolFeedback: { enabled: false } }));
		const { registerIfEnabled } = await import("../lib/tool-feedback/index.ts");
		let count = 0;
		registerIfEnabled({ registerTool: () => { count++; } } as never, config);
		assert.equal(count, 0);
		writeFileSync(config, JSON.stringify({}));
		registerIfEnabled({ registerTool: () => { count++; } } as never, config);
		assert.equal(count, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a write failure becomes a short tool error, not a crash", () => {
	const dir = scratch();
	try {
		const blocker = join(dir, "file-not-dir");
		writeFileSync(blocker, "");
		const log = createFeedbackLog(join(blocker, "tool-feedback.jsonl"));
		const result = log.record(base, meta(), {});
		assert.equal(result.status, "error");
		assert.match(result.error ?? "", /cannot write/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
