/**
 * Reads a JavaScript object literal as data, never as code: strings, numbers,
 * true, false, null, arrays and objects with plain keys, with comments and
 * trailing commas. The swarm script's meta block is model text read before
 * the approval card, so nothing in it may run (review H1: a tagged template
 * ran code on the main thread when the block was evaluated).
 */

export type LiteralResult = { ok: true; value: unknown } | { ok: false; error: string };

const MAX_DEPTH = 16;
const ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0", "'": "'", '"': '"', "\\": "\\" };
const IDENT = /[A-Za-z_$][\w$]*/y;
const NUMBER = /-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;

class Reader {
	at = 0;
	readonly text: string;

	constructor(text: string) {
		this.text = text;
	}

	fail(what: string): never {
		throw new SyntaxError(`${what} at character ${this.at + 1}`);
	}

	/** Skips spaces and comments; returns the next character. */
	peek(): string {
		for (;;) {
			while (/\s/.test(this.text[this.at] ?? "")) this.at++;
			if (this.text.startsWith("//", this.at)) this.at = this.lineEnd();
			else if (this.text.startsWith("/*", this.at)) {
				const end = this.text.indexOf("*/", this.at + 2);
				if (end < 0) this.fail("an unclosed comment");
				this.at = end + 2;
			} else return this.text[this.at] ?? "";
		}
	}

	private lineEnd(): number {
		const end = this.text.indexOf("\n", this.at);
		return end < 0 ? this.text.length : end;
	}

	sticky(pattern: RegExp): string | undefined {
		pattern.lastIndex = this.at;
		const match = pattern.exec(this.text);
		if (!match) return undefined;
		this.at += match[0].length;
		return match[0];
	}

	value(depth: number): unknown {
		if (depth > MAX_DEPTH) this.fail("nesting deeper than 16 levels");
		const char = this.peek();
		if (char === "{") return this.object(depth);
		if (char === "[") return this.array(depth);
		if (char === '"' || char === "'") return this.string();
		const number = this.sticky(NUMBER);
		if (number !== undefined) return Number(number);
		const word = this.sticky(IDENT);
		if (word === "true") return true;
		if (word === "false") return false;
		if (word === "null") return null;
		return this.fail(word ? `the name ${word}, which is code, not a value` : `${char ? `"${char}"` : "the end"}, where a value must be`);
	}

	private list(close: string, item: () => void): void {
		this.at++;
		for (;;) {
			if (this.peek() === close) { this.at++; return; }
			item();
			const next = this.peek();
			if (next === ",") this.at++;
			else if (next !== close) this.fail(`"${next || "the end"}", where "," or "${close}" must be`);
		}
	}

	private array(depth: number): unknown[] {
		const items: unknown[] = [];
		this.list("]", () => items.push(this.value(depth + 1)));
		return items;
	}

	private object(depth: number): Record<string, unknown> {
		const entries: Array<[string, unknown]> = [];
		this.list("}", () => {
			const char = this.peek();
			const key = char === '"' || char === "'" ? this.string() : this.sticky(IDENT) ?? this.fail(`"${char || "the end"}", where a plain key must be`);
			if (this.peek() !== ":") this.fail(`a key without ": value"`);
			this.at++;
			entries.push([key, this.value(depth + 1)]);
		});
		// fromEntries makes own properties, so a "__proto__" key is data too.
		return Object.fromEntries(entries);
	}

	private string(): string {
		const quote = this.text[this.at];
		let out = "";
		for (this.at++; this.at < this.text.length; this.at++) {
			const char = this.text[this.at] ?? "";
			if (char === quote) { this.at++; return out; }
			if (char === "\n") break;
			if (char !== "\\") { out += char; continue; }
			out += this.escape();
		}
		return this.fail("a string that does not close on its line");
	}

	private escape(): string {
		const next = this.text[++this.at] ?? "";
		const simple = ESCAPES[next];
		if (simple !== undefined) return simple;
		const hex = next === "u" ? /^u\{([0-9a-fA-F]{1,6})\}|^u([0-9a-fA-F]{4})/.exec(this.text.slice(this.at)) : next === "x" ? /^x([0-9a-fA-F]{2})/.exec(this.text.slice(this.at)) : null;
		if (!hex) return this.fail(`the escape \\${next}`);
		this.at += hex[0].length - 1;
		const code = Number.parseInt(hex[1] ?? hex[2] ?? "", 16);
		return code <= 0x10ffff ? String.fromCodePoint(code) : this.fail("a code point above U+10FFFF");
	}
}

/** `text` as data, when it is one literal value and nothing else. */
export function parseLiteral(text: string): LiteralResult {
	const reader = new Reader(text);
	try {
		const value = reader.value(0);
		if (reader.peek() !== "") reader.fail("more text after the value");
		return { ok: true, value };
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		return { ok: false, error: error.message };
	}
}
