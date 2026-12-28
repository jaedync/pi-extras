/** The GitHub adapter sends the user's token, except for a call that is marked to go without the user's logins. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { pullGist, pullGithub } from "../lib/link-context/adapters/github.ts";
import { parseConfig } from "../lib/link-context/config.ts";
import type { AdapterContext } from "../lib/link-context/types.ts";
import { withoutLogins } from "../lib/subagents/without-logins.ts";

const TOKEN = "canary-token";

function recorder(): { context: AdapterContext; logins: (string | null)[] } {
	const logins: (string | null)[] = [];
	const fetcher = (async (url: string, init: RequestInit) => {
		logins.push(new Headers(init.headers).get("authorization"));
		return Response.json({ title: "T", state: "open", files: url.includes("/gists/") ? {} : [] });
	}) as unknown as typeof fetch;
	return { logins, context: { fetcher, config: parseConfig({}), options: { comments: 0, transcript: false, frames: 0, images: false }, progress: () => undefined } };
}

async function withToken(name: "GITHUB_TOKEN" | "GH_TOKEN", run: () => Promise<void>): Promise<void> {
	const saved = { GITHUB_TOKEN: process.env.GITHUB_TOKEN, GH_TOKEN: process.env.GH_TOKEN };
	delete process.env.GITHUB_TOKEN; delete process.env.GH_TOKEN;
	process.env[name] = TOKEN;
	try { await run(); } finally {
		for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
	}
}

test("no request of a call without the user's logins has the token, and the calls beside it keep it", async () => {
	for (const name of ["GITHUB_TOKEN", "GH_TOKEN"] as const) await withToken(name, async () => {
		const [open, closed] = [recorder(), recorder()];
		const reads = (context: AdapterContext) => Promise.all([pullGithub("o", "r", ["issues", "5"], context), pullGithub("o", "r", [], context), pullGithub("o", "r", ["commit", "abcdef1"], context), pullGist("abcdef0123", context)]);
		await Promise.all([reads(open.context), withoutLogins(() => reads(closed.context)), reads(open.context)]);
		assert.deepEqual([...new Set(open.logins)], [`Bearer ${TOKEN}`]);
		assert.ok(closed.logins.length >= 5);
		assert.deepEqual([...new Set(closed.logins)], [null], name);
	});
});
