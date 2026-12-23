/**
 * Worker results are untrusted data: an agent() call with a schema gets JSON
 * that this module checked, never text to act on. A small subset of JSON
 * Schema, enough for result shapes: types, properties, required,
 * additionalProperties, items, enum, const, anyOf, and the length and range
 * bounds. A schema with any other keyword is refused before an agent starts,
 * so a check never passes only because a keyword was ignored.
 */

type Schema = Record<string, unknown>;

const TYPES: ReadonlySet<string> = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const ANNOTATIONS: ReadonlySet<string> = new Set(["title", "description", "$schema", "$id", "default", "examples", "$comment"]);
const KEYWORDS: ReadonlySet<string> = new Set([
	"type", "properties", "required", "additionalProperties", "items", "enum", "const", "anyOf",
	"minItems", "maxItems", "minLength", "maxLength", "minimum", "maximum", ...ANNOTATIONS,
]);

const isRecord = (value: unknown): value is Schema => !!value && typeof value === "object" && !Array.isArray(value);
const typeOf = (value: unknown): string => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value);
const show = (value: unknown): string => JSON.stringify(value);

/** Why `schema` can't be used, or undefined when it can. */
export function schemaProblem(schema: unknown, path = "schema"): string | undefined {
	if (!isRecord(schema)) return `${path} must be an object.`;
	const unknown = Object.keys(schema).find((key) => !KEYWORDS.has(key));
	if (unknown) return `${path}: ${unknown} is not supported. Use type, properties, required, additionalProperties, items, enum, const, anyOf and the min/max bounds.`;
	const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
	const badType = types.find((type) => typeof type !== "string" || !TYPES.has(type));
	if (badType !== undefined) return `${path}: unknown type ${String(badType)}.`;
	return childProblem(schema, path) ?? contradiction(schema, path);
}

function childProblem(schema: Schema, path: string): string | undefined {
	const properties = isRecord(schema.properties) ? Object.entries(schema.properties) : [];
	for (const [key, child] of properties) {
		const problem = schemaProblem(child, `${path}.properties.${key}`);
		if (problem) return problem;
	}
	if (schema.items !== undefined) return schemaProblem(schema.items, `${path}.items`);
	if (isRecord(schema.additionalProperties)) return schemaProblem(schema.additionalProperties, `${path}.additionalProperties`);
	if (Array.isArray(schema.anyOf)) return schema.anyOf.map((option, index) => schemaProblem(option, `${path}.anyOf[${index}]`)).find(Boolean);
	return undefined;
}

/** A required key that additionalProperties: false rules out can never be met. */
function contradiction(schema: Schema, path: string): string | undefined {
	if (schema.additionalProperties !== false || !Array.isArray(schema.required)) return undefined;
	const properties = isRecord(schema.properties) ? schema.properties : {};
	const missing = schema.required.find((key) => typeof key === "string" && !(key in properties));
	return missing === undefined ? undefined : `${path} requires ${String(missing)}, which additionalProperties: false rules out.`;
}

function typeMatches(value: unknown, type: string): boolean {
	if (type === "integer") return typeof value === "number" && Number.isInteger(value);
	if (type === "number") return typeof value === "number" && Number.isFinite(value);
	return typeOf(value) === type;
}

/** Every way `value` misses `schema`, each with its path; empty when it matches. */
export function validate(value: unknown, schema: Schema, path = "$"): string[] {
	const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type as string[] : [schema.type as string];
	if (types.length > 0 && !types.some((type) => typeMatches(value, type))) return [`${path}: expected ${types.join(" or ")}, got ${typeOf(value)}`];
	if (schema.const !== undefined && show(value) !== show(schema.const)) return [`${path}: not ${show(schema.const)}`];
	if (Array.isArray(schema.enum) && !schema.enum.some((option) => show(option) === show(value))) return [`${path}: not one of ${schema.enum.map(show).join(", ")}`];
	if (Array.isArray(schema.anyOf) && !schema.anyOf.some((option) => isRecord(option) && validate(value, option, path).length === 0)) return [`${path}: matches none of anyOf`];
	return [...bounds(value, schema, path), ...arrayErrors(value, schema, path), ...objectErrors(value, schema, path)];
}

/** The bound checks for one kind of value: the keyword, the size it compares, and the words for a miss. */
const BOUNDS: ReadonlyArray<{ key: string; size: (value: unknown) => number | undefined; low: boolean; words: (limit: number) => string }> = [
	{ key: "minLength", size: (value) => (typeof value === "string" ? value.length : undefined), low: true, words: (limit) => `shorter than ${limit} characters` },
	{ key: "maxLength", size: (value) => (typeof value === "string" ? value.length : undefined), low: false, words: (limit) => `longer than ${limit} characters` },
	{ key: "minimum", size: (value) => (typeof value === "number" ? value : undefined), low: true, words: (limit) => `less than ${limit}` },
	{ key: "maximum", size: (value) => (typeof value === "number" ? value : undefined), low: false, words: (limit) => `more than ${limit}` },
	{ key: "minItems", size: (value) => (Array.isArray(value) ? value.length : undefined), low: true, words: (limit) => `fewer than ${limit} items` },
	{ key: "maxItems", size: (value) => (Array.isArray(value) ? value.length : undefined), low: false, words: (limit) => `more than ${limit} items` },
];

function bounds(value: unknown, schema: Schema, path: string): string[] {
	const errors: string[] = [];
	for (const bound of BOUNDS) {
		const limit = schema[bound.key];
		const size = bound.size(value);
		if (typeof limit !== "number" || size === undefined) continue;
		if (bound.low ? size < limit : size > limit) errors.push(`${path}: ${bound.words(limit)}`);
	}
	return errors;
}

function arrayErrors(value: unknown, schema: Schema, path: string): string[] {
	if (!Array.isArray(value) || !isRecord(schema.items)) return [];
	const items = schema.items;
	return value.flatMap((item, index) => validate(item, items, `${path}[${index}]`));
}

function objectErrors(value: unknown, schema: Schema, path: string): string[] {
	if (!isRecord(value)) return [];
	const properties = isRecord(schema.properties) ? schema.properties : {};
	const required = Array.isArray(schema.required) ? schema.required.filter((key): key is string => typeof key === "string") : [];
	const errors = required.filter((key) => !(key in value)).map((key) => `${path}: missing required ${key}`);
	for (const [key, child] of Object.entries(value)) {
		const known = properties[key];
		if (isRecord(known)) errors.push(...validate(child, known, `${path}.${key}`));
		else if (schema.additionalProperties === false) errors.push(`${path}: unexpected property ${key}`);
		else if (isRecord(schema.additionalProperties)) errors.push(...validate(child, schema.additionalProperties, `${path}.${key}`));
	}
	// Nested errors come before the object's own extra keys, in the order a reader scans the value.
	return [...errors.filter((error) => !error.includes("unexpected property")), ...errors.filter((error) => error.includes("unexpected property"))];
}

export type Extracted = { ok: true; value: unknown } | { ok: false; error: string };

/** The JSON value in a reply: the whole reply, a fenced block, or the first balanced object or array in it. */
export function extractJson(text: string): Extracted {
	const candidates = [text.trim(), ...fenced(text), ...balanced(text)];
	let last = "";
	for (const candidate of candidates) {
		if (!candidate) continue;
		try {
			return { ok: true, value: JSON.parse(candidate) };
		} catch (error) {
			// Not JSON; the next candidate may be. The last reason goes into the error.
			last = error instanceof Error ? error.message : String(error);
		}
	}
	return { ok: false, error: `The reply has no JSON value${last ? ` (${last})` : ""}.` };
}

function fenced(text: string): string[] {
	return [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((match) => match[1]?.trim() ?? "");
}

/**
 * The first few outermost bracketed spans, each pass linear with a stack,
 * skipping brackets inside strings. An opener that never closes starts the
 * next pass after it, at most eight times. A scan from each opener cost the
 * square of the reply's length on Pi's main thread (review round 2, H-B).
 */
function balanced(text: string): string[] {
	const found: string[] = [];
	let from = 0;
	for (let pass = 0; pass < 8 && found.length === 0 && from < text.length; pass++) {
		const unclosed = spans(text, from, found);
		if (unclosed === undefined) break;
		from = unclosed + 1;
	}
	return found;
}

/** Adds the outermost spans from `from` to `found`; returns the first opener that never closed, if one. */
function spans(text: string, from: number, found: string[]): number | undefined {
	const opens: number[] = [];
	let quoted = false;
	for (let index = from; index < text.length && found.length < 8; index++) {
		const char = text[index];
		if (quoted) {
			if (char === "\\") index++;
			else if (char === '"') quoted = false;
		} else if (char === '"') quoted = opens.length > 0;
		else if (char === "{" || char === "[") opens.push(index);
		else if ((char === "}" || char === "]") && opens.length > 0) {
			const start = opens.pop() ?? index;
			if (opens.length === 0) found.push(text.slice(start, index + 1));
		}
	}
	return opens[0];
}

/** A reply longer than this is refused before any scan; no model writes that much in one reply. */
export const MAX_REPLY_CHARS = 4_000_000;

/** The checked value of a reply, or every way it missed the schema. */
export function checkSchema(text: string, schema: Schema): Extracted {
	if (text.length > MAX_REPLY_CHARS) return { ok: false, error: `The reply is longer than ${MAX_REPLY_CHARS} characters. Reply with only the JSON value.` };
	const extracted = extractJson(text);
	if (!extracted.ok) return extracted;
	const errors = validate(extracted.value, schema);
	return errors.length === 0 ? extracted : { ok: false, error: `The reply does not match the schema: ${errors.slice(0, 8).join("; ")}` };
}
