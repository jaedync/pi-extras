/** A swarm worker with the web fetches only GitHub repositories that anyone can see: the web tool clones with the user's own login. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { publicRepos } from "../lib/subagents/public-repos.ts";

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
	assert.match(await why("pull_link", { url: "https://github.com/me/secret/issues/1" }) ?? "", /me\/secret/);
});

test("an address counts in every form that a tool takes it in", async () => {
	const { why } = github(() => 404);
	for (const url of ["github.com/me/secret", "github.com/me/secret/blob/main/a.ts", "<https://github.com/me/secret>", " https://github.com/me/secret ", "https://x@github.com/me/secret", "HTTPS://WWW.GITHUB.COM:443//me//secret"])
		for (const tool of ["pull_link", "fetch_content"]) assert.match(await why(tool, { url }) ?? "", /me\/secret/, `${tool} ${url}`);
});

test("an address that no one can decode is no repository, and not an error", async () => {
	const { why, asked } = github(() => 404);
	for (const url of ["https://example.com/caf%E9/menu", "https://github.com/caf%E9/menu", "https://github.com/me%2Fsecret/x", "https://github.com/a b/c", "https://github.com/me/.."]) assert.equal(await why("fetch_content", { url }), undefined, url);
	assert.deepEqual(asked, []);
});

test("other tools, other hosts, and pages of GitHub that are no repository ask nothing", async () => {
	const { why, asked } = github(() => 404);
	for (const [tool, input] of [["read", { path: "github.com/me/secret" }], ["fetch_content", { url: "https://example.com/me/secret" }], ["fetch_content", { url: "https://github.com/me" }], ["fetch_content", { url: "not a url" }], ["fetch_content", {}], ["fetch_content", undefined]] as const) assert.equal(await why(tool, input), undefined, JSON.stringify(input));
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
