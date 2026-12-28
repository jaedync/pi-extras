/** A subagent without the user's logins fetches only GitHub repositories and gists that anyone can see: the web tools can use the user's own login. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, parseUrl } from "../lib/link-context/url.ts";
import { publicRepos } from "../lib/subagents/public-repos.ts";

const TOOLS = ["pull_link", "fetch_content", "web_fetch"];

/** GitHub as someone without a login sees it. */
function github(status: (repo: string) => number | Error) {
	const asked: string[] = [];
	const check = publicRepos(async (url) => {
		asked.push(url);
		const answer = status(url);
		if (answer instanceof Error) throw answer;
		return answer;
	});
	return { asked, why: (tool: string, input: unknown) => check(tool, input) };
}

test("a repository that GitHub shows to anyone is fetched, one that it does not show is refused", async () => {
	const { why, asked } = github((url) => (url.endsWith("/me/secret") ? 404 : 200));
	for (const url of ["https://github.com/earendil/pi", "https://www.github.com/earendil/pi/blob/main/a.ts", "https://github.com/earendil/pi.git"]) assert.equal(await why("fetch_content", { url }), undefined, url);
	assert.deepEqual(asked, ["https://github.com/earendil/pi"], "one look for each repository");
	for (const url of ["https://github.com/me/secret", "https://github.com/me/secret/tree/main/src", "https://GitHub.com/me/%73ecret", "http://github.com/me/secret.git"]) assert.match(await why("fetch_content", { url }) ?? "", /me\/secret[^]*private|does not exist/, url);
	assert.match(await why("fetch_content", { urls: ["https://example.com", "https://github.com/me/secret"] }) ?? "", /me\/secret/);
	assert.match(await why("fetch_content", { urls: "https://github.com/me/secret" }) ?? "", /me\/secret/);
	assert.match(await why("fetch_content", { urls: '["https://github.com/me/secret"]' }) ?? "", /me\/secret/);
	assert.match(await why("pull_link", { url: "https://github.com/me/secret/issues/1" }) ?? "", /me\/secret/);
});

test("an address counts in every form that a tool takes it in", async () => {
	const { why } = github(() => 404);
	const forms = ["github.com/me/secret", "github.com/me/secret/blob/main/a.ts", "<https://github.com/me/secret>", " https://github.com/me/secret ", "https://x@github.com/me/secret", "HTTPS://WWW.GITHUB.COM:443//me//secret",
		// The same host for a resolver: a closing dot, full-width letters, an ideographic full stop.
		"https://github.com./me/secret", "https://www.github.com./me/secret", "https://GITHUB.COM./me/secret", "https://\uFF27ithub.com/me/secret", "https://github\u3002com/me/secret", "https://git%68ub.com/me/secret",
		"https://github.com/me/%2573ecret", "https://github.com/m%65/secret/blob/main/a%20b.ts", "git+https://GitHub.com./me/secret.git"];
	for (const url of forms) for (const tool of TOOLS) assert.match(await why(tool, { url }) ?? "", /me\/secret is private/, `${tool} ${url}`);
});

test("GitHub's hosts for file text, archives and the API name a repository too", async () => {
	const { why, asked } = github((url) => (url.endsWith("/me/secret") ? 404 : 200));
	for (const url of ["https://api.github.com/repos/me/secret", "https://api.github.com/repos/me/secret/contents/a.ts?ref=main", "https://api.github.com./Repos/me/secret", "https://raw.githubusercontent.com/me/secret/main/a.ts", "https://raw.githubusercontent.com./me/secret/main/a.ts?token=x", "https://codeload.github.com/me/secret/zip/main"])
		for (const tool of TOOLS) assert.match(await why(tool, { url }) ?? "", /github\.com\/me\/secret is private/, `${tool} ${url}`);
	assert.deepEqual(asked, ["https://github.com/me/secret"], "one look for all of them");
	assert.equal(await why("fetch_content", { url: "https://raw.githubusercontent.com/earendil/pi/main/README.md" }), undefined);
	assert.equal(await why("fetch_content", { url: "https://api.github.com/repos/earendil/pi" }), undefined);
});

test("an API address that needs a login, or names its repository by number, is refused; the open parts pass", async () => {
	const { why, asked } = github(() => 200);
	for (const path of ["repositories/123", "repositories/123/contents/a", "user", "user/repos", "notifications", "issues", "graphql", "networks/me/secret/events", "repos", "repos/me", "gists", "gists/starred", "%75ser/repos"]) assert.match(await why("web_fetch", { url: `https://api.github.com/${path}` }) ?? "", /does not say plainly/, path);
	for (const path of ["", "users/earendil", "orgs/earendil/repos", "search/repositories?q=pi", "rate_limit", "gists/public"]) assert.equal(await why("web_fetch", { url: `https://api.github.com/${path}` }), undefined, path);
	assert.deepEqual(asked, []);
});

test("a gist is looked up as someone without a login", async () => {
	const id = "0123456789abcdef0123456789abcdef";
	const { why, asked } = github(() => 404);
	for (const url of [`https://gist.github.com/me/${id}`, `https://gist.github.com/${id}`, `https://gist.github.com/${id}.git`, `https://gist.github.com/${id}/raw`, `https://gist.github.com./me/${id}/raw/a.txt`, `https://gist.githubusercontent.com/me/${id}/raw/a.txt`, `https://api.github.com/gists/${id}`, `gist.github.com/me/${id}#file-a`, `https://gist.github.com/me/${id}/${"a1".repeat(20)}`])
		for (const tool of TOOLS) assert.match(await why(tool, { url }) ?? "", new RegExp(`gist\\.github\\.com/${id} is private`), `${tool} ${url}`);
	assert.deepEqual(asked, [`https://gist.github.com/${id}`]);
	assert.match(await why("pull_link", { url: "https://gist.github.com/me/not-an-id" }) ?? "", /does not say plainly/);
	for (const path of [`me/${id}/raw/0123456789abcdef01234567`, `me%2F${id}/x`, `me%2F${id}`, `x/me%2F${id}`]) assert.match(await why("pull_link", { url: `https://gist.github.com/${path}` }) ?? "", /does not say plainly/, path);
	assert.equal(await why("pull_link", { url: "https://gist.github.com/me-myself" }), undefined, "a person's page");
	assert.equal(await github(() => 200).why("pull_link", { url: `https://gist.github.com/me/${id}` }), undefined);
});

test("a GitHub address that hides its repository is refused, and nothing is asked", async () => {
	// Even where GitHub would answer 200, as its home page does.
	const { why, asked } = github(() => 200);
	const forms = ["https://github.com/caf%E9/menu", "https://github.com/me%2Fsecret/x", "https://github.com/me%2fsecret", "https://github.com/x/me%252Fsecret", "https://github.com/me%5Csecret/x", "https://github.com/a b/c",
		"https://github.com/me/..", "https://github.com/me/%2e%2e", "https://github.com/%2e%2e/%2E%2E", "https://github.com/%252e%252e/%252e%252e", "https://github.com/x/...git", "https://github.com/x/..git", "https://github.com/me/.%2e", "https://github.com/%25252e%25252e/x",
		"https://github.com/earendil/pi/../../me/secret", "https://github.com/earendil/pi/%2e%2e/%2e%2e/me/secret", "https://github.com/earendil/pi/%252e%252e/%252e%252e/me/secret", "https://github.com/earendil/pi/blob/main/..%2F..%2F..%2F..%2Fme%2Fsecret", "https://github.com/earendil/pi/blob/main/..%5C..%5Cme", "https://github.com/earendil/pi/tree/%2e%2e%2fmain",
		"https://github.com\\me\\secret", "https://github.com/me%00/secret", "https://github.com:me/secret", "https://raw.githubusercontent.com/me%2Fsecret/main/a.ts", "https://www.gist.github.com/abc/deadbeef", `https://github.com/${"%25".repeat(1)}${"25".repeat(40)}2e/x`];
	for (const url of forms) for (const tool of TOOLS) assert.match(await why(tool, { url }) ?? "", /does not say plainly/, `${tool} ${url}`);
	assert.deepEqual(asked, []);
});

test("dots and encoded letters in a plain address stay good", async () => {
	const { why, asked } = github(() => 200);
	for (const url of ["https://github.com/o/r/compare/v1...v2", "https://github.com/o/r/compare/a..b", "https://github.com/o/r/tree/feature%2Fx", "https://github.com/o/r/blob/main/caf%C3%A9/%E9.md", "https://github.com/o/r/blob/main/.github/a%20b.yml", "https://github.com/o/r?tab=readme#..", "https://github.com/o/r/search?q=../x"]) assert.equal(await why("fetch_content", { url }), undefined, url);
	assert.deepEqual(asked, ["https://github.com/o/r"]);
	assert.equal(await why("fetch_content", { url: "https://github.com/o/.github" }), undefined);
	assert.equal(asked.at(-1), "https://github.com/o/.github");
});

/** Numbers from 0 to 1, the same ones for the same seed. */
function numbers(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		const mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		const again = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((again ^ (again >>> 14)) >>> 0) / 2 ** 32;
	};
}

test("whatever Pull Link would read from GitHub's API was looked up by that name, or refused", async () => {
	const next = numbers(20261228);
	const pick = (all: readonly string[]): string => all[Math.floor(next() * all.length)] ?? "";
	const schemes = ["https://", "http://", "", "HTTPS:", "https:\\\\", " <https://", "ht\ntps://"];
	const hosts = ["github.com", "www.github.com", "GitHub.com.", "gist.github.com", "www.gist.github.com", "git%68ub.com", "github\u3002com", "x@github.com:443"];
	const parts = ["me", "s%65cret", "%2573ecret", "secret", "..", ".", "%2e%2e", "%252e%252e", "%2f", "%5C", "\\", "/", ".git", "..git", "blob", "main", "issues", "5", "deadbeef0123", "raw", "?", "#", "%00", "\t", " ", "%", "%E9", ">"];
	let read = 0;
	for (let round = 0; round < 20_000; round++) {
		const path = Array.from({ length: 1 + Math.floor(next() * 7) }, () => (next() < 0.7 ? "/" : "") + pick(parts)).join("");
		const url = `${pick(schemes)}${pick(hosts)}/${path}`;
		let target: ReturnType<typeof classify>;
		// An address that Pull Link refuses is not read at all.
		try { target = classify(parseUrl(url)); } catch { continue; }
		const page = target.kind === "gist" ? `gist.github.com/${target.id}` : target.kind === "github" && [target.owner, target.repo].every((name) => /^[\w.-]+$/.test(name) && !/^\.\.?$/.test(name)) ? `github.com/${target.owner}/${target.repo}` : undefined;
		if (page === undefined) continue;
		read++;
		const { why, asked } = github(() => 200);
		if (await why("pull_link", { url }) === undefined) assert.deepEqual(asked, [`https://${page}`], JSON.stringify(url));
	}
	assert.ok(read > 1_000, `${read} addresses that Pull Link reads`);
});

test("other tools, other hosts, and pages of GitHub that are no repository ask nothing", async () => {
	const { why, asked } = github(() => 404);
	for (const [tool, input] of [["read", { path: "github.com/me/secret" }], ["fetch_content", { url: "https://example.com/me/secret" }], ["fetch_content", { url: "https://example.com/caf%E9/../menu" }], ["fetch_content", { url: "https://github.com.evil.example/me/secret" }], ["fetch_content", { url: "https://docs.github.com/en/rest" }],
		["fetch_content", { url: "https://github.com/me" }], ["fetch_content", { url: "https://github.com" }], ["fetch_content", { url: "not a url" }], ["fetch_content", {}], ["fetch_content", undefined]] as const) assert.equal(await why(tool, input), undefined, JSON.stringify(input));
	assert.deepEqual(asked, []);
});

test("when GitHub can't say, the call fails with the reason, and the next one asks again", async () => {
	let answer: number | Error = 429;
	const { why, asked } = github(() => answer);
	assert.match(await why("fetch_content", { url: "https://github.com/a/b" }) ?? "", /could not check[^]*429[^]*again/i);
	answer = new Error("no network");
	assert.match(await why("fetch_content", { url: "https://github.com/a/b" }) ?? "", /no network/);
	answer = 200;
	assert.equal(await why("fetch_content", { url: "https://github.com/a/b" }), undefined);
	assert.equal(asked.length, 3);
});
