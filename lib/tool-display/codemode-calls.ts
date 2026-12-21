/** The calls a codemode script made: watched live, or saved with its result. */
import { NESTED_CALL_LIMIT, readCalls, type CallSnapshot, type NestedCall } from "./nested.ts";
import type { RowState } from "./row.ts";
import type { View } from "./tool.ts";

/** The last calls a row worked out, and what they came from: a frame asks several times, with nothing changed. */
const lastCalls = new WeakMap<RowState, { observed: CallSnapshot | undefined; result: unknown; partial: boolean; calls: CallSnapshot | undefined }>();

export function callsOf(view: View): CallSnapshot | undefined {
	const observed = view.kit.nestedCalls?.(view.context.toolCallId);
	const kept = lastCalls.get(view.row);
	// NestedCalls replaces a record on each change, so the same object means the same calls.
	if (kept && kept.observed === observed && kept.result === view.result && kept.partial === view.context.isPartial) return kept.calls;
	const calls = workOutCalls(view, observed);
	lastCalls.set(view.row, { observed, result: view.result, partial: view.context.isPartial, calls });
	return calls;
}

function workOutCalls(view: View, observed: CallSnapshot | undefined): CallSnapshot | undefined {
	const snapshot = snapshotOf(view, observed);
	if (!snapshot || view.context.isPartial || !snapshot.calls.some((call) => call.status === "running")) return snapshot;
	return { complete: false, calls: snapshot.calls.map((call) => call.status === "running" ? { ...call, status: "unfinished" as const } : call) };
}

function snapshotOf(view: View, observed: CallSnapshot | undefined): CallSnapshot | undefined {
	const saved = readCalls((view.result as { nestedCalls?: unknown } | undefined)?.nestedCalls);
	if (observed) {
		const details = readCalls(view.result?.details);
		// Reversing keeps the first duplicate detail authoritative, like the former find().
		const detailById = new Map((details?.calls ?? []).toReversed().map((call) => [call.id, call]));
		const observedIds = new Set(observed.calls.map((call) => call.id));
		const calls = observed.calls.map((call) => {
			const detail = detailById.get(call.id);
			return detail ? { ...detail, ...call, status: detail.status === "cancelled" ? "cancelled" as const : call.status } : call;
		});
		const extra = details?.calls.filter((call) => !call.id.endsWith("/?") && !observedIds.has(call.id)) ?? [];
		return { complete: observed.complete && saved?.complete !== false && details?.complete !== false && calls.length + extra.length <= NESTED_CALL_LIMIT, calls: [...calls, ...extra].slice(0, NESTED_CALL_LIMIT) };
	}
	const details = readCalls(view.result?.details);
	const snapshot = saved ?? details;
	if (snapshot) view.row.nested = snapshot;
	return snapshot ?? view.row.nested as CallSnapshot | undefined;
}

/** When the script started, on the calls' clock: the row's own start, else its first call's. */
export function scriptStart(view: View, calls: readonly NestedCall[]): number | undefined {
	if (view.row.startedAt !== undefined) return view.row.startedAt;
	const starts = calls.flatMap((call) => (call.startedAt === undefined ? [] : [call.startedAt]));
	return starts.length > 0 ? Math.min(...starts) : undefined;
}
