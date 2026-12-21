/**
 * A script that made one call reads as that call: a `bash` script as a bash
 * row (`$ command`, its exit code, its last lines), a `read` as a read row.
 * One script in four makes a single call, and naming the script, listing its
 * one call and drawing that call's bar says the same thing three times.
 */
import type { Outcome, Seg } from "../band/band.ts";
import { parseShellOutput, type ShellOutcome } from "./format.ts";
import { editSpec, readSpec, writeSpec } from "./files.ts";
import { titleSeg } from "./kit.ts";
import { OMITTED_OUTPUT, type CallSnapshot, type NestedCall } from "./nested.ts";
import type { RowState } from "./row.ts";
import { searchSpec } from "./search.ts";
import { bashSpec } from "./shell.ts";
import { argsOf, failureOf, shortCommand, shortName, targetOf } from "./codemode-view.ts";
import type { ToolSpec, View } from "./tool.ts";

export interface OneCall {
	readonly call: NestedCall;
	/** The call's tool, without an MCP bridge's prefix. */
	readonly tool: string;
	/** How the call's own row is drawn, for tools with one. */
	readonly spec?: ToolSpec;
	readonly args: Record<string, unknown>;
}

const SPECS: Readonly<Record<string, ToolSpec>> = {
	bash: bashSpec, shell: bashSpec, read: readSpec, edit: editSpec, write: writeSpec,
	grep: searchSpec("grep"), find: searchSpec("find"), ls: searchSpec("ls"),
};
/** Rows of these name the file and leave its content to the popup. */
const FILE_TOOLS: ReadonlySet<string> = new Set(["read", "edit", "write"]);

const isShell = (one: OneCall): boolean => one.spec === bashSpec;
export const isFileCall = (one: OneCall): boolean => FILE_TOOLS.has(one.tool);

/** The only call a script made, when its arguments are known. */
export function oneCall(snapshot: CallSnapshot | undefined): OneCall | undefined {
	const call = snapshot?.calls[0];
	if (!call || snapshot?.calls.length !== 1 || call.status === "unfinished") return undefined;
	const args = argsOf(call.args);
	if (!args) return undefined;
	const tool = shortName(call.name);
	const spec = Object.hasOwn(SPECS, tool) ? SPECS[tool] : undefined;
	return { call, tool, args, ...(spec ? { spec } : {}) };
}

/** The script's row as the call's own row would see itself: its arguments, its id and its start, and no result yet. */
function ownView(view: View, one: OneCall): View {
	const { call, args } = one;
	const row = (view.row.one ??= {}) as RowState;
	if (call.startedAt !== undefined) row.startedAt = call.startedAt;
	const context = { ...view.context, args, toolCallId: call.id, argsComplete: true, executionStarted: true, isError: call.status === "error" };
	// A chain's steps have rows of their own only when the model runs bash itself.
	return { ...view, kit: { ...view.kit, chains: () => false }, row, context, result: undefined };
}

export function oneTitle(view: View, one: OneCall): Seg[] {
	const { command } = one.args;
	const shown = isShell(one) && typeof command === "string" ? { ...one, args: { ...one.args, command: shortCommand(command) } } : one;
	if (one.spec) return one.spec.title(ownView(view, shown));
	const { text } = targetOf(one.call.name, one.call.args);
	return [titleSeg(one.tool), ...(text ? [{ text: ` ${text}`, color: "toolOutput" }] : [])];
}

export const oneTimeoutMs = (view: View, one: OneCall): number | undefined => one.spec?.timeoutMs?.(ownView(view, one));
export const oneProgress = (view: View, one: OneCall) => one.spec?.progress?.(ownView(view, one));

/** The lines the call's own row keeps under its title: a written file's last ones. */
export const oneBelow = (view: View, one: OneCall, width: number): string[] => (one.tool === "write" ? writeSpec.below?.(ownView(view, one), width) ?? [] : []);

export interface CallFailure {
	readonly outcome: Outcome;
	readonly word: Seg;
	/** What the call said, without the line that gives its exit code. */
	readonly said: string;
}

const SHELL_WORDS: Record<Exclude<ShellOutcome["kind"], "ok" | "exit">, { outcome: Outcome; word: Seg }> = {
	timeout: { outcome: "timeout", word: { text: "timed out", color: "warning" } },
	aborted: { outcome: "aborted", word: { text: "aborted", color: "muted" } },
	killed: { outcome: "fail", word: { text: "no exit code", color: "error" } },
	failed: { outcome: "fail", word: { text: "failed", color: "error" } },
};

function shellFailure(error: string, returned: string, exit: number | undefined): CallFailure {
	const own = parseShellOutput(error, true);
	const back = parseShellOutput(returned, true);
	// A saved error is cut to its first characters; what the script returned often has all of it.
	const whole = back.body.length > own.body.length && back.body.includes(own.body.slice(0, 80).trim());
	const said = whole ? back.body : own.body;
	const told = own.outcome.kind !== "failed" ? own.outcome : back.outcome;
	const code = told.kind === "exit" ? told.code : told.kind === "failed" ? exit : undefined;
	if (code !== undefined) return { outcome: "fail", word: { text: `exit ${code}`, color: "error" }, said };
	const kind = told.kind === "exit" || told.kind === "ok" ? "failed" : told.kind;
	return { ...SHELL_WORDS[kind], said };
}

/** How the only call failed, in its own row's words; `returned` is what the script gave back, with the exit code it carried. */
export function oneFailure(one: OneCall, returned: string, exit: number | undefined): CallFailure | undefined {
	const { call } = one;
	if (call.status === "cancelled") return { ...SHELL_WORDS.aborted, said: "" };
	if (call.status !== "error") return undefined;
	const raw = call.error || call.output || "";
	const error = raw === OMITTED_OUTPUT ? "" : raw;
	if (isShell(one)) return shellFailure(error, returned, exit);
	return { outcome: "fail", word: failureOf(call).tag ?? SHELL_WORDS.failed.word, said: error || returned };
}
