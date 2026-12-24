/**
 * What the agent may ask of the index. SQLite opens the index read-only too
 * (query.ts); this check comes first because `prepare` compiles only the
 * first statement and drops the rest without a word, and because ATTACH and
 * load_extension reach other files, which a read-only connection allows.
 */

type Token = { readonly kind: "word" | "name" | "string" | "mark"; readonly text: string; readonly depth: number };

const CLOSER: Readonly<Record<string, string>> = { "'": "'", '"': '"', "`": "`", "[": "]" };
const WORD = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y;
/** After a WITH clause, these make the statement a write. REPLACE is also a function. */
const WRITES = new Set(["INSERT", "UPDATE", "DELETE", "REPLACE"]);

/** The end of a quoted part that starts at `from`; its quote doubled stands for itself. */
function quotedEnd(sql: string, from: number, closer: string): number {
	for (let at = sql.indexOf(closer, from + 1); at >= 0; at = sql.indexOf(closer, at + 2)) {
		if (closer === "]" || sql[at + 1] !== closer) return at + 1;
	}
	return -1;
}

/** The SQL's words, quoted names, strings and marks, without comments; or why it can't be read. */
function tokens(sql: string): Token[] | string {
	const found: Token[] = [];
	let depth = 0;
	for (let at = 0; at < sql.length;) {
		const two = sql.slice(at, at + 2), one = two.charAt(0), closer = CLOSER[one];
		if (two === "--") {
			const end = sql.indexOf("\n", at);
			at = end < 0 ? sql.length : end + 1;
		} else if (two === "/*") {
			const end = sql.indexOf("*/", at + 2);
			if (end < 0) return "A comment is not closed.";
			at = end + 2;
		} else if (closer) {
			const end = quotedEnd(sql, at, closer);
			if (end < 0) return `A quote (${one}) is not closed.`;
			found.push({ kind: one === "'" ? "string" : "name", text: sql.slice(at + 1, end - 1), depth });
			at = end;
		} else {
			WORD.lastIndex = at;
			const word = WORD.exec(sql)?.[0];
			if (word) found.push({ kind: "word", text: word, depth });
			else if (!/\s/.test(one)) {
				if (one === ")") depth--;
				found.push({ kind: "mark", text: one, depth });
				if (one === "(") depth++;
			}
			at += word?.length ?? 1;
		}
	}
	return found;
}

/** Why the agent may not run `sql`, or undefined when it is one SELECT or WITH statement. */
export function sqlProblem(sql: string): string | undefined {
	// SQLite stops at a NUL, so what follows would go unseen.
	if (sql.includes("\0")) return "The SQL holds a NUL character.";
	const all = tokens(sql);
	if (typeof all === "string") return all;
	const isEnd = (token: Token): boolean => token.kind === "mark" && token.text === ";";
	const end = all.findIndex(isEnd);
	const statement = end < 0 ? all : all.slice(0, end);
	const first = statement[0];
	if (!first) return "The SQL is empty.";
	const start = first.kind === "word" ? first.text.toUpperCase() : "";
	if (start !== "SELECT" && start !== "WITH") return "Only one SELECT (or WITH ... SELECT) statement is allowed. The index is read-only.";
	if (all.slice(statement.length).some((token) => !isEnd(token))) return "Only one statement is allowed in a call.";
	if (statement.some((token) => (token.kind === "word" || token.kind === "name") && token.text.toLowerCase() === "load_extension")) return "load_extension is not allowed.";
	const write = start === "WITH" ? statement.find((token, index) => token.kind === "word" && token.depth === 0 && WRITES.has(token.text.toUpperCase()) && statement[index + 1]?.text !== "(") : undefined;
	return write ? `${write.text.toUpperCase()} is not allowed. The index is read-only.` : undefined;
}

/**
 * Plain words as an FTS5 query: every word must match. Each is quoted, since a
 * bare `op01-host` or `foo.ts` is a syntax error in FTS5. A part in double
 * quotes stays one phrase, and a `*` at the end of a word asks for a prefix.
 * Undefined when no letter or digit is left.
 */
export function searchMatch(words: string): string | undefined {
	const terms = [...words.replaceAll("\0", " ").matchAll(/"([^"]*)"|[^\s"]+/g)].flatMap(([whole, phrase]) => {
		const text = phrase ?? whole.replace(/\*+$/, "");
		return /[\p{L}\p{N}]/u.test(text) ? [`"${text}"${phrase === undefined && whole.endsWith("*") ? "*" : ""}`] : [];
	});
	return terms.length > 0 ? terms.join(" ") : undefined;
}
