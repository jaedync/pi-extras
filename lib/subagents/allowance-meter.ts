/**
 * OpenCode Go reports how much of the plan's allowance each request used, in
 * `usage.opencode.allowance` on the stream's last chunk
 * (https://opencode.ai/docs/console/api/inference/). Pi's normalized usage
 * drops the field, so a child reads it from Pi's `provider_stream_event`
 * before Pi normalizes the chunk, and its record keeps the sum (types.ts
 * `allowance`). A swarm run caps its Go use with it (lib/swarm/caps.ts).
 */
import type { InlineExtension } from "@earendil-works/pi-coding-agent";

const METER_NAME = "subagent-allowance-meter";
export const METER_PATH = `<inline:${METER_NAME}>`;

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function opencodeAllowance(usage: unknown): number | undefined {
	const opencode = isRecord(usage) ? usage.opencode : undefined;
	const units = isRecord(opencode) ? opencode.allowance : undefined;
	return typeof units === "number" && Number.isFinite(units) && units >= 0 ? units : undefined;
}

/** The allowance a raw stream event reports: a Chat Completions chunk, a Responses `response.completed`, or a Messages `message_delta`. */
export function allowanceIn(data: unknown): number | undefined {
	if (!isRecord(data)) return undefined;
	return opencodeAllowance(data.usage) ?? (isRecord(data.response) ? opencodeAllowance(data.response.usage) : undefined)
		?? (isRecord(data.message) ? opencodeAllowance(data.message.usage) : undefined);
}

/**
 * Counts each response once, by its id, at the largest value it reported, so
 * a provider that repeats usage on later chunks is not counted twice. Calls
 * `report` with the total, from `start` (what the record had).
 */
export function allowanceMeter(report: (units: number) => void, start = 0): InlineExtension {
	const responses = new Map<string, number>();
	let anonymous = 0;
	return {
		name: METER_NAME,
		factory(pi) {
			pi.on("provider_stream_event", (event) => {
				const data = (event as { data?: unknown }).data;
				const units = allowanceIn(data);
				if (units === undefined) return;
				const id = isRecord(data) && typeof data.id === "string" ? data.id : undefined;
				if (id === undefined) anonymous += units;
				else if (units > (responses.get(id) ?? -1)) responses.set(id, units);
				else return;
				report(start + anonymous + [...responses.values()].reduce((sum, value) => sum + value, 0));
			});
		},
	};
}
