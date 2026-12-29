/**
 * The background requests of usage limits and dollar figures: one with a key
 * follows no redirect, and none reads an answer without an end into memory.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { type FetchLike, pollOpenCodeGoUsage, prepareFireworksUsage } from "../lib/provider-limits.ts";
import { pollAnthropicUsage, pollOpenRouterCredits } from "../lib/status-plus-limits.ts";
import { createGoCatalogSource } from "../lib/usage-dollars/opencode-go-catalog.ts";
import { fetchOpenRouterKey, fetchTokenfold } from "../lib/usage-dollars/sources.ts";

const NOW = Date.UTC(2026, 11, 28, 12);
const registry = { getApiKeyForProvider: async () => "synthetic", getProvider: () => undefined };
const proxied = { model: { provider: "anthropic", baseUrl: "http://127.0.0.1:3456" }, modelRegistry: registry };

const GO_USAGE = { usage: { rolling: { percent: 12 } } };
const QUOTA = { buckets: [{ type: "five_hour", status: "allowed", utilization: 0.4, resetsAt: NOW + 3_600_000, observedAt: NOW }] };
const CREDITS = { data: { total_credits: 10, total_usage: 4 } };
const CATALOG = { data: [{ id: "model-a", go: { monthly_usage: { go: 15 } } }] };
const NEXUS = { rollingWindow: { usedPercent: 5 } };
const SEAT = { "x-fireworks-account-id": "example", "x-fireworks-user-id": "seat" };

/** 16 MiB of spaces, then `body`: valid JSON that no real answer is as long as. */
const CHUNK_BYTES = 64 * 1024;
const CHUNKS = 256;
function padded(body: unknown) {
	const count = { chunks: 0 };
	const response = () => new Response(new ReadableStream<Uint8Array>({
		pull(controller) {
			if (count.chunks++ < CHUNKS) return controller.enqueue(new Uint8Array(CHUNK_BYTES).fill(0x20));
			controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
			controller.close();
		},
	}));
	return { count, response };
}

function catalogSource(t: TestContext, fetch: FetchLike) {
	const dir = mkdtempSync(join(tmpdir(), "response-limits-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return createGoCatalogSource({ file: join(dir, "models.json"), fetch });
}

/** A server that sends `/from` on to `/to`, which answers with `body`; the paths it was asked for. */
async function redirecting(t: TestContext, body: unknown) {
	const paths: string[] = [];
	const server = createServer((request, response) => {
		paths.push(request.url ?? "");
		if (request.url === "/from") response.writeHead(302, { location: "/to" }).end();
		else response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	t.after(() => { server.closeAllConnections(); server.close(); });
	const { port } = server.address() as AddressInfo;
	const fetcher: FetchLike = (_url, init) => fetch(`http://127.0.0.1:${port}/from`, init);
	return { paths, fetcher };
}

test("OpenCode Go usage: a redirect gets no second request with the key", async (t) => {
	const { paths, fetcher } = await redirecting(t, GO_USAGE);
	await assert.rejects(pollOpenCodeGoUsage(registry, fetcher));
	assert.deepEqual(paths, ["/from"]);
});

test("Anthropic proxy quota: a redirect is refused", async (t) => {
	const { paths, fetcher } = await redirecting(t, QUOTA);
	await assert.rejects(pollAnthropicUsage(proxied, fetcher));
	assert.deepEqual(paths, ["/from"]);
});

test("OpenRouter credits: a redirect gets no second request with the key", async (t) => {
	const { paths, fetcher } = await redirecting(t, CREDITS);
	const real = globalThis.fetch;
	t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => url.startsWith("http://127.0.0.1") ? real(url, init) : fetcher(url, init));
	await assert.rejects(pollOpenRouterCredits({ modelRegistry: registry }));
	assert.deepEqual(paths, ["/from"]);
});

test("OpenCode Go's model list: a redirect is a failed fetch", async (t) => {
	const { paths, fetcher } = await redirecting(t, CATALOG);
	const loaded = await catalogSource(t, fetcher).load(NOW);
	assert.equal(loaded.catalog, undefined);
	assert.match(loaded.error ?? "", /request failed/);
	assert.deepEqual(paths, ["/from"]);
});

const tooLarge = /larger than \d+ bytes/;
const polls: ReadonlyArray<{ name: string; body: unknown; poll: (fetcher: FetchLike) => Promise<unknown> }> = [
	{ name: "OpenCode Go usage", body: GO_USAGE, poll: (fetcher) => pollOpenCodeGoUsage(registry, fetcher) },
	{ name: "Anthropic proxy quota", body: QUOTA, poll: (fetcher) => pollAnthropicUsage(proxied, fetcher) },
	{
		name: "Fireworks usage", body: NEXUS,
		poll: async (fetcher) => (await prepareFireworksUsage(registry, async (url, init) => url.endsWith("/verifyApiKey") ? new Response(null, { headers: SEAT }) : fetcher(url, init)))?.read(),
	},
	{
		name: "Fireworks user list", body: { users: [] },
		poll: async (fetcher) => (await prepareFireworksUsage(registry, async (url, init) => url.endsWith("/verifyApiKey")
			? new Response(null, { headers: { "x-fireworks-account-id": "example", "x-fireworks-developer-email": "fixture" } }) : fetcher(url, init)))?.read(),
	},
];

for (const { name, body, poll } of polls) {
	test(`${name}: an answer past the byte limit is refused before it is all read`, async () => {
		const { count, response } = padded(body);
		await assert.rejects(poll(async () => response()), tooLarge);
		assert.ok(count.chunks < CHUNKS, `read ${count.chunks} of ${CHUNKS} chunks`);
	});
}

test("Fireworks usage from a known seat has the byte limit too", async () => {
	let answer = () => Response.json(NEXUS);
	const source = { ...registry };
	const read = async () => (await prepareFireworksUsage(source, async (url) => url.endsWith("/verifyApiKey") ? new Response(null, { headers: SEAT }) : answer()))?.read();
	assert.equal((await read())?.windows.length, 1);
	const { count, response } = padded(NEXUS);
	answer = response;
	await assert.rejects(read(), tooLarge);
	assert.ok(count.chunks < CHUNKS);
});

test("OpenRouter credits: an answer past the byte limit is refused before it is all read", async (t) => {
	const { count, response } = padded(CREDITS);
	t.mock.method(globalThis, "fetch", async () => response());
	await assert.rejects(pollOpenRouterCredits({ modelRegistry: registry }), tooLarge);
	assert.ok(count.chunks < CHUNKS);
});

test("the dollar sources report an answer past the byte limit and do not use it", async (t) => {
	const list = padded(CATALOG);
	const loaded = await catalogSource(t, async () => list.response()).load(NOW);
	assert.equal(loaded.catalog, undefined);
	assert.match(loaded.error ?? "", tooLarge);
	const spend = padded({ cost_today_usd: 3 });
	assert.deepEqual(await fetchTokenfold({ url: "https://t.example", keyFile: "/k" }, "synthetic", NOW, async () => spend.response()), { error: "Tokenfold sent a response this version cannot read." });
	const key = padded({ data: { usage_daily: 3 } });
	assert.equal(await fetchOpenRouterKey("synthetic", async () => key.response()), undefined);
	for (const { count } of [list, spend, key]) assert.ok(count.chunks < CHUNKS, `read ${count.chunks} of ${CHUNKS} chunks`);
});
