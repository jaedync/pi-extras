/**
 * Removes text that looks like a credential before it reaches a log or a
 * state file: URL passwords, auth headers, `name=value` secrets, private key
 * blocks, well-known token shapes, and the values of secret-named environment
 * variables. Each removed part becomes `***`. The patterns are shapes, not a
 * proof: a credential with no known shape and no secret-like name can pass.
 */

const SECRET_PATTERNS: readonly [RegExp, string][] = [
	// A private key block, all of it.
	[/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "***"],
	// user:password@ or token@ in a URL.
	[/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@"],
	[/(_auth(?:Token)?\s*=\s*)\S+/gi, "$1***"],
	[/(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]+/g, "$1***"],
	// "token <value>" only for a long value, so "unexpected token in JSON" stays readable.
	[/(\btoken\s+)[A-Za-z0-9._~+/=-]{16,}/gi, "$1***"],
	// API_KEY=..., password: ..., client_secret="...": the name says it is a secret.
	[/(\b[A-Za-z0-9_]*(?:api[_-]?key|secret|passw(?:or)?d|access[_-]?key|private[_-]?key)[A-Za-z0-9_]*["']?\s*[:=]\s*)["']?[^\s"',;]{6,}["']?/gi, "$1***"],
	// Well-known token shapes: GitHub, GitLab, npm, Slack, OpenAI and Anthropic keys, AWS, Hugging Face, Google, JWT.
	[/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|hf_[A-Za-z0-9]{30,}|AIza[0-9A-Za-z_-]{35})\b/g, "***"],
	[/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "***"],
];

/** Environment variable names whose values are secrets. */
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|AUTH/i;
/** Shorter values are too likely to be ordinary words. */
const MIN_ENV_SECRET = 8;

/** The text with each credential-like part replaced by `***`, and how many parts were replaced. */
export function redactSecrets(text: string, env: Readonly<Record<string, string | undefined>> = {}): { text: string; count: number } {
	let count = 0;
	let out = text;
	const values = Object.entries(env)
		.filter(([name, value]) => SECRET_NAME.test(name) && typeof value === "string" && value.length >= MIN_ENV_SECRET)
		.map(([, value]) => value as string)
		// The longest first, so a value that holds another is replaced whole.
		.sort((a, b) => b.length - a.length);
	for (const value of values) {
		const parts = out.split(value);
		if (parts.length > 1) {
			count += parts.length - 1;
			out = parts.join("***");
		}
	}
	for (const [pattern, replacement] of SECRET_PATTERNS) {
		out = out.replace(pattern, (...match: unknown[]) => {
			count++;
			const groups = match.slice(1, -2);
			return replacement.replace(/\$(\d)/g, (_, n: string) => String(groups[Number(n) - 1] ?? ""));
		});
	}
	return { text: out, count };
}
