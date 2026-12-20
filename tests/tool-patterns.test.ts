import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "typebox/value";
import { Type } from "typebox";
import { extractIntent, INTENT_SCHEMA, MAX_INTENT, stripIntent, validateIntent } from "../lib/tool-feedback/intent.ts";
import { callSignature, createTraceLog, MAX_PENDING_CALLS, summarizeArgs, tracePath, type TraceRecord } from "../lib/tool-feedback/trace.ts";
import { analyzePatterns, escapeMarkdownText, formatPatternsMarkdown, inlineCode, normalizeErrorSignature } from "../lib/tool-feedback/patterns.ts";
import { createFeedbackHandler, registerToolFeedback } from "../lib/tool-feedback/index.ts";
import { cacheKey } from "../lib/link-context/reader.ts";
import { requestBody, validateInput as validateGovInput } from "../lib/gov-search/input.ts";
import { PARAMETERS as GOV_PARAMETERS } from "../lib/gov-search/index.ts";
import { subagentParams } from "../lib/subagents/tools.ts";
import { validateManageParams, validateStartParams } from "../lib/shell-jobs-core.ts";

function scratch(): string {
	return mkdtempSync(join(tmpdir(), "tool-patterns-"));
}

const lines = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean);

test("intent helper validates, extracts, and immutably strips intent", () => {
	const schema = Type.Object({ intent: INTENT_SCHEMA }, { additionalProperties: false });
	assert.equal(MAX_INTENT, 120);
	assert.equal(Value.Check(schema, {}), true);
	assert.equal(Value.Check(schema, { intent: "Check release notes for v0.44" }), true);
	assert.equal(Value.Check(schema, { intent: "x".repeat(MAX_INTENT + 1) }), false);
	assert.equal(extractIntent({ query: "abc", intent: "  check\n  docs  " }), "check docs");
	assert.equal(extractIntent({ query: "abc", intent: "   " }), undefined);
	assert.equal(extractIntent({ query: "abc" }), undefined);
	assert.equal(validateIntent("find status"), "find status");
	assert.throws(() => validateIntent("bad\u0000byte"), /control/);
	assert.throws(() => validateIntent("x".repeat(MAX_INTENT + 1)), /120/);

	const original = { query: "abc", limit: 5, intent: "look up error code" };
	const stripped = stripIntent(original);
	assert.deepEqual(stripped, { query: "abc", limit: 5 });
	assert.equal(original.intent, "look up error code");
	assert.equal("intent" in stripped, false);
});

test("tracePath honors PI_EXTRAS_TOOL_TRACE_FILE, XDG_STATE_HOME, then ~/.local/state", () => {
	assert.equal(tracePath({ PI_EXTRAS_TOOL_TRACE_FILE: "/custom/traces.jsonl" }, "/h"), "/custom/traces.jsonl");
	assert.equal(tracePath({ XDG_STATE_HOME: "/state" }, "/h"), "/state/pi-extras/tool-traces.jsonl");
	assert.equal(tracePath({}, "/h"), "/h/.local/state/pi-extras/tool-traces.jsonl");
});

test("summarizeArgs extracts intent, redacts secrets, and creates a stable retry signature", () => {
	const summary = summarizeArgs(
		"kagi_search",
		{
			query: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
			limit: 5,
			intent: "debug Bearer abcdefghijklmnop123456 failure",
		},
		{},
	);
	assert.equal(summary.intent, "debug Bearer *** failure");
	assert.ok(summary.summary && !summary.summary.includes("abcdefghijklmnopqrstuvwxyz0123456789"));
	assert.ok(!summary.signature.includes("abcdefghijklmnopqrstuvwxyz0123456789"));
	assert.equal(summary.redacted >= 2, true);
});

test("trace log records error, slow, and retry tool calls, skips normal fast calls, and protects file permissions", () => {
	const dir = scratch();
	try {
		const file = join(dir, "state", "tool-traces.jsonl");
		let nowMs = 1_000_000;
		const tracer = createTraceLog(file, {
			slowMs: 5_000,
			retryWindowMs: 60_000,
			maxPerSession: 5,
			now: () => nowMs,
		});
		const ctx = {
			cwd: "/work/repo",
			model: { provider: "google-antigravity", id: "gemini-4-neon" },
			sessionManager: { getSessionId: () => "sess-1" },
		};

		// 1. Fast normal call -> not traced.
		tracer.onToolCall({ toolCallId: "c1", toolName: "kagi_search", input: { query: "rocm", intent: "check docs" } }, ctx);
		nowMs += 300;
		const r1 = tracer.onToolResult({ toolCallId: "c1", toolName: "kagi_search", input: { query: "rocm", intent: "check docs" }, isError: false, content: [{ type: "text", text: "ok" }] }, ctx);
		assert.equal(r1.status, "skipped");

		// 2. Failing call with secret in error -> traced with redaction and intent.
		tracer.onToolCall({ toolCallId: "c2", toolName: "pull_link", input: { url: "https://example.com/a", intent: "read post" } }, ctx);
		nowMs += 450;
		const r2 = tracer.onToolResult({
			toolCallId: "c2",
			toolName: "pull_link",
			input: { url: "https://example.com/a", intent: "read post" },
			isError: true,
			content: [{ type: "text", text: "HTTP 403 for sk-abcdefghijklmnopqrstuvwxyz" }],
		}, ctx);
		assert.equal(r2.status, "recorded");
		assert.deepEqual(r2.record?.reasons, ["error"]);
		assert.equal(r2.record?.intent, "read post");
		assert.equal(r2.record?.duration_ms, 450);
		assert.ok(!JSON.stringify(r2.record).includes("sk-abcdefghijklmnopqrstuvwxyz"));

		// 3. Immediate retry of same call -> traced with retry reason.
		tracer.onToolCall({ toolCallId: "c3", toolName: "pull_link", input: { url: "https://example.com/a", intent: "read post" } }, ctx);
		nowMs += 200;
		const r3 = tracer.onToolResult({
			toolCallId: "c3",
			toolName: "pull_link",
			input: { url: "https://example.com/a", intent: "read post" },
			isError: false,
			content: [{ type: "text", text: "ok" }],
		}, ctx);
		assert.equal(r3.status, "recorded");
		assert.deepEqual(r3.record?.reasons, ["retry"]);
		assert.equal(r3.record?.retry_count, 2);

		// 4. Slow call -> traced with slow reason.
		tracer.onToolCall({ toolCallId: "c4", toolName: "gov_search", input: { query: "osha 1910", intent: "check rule" } }, ctx);
		nowMs += 7_200;
		const r4 = tracer.onToolResult({
			toolCallId: "c4",
			toolName: "gov_search",
			input: { query: "osha 1910", intent: "check rule" },
			isError: false,
			content: [{ type: "text", text: "results" }],
		}, ctx);
		assert.equal(r4.status, "recorded");
		assert.deepEqual(r4.record?.reasons, ["slow"]);
		assert.equal(r4.record?.duration_ms, 7200);

		// 5. Normal tool_feedback call is skipped.
		tracer.onToolCall({ toolCallId: "c5", toolName: "tool_feedback", input: { tool: "pull_link" } }, ctx);
		nowMs += 8_000;
		const r5 = tracer.onToolResult({ toolCallId: "c5", toolName: "tool_feedback", input: { tool: "pull_link" }, isError: false, content: [{ type: "text", text: "Recorded." }] }, ctx);
		assert.equal(r5.status, "skipped");

		assert.equal(lines(file).length, 3);
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.equal(statSync(join(dir, "state")).mode & 0o777, 0o700);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("trace log handles write failure without throwing", () => {
	const dir = scratch();
	try {
		const blocker = join(dir, "file-not-dir");
		writeFileSync(blocker, "");
		chmodSync(blocker, 0o600);
		const tracer = createTraceLog(join(blocker, "tool-traces.jsonl"));
		const ctx = { cwd: "/work", sessionManager: { getSessionId: () => "s-err" } };
		const res = tracer.onToolResult({
			toolCallId: "x1",
			toolName: "pull_link",
			input: { url: "https://example.com" },
			isError: true,
			content: [{ type: "text", text: "failed" }],
		}, ctx);
		assert.equal(res.status, "error");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("registerToolFeedback hooks tool_call and tool_result and exposes reusable handler", async () => {
	const dir = scratch();
	const prevFb = process.env.PI_EXTRAS_TOOL_FEEDBACK_FILE;
	const prevTr = process.env.PI_EXTRAS_TOOL_TRACE_FILE;
	try {
		const fbFile = join(dir, "tool-feedback.jsonl");
		const trFile = join(dir, "tool-traces.jsonl");
		process.env.PI_EXTRAS_TOOL_FEEDBACK_FILE = fbFile;
		process.env.PI_EXTRAS_TOOL_TRACE_FILE = trFile;

		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const tools: string[] = [];
		const fakePi = {
			registerTool: (def: { name: string }) => { tools.push(def.name); },
			on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => { handlers.set(event, fn); },
		};
		registerToolFeedback(fakePi as never);
		assert.deepEqual(tools, ["tool_feedback"]);
		assert.equal(handlers.has("tool_call"), true);
		assert.equal(handlers.has("tool_result"), true);

		const ctx = { cwd: "/work", model: { provider: "openai", id: "gpt-6.3-astra" }, sessionManager: { getSessionId: () => "s-hook" } };
		handlers.get("tool_call")?.({ toolCallId: "t1", toolName: "kagi_search", input: { query: "test", intent: "verify hook" } }, ctx);
		handlers.get("tool_result")?.({ toolCallId: "t1", toolName: "kagi_search", input: { query: "test", intent: "verify hook" }, isError: true, content: [{ type: "text", text: "rate limited" }] }, ctx);
		const traceRows = lines(trFile).map((row) => JSON.parse(row) as TraceRecord);
		assert.equal(traceRows.length, 1);
		assert.equal(traceRows[0]?.tool, "kagi_search");
		assert.equal(traceRows[0]?.intent, "verify hook");

		// Reusable handler (for MCP / external bridges) writes to the same feedback log.
		const handler = createFeedbackHandler(() => fbFile);
		const reply = handler(
			{ tool: "kagi_search", kind: "bug", what_happened: "Rate limit message omitted retry wait.", expected: "Include wait time.", severity: "medium" },
			{ session: "mcp-1", cwd: "/work" },
		);
		assert.match(reply.text, /^Recorded\./);
		assert.equal(lines(fbFile).length, 1);
	} finally {
		if (prevFb === undefined) delete process.env.PI_EXTRAS_TOOL_FEEDBACK_FILE;
		else process.env.PI_EXTRAS_TOOL_FEEDBACK_FILE = prevFb;
		if (prevTr === undefined) delete process.env.PI_EXTRAS_TOOL_TRACE_FILE;
		else process.env.PI_EXTRAS_TOOL_TRACE_FILE = prevTr;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("patterns clusterer normalizes dynamic tokens, joins feedback with traces, ranks by impact, and renders Markdown", () => {
	const sig1 = normalizeErrorSignature("No agent named main. Agents: main, worker-1, worker-2.");
	const sig2 = normalizeErrorSignature("No agent named main. Agents: main, alpha, beta, gamma.");
	assert.equal(sig1, sig2);

	const dir = scratch();
	try {
		const fbFile = join(dir, "tool-feedback.jsonl");
		const trFile = join(dir, "tool-traces.jsonl");
		const feedbackRows = [
			{
				v: 1,
				time: "2026-12-12T10:00:00.000Z",
				session: "s-1",
				cwd: "/work/a",
				model: "openai/gpt-6.3-astra",
				tool: "message",
				kind: "confusing",
				severity: "medium",
				what_happened: "Message to main with check returned No agent named main.",
				expected: "Explain that check is not allowed for main.",
				workaround: "Send without check.",
				last_error: "No agent named main. Agents: main, a1, a2.",
				redacted: 0,
			},
			{
				v: 1,
				time: "2026-12-13T10:00:00.000Z",
				session: "s-2",
				cwd: "/work/b",
				model: "openai/gpt-6.3-astra",
				tool: "message",
				kind: "bug",
				severity: "high",
				what_happened: "Subagent message to main failed with No agent named main.",
				expected: "Allow message without check.",
				last_error: "No agent named main. Agents: main, b1, b2, b3.",
				redacted: 0,
			},
			{
				v: 1,
				time: "2026-12-10T10:00:00.000Z",
				session: "s-3",
				cwd: "/work/c",
				model: "google-antigravity/gemini-4-neon",
				tool: "pull_link",
				kind: "slow",
				severity: "low",
				what_happened: "X thread fetch timed out after 20s.",
				expected: "Return partial thread.",
				redacted: 0,
			},
		];
		const traceRows = [
			{
				v: 1,
				time: "2026-12-13T10:05:00.000Z",
				session: "s-4",
				cwd: "/work/d",
				model: "google-antigravity/gemini-4-neon",
				tool: "message",
				intent: "notify coordinator of test pass",
				reasons: ["error"],
				is_error: true,
				duration_ms: 12,
				error_text: "No agent named main. Agents: main, d1.",
				redacted: 0,
			},
			{
				v: 1,
				time: "2026-12-13T11:00:00.000Z",
				session: "s-5",
				cwd: "/work/e",
				tool: "kagi_search",
				intent: "find ROCm 10.2 changelog",
				reasons: ["error"],
				is_error: true,
				duration_ms: 800,
				error_text: "HTTP 429 rate limit exceeded",
				redacted: 0,
			},
		];
		writeFileSync(fbFile, `${feedbackRows.map((row) => JSON.stringify(row)).join("\n")}\nnot-json\n`);
		writeFileSync(trFile, `${traceRows.map((row) => JSON.stringify(row)).join("\n")}\n`);

		const report = analyzePatterns({
			feedbackFile: fbFile,
			traceFile: trFile,
			now: new Date("2026-12-13T12:00:00.000Z"),
		});
		assert.equal(report.feedbackCount, 3);
		assert.equal(report.traceCount, 2);
		assert.equal(report.skippedLines, 1);
		assert.equal(report.uniqueSessions, 5);
		assert.equal(report.clusters.length, 3);

		// Top cluster joins the 2 feedback items + 1 trace across 3 sessions!
		const top = report.clusters[0];
		assert.equal(top?.tool, "message");
		assert.equal(top?.feedbackCount, 2);
		assert.equal(top?.traceCount, 1);
		assert.equal(top?.sessions, 3);
		assert.equal(top?.maxSeverity, "high");
		assert.deepEqual(top?.sampleIntents, ["notify coordinator of test pass"]);

		// Trace-only cluster appears too.
		const kagiCluster = report.clusters.find((cluster) => cluster.tool === "kagi_search");
		assert.equal(kagiCluster?.traceCount, 1);
		assert.equal(kagiCluster?.feedbackCount, 0);
		assert.deepEqual(kagiCluster?.sampleIntents, ["find ROCm 10.2 changelog"]);

		const markdown = formatPatternsMarkdown(report);
		assert.match(markdown, /# Tool Patterns Report/);
		assert.match(markdown, /message/);
		assert.match(markdown, /notify coordinator of test pass/);
		assert.match(markdown, /kagi_search/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pi-extras tools accept optional intent and keep it out of cache keys and upstream payloads", () => {
	// pull_link cacheKey ignores intent
	assert.equal(
		cacheKey({ url: "https://example.com/post", intent: "check benchmark" }),
		cacheKey({ url: "https://example.com/post", intent: "verify reply" }),
	);
	assert.equal(
		cacheKey({ url: "https://example.com/post", intent: "check benchmark" }),
		cacheKey({ url: "https://example.com/post" }),
	);

	// gov_search accepts intent in schema + validateInput and omits it from requestBody
	assert.equal(Value.Check(GOV_PARAMETERS, { query: "osha 1910", intent: "check safety rule" }), true);
	const govValid = validateGovInput({ query: "osha 1910", intent: "check safety rule" });
	assert.equal("intent" in govValid, false);
	assert.equal(requestBody(govValid).includes("intent"), false);

	// subagent accepts intent
	assert.equal(Value.Check(subagentParams, { task: "Review diff", intent: "audit PR" }), true);

	// shell-jobs validators accept intent without failing or leaking it
	const startValid = validateStartParams({ command: "echo hi", intent: "run smoke test" });
	assert.equal(startValid.ok, true);
	if (startValid.ok) assert.equal("intent" in startValid, false);
	const manageValid = validateManageParams({ op: "list", intent: "check running jobs" });
	assert.equal(manageValid.ok, true);
});

test("scripts/tool-patterns.mjs outputs valid JSON and Markdown reports", () => {
	const dir = scratch();
	try {
		const fbFile = join(dir, "tool-feedback.jsonl");
		const trFile = join(dir, "tool-traces.jsonl");
		writeFileSync(
			fbFile,
			`${JSON.stringify({
				v: 1,
				time: new Date(Date.now() - 86_400_000).toISOString(),
				session: "cli-s1",
				cwd: "/work",
				tool: "pull_link",
				kind: "slow",
				severity: "medium",
				what_happened: "Timed out fetching thread.",
				expected: "Return partial thread.",
				redacted: 0,
			})}\n`,
		);
		writeFileSync(trFile, "");

		const jsonRun = spawnSync(process.execPath, ["scripts/tool-patterns.mjs", "--feedback", fbFile, "--traces", trFile, "--format", "json"], {
			encoding: "utf8",
		});
		assert.equal(jsonRun.status, 0, jsonRun.stderr);
		const parsed = JSON.parse(jsonRun.stdout);
		assert.equal(parsed.feedbackCount, 1);
		assert.equal(parsed.clusters.length, 1);
		assert.equal(parsed.clusters[0].tool, "pull_link");

		const mdRun = spawnSync(process.execPath, ["scripts/tool-patterns.mjs", "--feedback", fbFile, "--traces", trFile, "--limit", "5"], {
			encoding: "utf8",
		});
		assert.equal(mdRun.status, 0, mdRun.stderr);
		assert.match(mdRun.stdout, /# Tool Patterns Report/);
		assert.match(mdRun.stdout, /pull_link/);

		// --flag=value works, invalid flags exit non-zero.
		const eqRun = spawnSync(process.execPath, ["scripts/tool-patterns.mjs", `--feedback=${fbFile}`, `--traces=${trFile}`, "--format=json", "--days=7", "--tool=pull_link"], {
			encoding: "utf8",
		});
		assert.equal(eqRun.status, 0, eqRun.stderr);
		assert.equal(JSON.parse(eqRun.stdout).clusters.length, 1);

		for (const badArgs of [["--days", "0"], ["--format", "xml"], ["--tool", ""], ["--unknown"]]) {
			const badRun = spawnSync(process.execPath, ["scripts/tool-patterns.mjs", ...badArgs], { encoding: "utf8" });
			assert.notEqual(badRun.status, 0, `expected failure for ${badArgs.join(" ")}`);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("H1 regression: secrets crossing the 120-char intent boundary are redacted before truncation", () => {
	const prefix = "a".repeat(105);
	const tokenRes = summarizeArgs("pull_link", { url: "https://example.com", intent: `${prefix} sk-abcdefghijklmnopqrstuvwxyz` }, {});
	assert.equal(tokenRes.redacted >= 1, true);
	assert.ok(!tokenRes.intent?.includes("sk-abcd"));

	const envRes = summarizeArgs(
		"pull_link",
		{ url: "https://example.com", intent: `${prefix} super_secret_env_token_987654321` },
		{ MY_API_TOKEN: "super_secret_env_token_987654321" },
	);
	assert.equal(envRes.redacted >= 1, true);
	assert.ok(!envRes.intent?.includes("super_secret"));
});

test("H3 regression: distinct edits, paginated pulls, greps, and subagents do not trigger false retries", () => {
	assert.notEqual(
		callSignature("edit", { path: "src/app.ts", oldText: "foo", newText: "bar" }),
		callSignature("edit", { path: "src/app.ts", oldText: "baz", newText: "qux" }),
	);
	assert.notEqual(
		callSignature("pull_link", { url: "https://x.com/post/1", offset: 12000 }),
		callSignature("pull_link", { url: "https://x.com/post/1", offset: 24000 }),
	);
	assert.notEqual(
		callSignature("grep", { pattern: "foo", path: "src" }),
		callSignature("grep", { pattern: "bar", path: "src" }),
	);
	assert.notEqual(
		callSignature("subagent", { task: "Audit file A" }),
		callSignature("subagent", { task: "Audit file B" }),
	);
	// Same call with different local intent DOES match as retry.
	assert.equal(
		callSignature("pull_link", { url: "https://x.com/post/1", intent: "first try" }),
		callSignature("pull_link", { url: "https://x.com/post/1", intent: "second try" }),
	);
});

test("H4 regression: trace writer refuses symlinks and enforces per-session cap and pending bound", () => {
	const dir = scratch();
	try {
		const target = join(dir, "target.txt");
		writeFileSync(target, "keep-me\n");
		chmodSync(target, 0o644);
		const link = join(dir, "tool-traces.jsonl");
		symlinkSync(target, link);

		const symlinkTracer = createTraceLog(link);
		const ctx = { cwd: "/work", sessionManager: { getSessionId: () => "s-sym" } };
		const symRes = symlinkTracer.onToolResult({ toolCallId: "1", toolName: "pull_link", isError: true, content: [{ type: "text", text: "boom" }] }, ctx);
		assert.equal(symRes.status, "error");
		assert.equal(readFileSync(target, "utf8"), "keep-me\n");
		assert.equal(statSync(target).mode & 0o777, 0o644);

		// Session cap, missing toolCallId, tool_feedback error trace, and pending cap.
		const file = join(dir, "real-traces.jsonl");
		const capped = createTraceLog(file, { maxPerSession: 2 });
		for (let i = 0; i < MAX_PENDING_CALLS + 5; i++) {
			capped.onToolCall({ toolCallId: `p-${i}`, toolName: "bash", input: { command: `echo ${i}` } }, ctx);
		}
		assert.equal(capped.onToolResult({ toolName: "tool_feedback", isError: true, content: [{ type: "text", text: "write failed" }] }, ctx).status, "recorded");
		assert.equal(capped.onToolResult({ toolCallId: "p-latest", toolName: "pull_link", isError: true, content: [{ type: "text", text: "HTTP 500" }] }, ctx).status, "recorded");
		assert.equal(capped.onToolResult({ toolCallId: "p-over", toolName: "pull_link", isError: true, content: [{ type: "text", text: "HTTP 500" }] }, ctx).status, "limit");
		assert.equal(lines(file).length, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("H5, M1, M2, M4 regressions: safe Markdown escaping, status preservation, date validation, and empty intent parity", () => {
	// M4: HTTP status codes and exit codes stay distinct; dotted agent names stay in <list>; URLs stop before punctuation.
	assert.notEqual(normalizeErrorSignature("HTTP 403 forbidden"), normalizeErrorSignature("HTTP 429 rate limit"));
	assert.notEqual(normalizeErrorSignature("HTTP 429 rate limit"), normalizeErrorSignature("HTTP 500 server error"));
	assert.notEqual(normalizeErrorSignature("exit code 1"), normalizeErrorSignature("exit code 127"));
	assert.equal(
		normalizeErrorSignature("No agent named main. Agents: main, gpt-6.3, worker-2."),
		normalizeErrorSignature("No agent named main. Agents: main, alpha."),
	);
	assert.equal(normalizeErrorSignature("see (https://example.com/a)."), "see (<url>)");

	// H5: inlineCode and escapeMarkdownText neutralize backticks, pipes, newlines, and HTML tags.
	assert.equal(inlineCode("bad `token` | here\nnext", true), "``bad `token` \\| here next``");
	assert.equal(escapeMarkdownText("check <script>alert(1)</script> | x"), "check &lt;script&gt;alert(1)&lt;/script&gt; \\| x");
	const md = formatPatternsMarkdown({
		generatedAt: "2026-12-13T12:00:00.000Z",
		feedbackFile: "fb",
		traceFile: "tr",
		feedbackCount: 1,
		traceCount: 1,
		uniqueSessions: 1,
		skippedLines: 0,
		clusters: [{
			id: "abc",
			tool: "pull_link",
			category: "error",
			signature: "failed to fetch <url> with `backtick`",
			score: 10,
			sessions: 1,
			feedbackCount: 1,
			traceCount: 1,
			maxSeverity: "medium",
			firstSeen: "2026-12-13T10:00:00.000Z",
			lastSeen: "2026-12-13T10:00:00.000Z",
			kinds: ["bug"],
			models: ["google/neon"],
			sampleIntents: ["check <script>alert(1)</script>"],
			sampleReports: ["saw <b>html</b> | pipe"],
			sampleWorkarounds: [],
			sampleErrors: ["Unexpected `token`"],
		}],
	});
	assert.ok(!md.includes("<script>"));
	assert.ok(md.includes("&lt;script&gt;"));
	assert.ok(md.includes("`` failed to fetch <url> with `backtick` ``"));

	// M1: invalid options rejected and invalid row timestamps skipped.
	assert.throws(() => analyzePatterns({ now: new Date("invalid") }), /valid Date/);
	assert.throws(() => analyzePatterns({ days: 0 }), /days/);
	assert.throws(() => analyzePatterns({ limit: Number.NaN }), /limit/);

	const dir = scratch();
	try {
		const fbFile = join(dir, "fb.jsonl");
		writeFileSync(fbFile, [
			JSON.stringify({ v: 1, time: "not-a-date", session: "s0", cwd: "/", tool: "bash", kind: "bug", severity: "low", what_happened: "bad date", expected: "ok", redacted: 0 }),
			JSON.stringify({ v: 1, time: "2026-12-01T00:00:00Z", session: "s1", cwd: "/", tool: "bash:gh", kind: "bug", severity: "low", what_happened: "old", expected: "ok", redacted: 0 }),
			JSON.stringify({ v: 1, time: "2026-12-13T00:00:00+02:00", session: "s2", cwd: "/", tool: "bash:gh", kind: "bug", severity: "low", what_happened: "recent", expected: "ok", redacted: 0 }),
		].join("\n"));
		const filtered = analyzePatterns({ feedbackFile: fbFile, traceFile: join(dir, "missing.jsonl"), days: 3, tool: "bash", now: new Date("2026-12-13T12:00:00Z") });
		assert.equal(filtered.skippedLines, 1);
		assert.equal(filtered.feedbackCount, 1);
		assert.equal(filtered.clusters[0]?.tool, "bash:gh");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	// M2: gov_search accepts empty/whitespace intent just like INTENT_SCHEMA and kagi_search.
	assert.deepEqual(validateGovInput({ query: "osha 1910", intent: "" }), { query: "osha 1910", k: 10 });
	assert.deepEqual(validateGovInput({ query: "osha 1910", intent: "   " }), { query: "osha 1910", k: 10 });
});
