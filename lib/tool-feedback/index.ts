/**
 * Tool Feedback: the `tool_feedback` tool. An agent reports a tool problem at
 * the moment it hits it (a gap, a bug, a misleading error, a wrong refusal, a
 * workaround) as one structured record. The weekly defaults job reads the
 * file, so tool problems reach a review without a search of transcripts.
 */
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isChildSession } from "../child-session.ts";
import { CONFIG_FILE, readSection } from "../extras-config.ts";
import { createFeedbackLog, feedbackPath, LAST_ERROR_CHARS, MAX_PER_SESSION, PARAMETERS, type FeedbackLog, type FeedbackInput, type FeedbackMeta, type RecordResult } from "./core.ts";
import { createTraceLog, tracePath, type TraceContext, type TraceLog, type TraceToolCallEvent, type TraceToolResultEvent } from "./trace.ts";

export { PARAMETERS, feedbackPath, type FeedbackInput, type FeedbackMeta, type FeedbackRecord, type RecordResult } from "./core.ts";
export { INTENT_SCHEMA, MAX_INTENT, extractIntent, extractRawIntent, stripIntent, validateIntent } from "./intent.ts";
export { tracePath, createTraceLog, summarizeArgs, callSignature, type TraceRecord, type TraceReason } from "./trace.ts";
export { analyzePatterns, escapeMarkdownText, formatPatternsMarkdown, inlineCode, normalizeErrorSignature, type PatternCluster, type PatternsOptions, type PatternsReport } from "./patterns.ts";

export const TOOL_NAME = "tool_feedback";
export const SECTION = "toolFeedback";

export const DESCRIPTION = [
	"Report one problem with a tool as one structured record for the weekly review of tool defaults.",
	"The record goes to a local file, with no network.",
	"Text that looks like a credential is replaced, but do not put credentials in.",
	"The call does not fix the problem and does not retry the tool.",
].join(" ");

export const SNIPPET = "Report a tool gap, bug, misleading error or wrong refusal once, as a local record; then continue the task";

/** Added to the system prompt's guidelines while the tool is active. Each sentence follows ASD-STE100. */
export const GUIDELINES: readonly string[] = Object.freeze([
	"Call tool_feedback once when a tool fails and its error does not explain why, when it refuses a correct call, or when it misleads you.",
	"Also call tool_feedback once when a tool cannot give what the task needs and you use a workaround, for example bash or a local file. A missing field, option or action is such a case.",
	"Do not call tool_feedback for your own mistake that the error explains, or for a failing command or test inside bash.",
	"Never call tool_feedback more than once for the same problem. After the call, continue the task.",
]);

type BranchEntry = { type?: string; message?: { role?: string; toolName?: string; isError?: boolean; content?: unknown } };
/** How far back the last error of a tool is looked for. */
const LOOKBACK = 300;

/** The newest error result of `tool` in the branch, on one line and trimmed, or undefined. `bash:systemctl` looks for bash. */
export function lastToolError(branch: readonly unknown[], name: string): string | undefined {
	const tool = name.split(":")[0] ?? name;
	const start = Math.max(0, branch.length - LOOKBACK);
	for (let i = branch.length - 1; i >= start; i--) {
		const entry = branch[i] as BranchEntry | undefined;
		const message = entry?.type === "message" ? entry.message : undefined;
		if (message?.role !== "toolResult" || message.toolName !== tool || message.isError !== true) continue;
		const content = Array.isArray(message.content) ? message.content : [];
		const text = content.map((part: { type?: string; text?: unknown }) => (part?.type === "text" && typeof part.text === "string" ? part.text : "")).join(" ");
		const line = text.replace(/\s+/g, " ").trim();
		return line ? line.slice(0, LAST_ERROR_CHARS) : undefined;
	}
	return undefined;
}

/** The text the model gets back. It always ends the reporting and sends the model back to its task. */
export function resultText(result: RecordResult): string {
	const credential = result.redacted > 0 ? ` ${result.redacted} part(s) that looked like a credential were replaced. Do not put credentials in feedback.` : "";
	switch (result.status) {
		case "recorded": return `Recorded. Do not report this problem again; continue the task.${credential}`;
		case "duplicate": return "This problem is already recorded for this session. Do not report it again; continue the task.";
		case "limit": return `This session already has ${MAX_PER_SESSION} records, the limit. Nothing was written. Continue the task.`;
		case "error": return `Not recorded: ${result.error ?? "unknown error"}. Do not try again; continue the task.`;
	}
}

type ToolContext = { cwd?: string; model?: { provider?: string; id?: string }; sessionManager?: { getSessionId?(): string; getBranch?(): unknown[] } };

/** Reusable feedback handler for Pi tools and external MCP bridges. */
export function createFeedbackHandler(resolveFile: () => string = () => feedbackPath()): (input: FeedbackInput, meta: FeedbackMeta) => { text: string; result: RecordResult } {
	const logs = new Map<string, FeedbackLog>();
	const logFor = (file: string): FeedbackLog => {
		let log = logs.get(file);
		if (!log) logs.set(file, (log = createFeedbackLog(file)));
		return log;
	};
	return (input, meta) => {
		const result = logFor(resolveFile()).record(input, meta);
		return { text: resultText(result), result };
	};
}

/** Hook tool_call and tool_result events to record failing, slow, and retried calls locally. */
export function registerToolTracer(pi: ExtensionAPI, resolveFile: () => string = () => tracePath()): void {
	if (typeof pi.on !== "function") return;
	const tracers = new Map<string, TraceLog>();
	const tracerFor = (file: string): TraceLog => {
		let tracer = tracers.get(file);
		if (!tracer) tracers.set(file, (tracer = createTraceLog(file)));
		return tracer;
	};
	pi.on("tool_call", (event, ctx) => {
		const callEvent: TraceToolCallEvent = { toolCallId: event.toolCallId, toolName: event.toolName, input: event.input };
		const traceCtx: TraceContext = ctx;
		tracerFor(resolveFile()).onToolCall(callEvent, traceCtx);
	});
	pi.on("tool_result", (event, ctx) => {
		const resultEvent: TraceToolResultEvent = {
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			input: event.input,
			isError: event.isError,
			content: event.content,
		};
		const traceCtx: TraceContext = ctx;
		tracerFor(resolveFile()).onToolResult(resultEvent, traceCtx);
	});
}

export function registerToolFeedback(pi: ExtensionAPI): void {
	// The file is read from the environment at each call, so a test or an eval can point it elsewhere.
	const handle = createFeedbackHandler(() => feedbackPath());
	pi.registerTool(defineTool({
		name: TOOL_NAME,
		label: "Tool feedback",
		description: DESCRIPTION,
		promptSnippet: SNIPPET,
		promptGuidelines: [...GUIDELINES],
		parameters: PARAMETERS,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const context: ToolContext = ctx;
			const sessionManager = context.sessionManager;
			const input: FeedbackInput = params;
			const model = context.model?.provider && context.model.id ? `${context.model.provider}/${context.model.id}` : undefined;
			const { text, result } = handle(input, {
				session: sessionManager?.getSessionId?.() ?? "unknown",
				cwd: context.cwd ?? process.cwd(),
				model,
				child: isChildSession(sessionManager),
				last_error: lastToolError(sessionManager?.getBranch?.() ?? [], input.tool.trim()),
			});
			return {
				content: [{ type: "text", text }],
				details: { status: result.status, tool: result.record?.tool, kind: result.record?.kind, severity: result.record?.severity },
			};
		},
	}));
	registerToolTracer(pi);
}

/** `toolFeedback.enabled: false` in pi-extras.json leaves the tool out. Read at load; a change applies at the next /reload. */
export function registerIfEnabled(pi: ExtensionAPI, file = CONFIG_FILE): void {
	if (readSection(SECTION, file).enabled !== false) registerToolFeedback(pi);
}

export default function (pi: ExtensionAPI): void {
	registerIfEnabled(pi);
}
