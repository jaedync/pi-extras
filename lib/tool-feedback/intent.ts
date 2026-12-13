/**
 * Optional local `intent` parameter shared by pi-extras tools.
 * Agents can attach a short reason for calling a tool so local failure/slow/retry
 * traces explain what the caller tried to accomplish. Intent stays local and is
 * stripped before any upstream HTTP request or cache key computation.
 */
import { Type } from "typebox";

export const MAX_INTENT = 120;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const STRIP_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export const INTENT_SCHEMA = Type.Optional(
	Type.String({
		maxLength: MAX_INTENT,
		description: "Optional local note (<=120 chars) on call purpose; no secrets.",
	}),
);

/** Strip control characters, collapse whitespace to a single line, and trim. */
export function normalizeIntentText(text: string): string {
	return text.replace(STRIP_CONTROL, "").replace(/\s+/g, " ").trim();
}

/** Validate an optional `intent` value at a tool boundary; returns normalized text or undefined. */
export function validateIntent(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new Error("intent must be a string");
	if (CONTROL_CHARS.test(value)) throw new Error("intent must not contain control characters");
	const normalized = normalizeIntentText(value);
	if (!normalized) return undefined;
	if (normalized.length > MAX_INTENT) throw new Error(`intent must be ${MAX_INTENT} characters or fewer`);
	return normalized;
}

/**
 * Safely read an untruncated, control-stripped intent string from an arbitrary tool input.
 * Callers that persist traces must redact secrets on this full text BEFORE slicing to MAX_INTENT.
 */
export function extractRawIntent(input: unknown): string | undefined {
	if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
	const raw = (input as { intent?: unknown }).intent;
	if (typeof raw !== "string") return undefined;
	const normalized = normalizeIntentText(raw);
	return normalized || undefined;
}

/** Safely read a bounded intent string from an arbitrary tool input object without throwing. */
export function extractIntent(input: unknown): string | undefined {
	const raw = extractRawIntent(input);
	return raw ? raw.slice(0, MAX_INTENT) : undefined;
}

/** Return a shallow copy of `params` without the local `intent` field. */
export function stripIntent<T extends Record<string, unknown>>(params: T): Omit<T, "intent"> {
	const copy: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(params)) {
		if (key !== "intent") copy[key] = value;
	}
	return copy as Omit<T, "intent">;
}
