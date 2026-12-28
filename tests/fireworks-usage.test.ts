import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFireworksUsage, prepareFireworksUsage, PollIdentityUnavailable, PollRefused, type FetchLike, type RegistryLike } from "../lib/provider-limits.ts";
import { LIMIT_POLLERS, limitFamily } from "../lib/status-plus-limits.ts";
import { CYCLE_TOLERANCE_MS, DEFAULT_GUARD_CONFIG, usageReport, warningApplies } from "../lib/usage-guard-core.ts";

async function pollFireworksUsage(source: RegistryLike, fetcher: FetchLike) {
	return (await prepareFireworksUsage(source, fetcher))?.read();
}

const API = "https://api.fireworks.ai";
const USERS = API + "/v1/accounts/example/users";
const USAGE = USERS + "/seat/nexusPlanUsage";
const rollingWindow = { usedPercent: 91.25, startTime: "2030-02-04T10:00:00Z", endTime: "2030-02-04T15:00:00Z" };
const monthly = { usedPercent: 34, startTime: "2030-02-01T00:00:00Z", endTime: "2030-03-01T00:00:00Z" };
const body = { rollingWindow, monthly };
const registry = (value = "fixture") => ({
	getApiKeyForProvider: async (id: string) => id === "fireworks" ? value : undefined,
	getProvider: () => undefined,
});
const verified = (extra: Record<string, string> = {}) => new Response(null, { headers: {
	"x-fireworks-account-id": "example", "x-fireworks-developer-email": "Fixture", ...extra,
} });
const withId = () => verified({ "x-fireworks-user-id": "seat" });
const seat = { name: "accounts/example/users/seat", email: "fixture" };

test("Fireworks is a polled family; Nexus windows use the actual February cycle and the five-hour reset", async (t) => {
	assert.equal(limitFamily("fireworks"), "fireworks");
	assert.equal(limitFamily("fireworks-nexus"), undefined);
	t.mock.method(globalThis, "fetch", async (url: string) => url === USAGE ? Response.json(body) : withId());
	const poller = LIMIT_POLLERS.fireworks;
	assert.deepEqual(await poller.poll({ modelRegistry: registry() }), [
		{ label: "5h", key: "rolling", usedPct: 91.25, resetMs: Date.parse(rollingWindow.endTime), windowSeconds: 18_000, exhausted: false },
		{ label: "mo", key: "monthly", usedPct: 34, resetMs: Date.parse(monthly.endTime), windowSeconds: 28 * 86400, exhausted: false },
	]);
});

test("an inactive Nexus window is null, not a fabricated 0% reading; malformed fields cannot set a block", () => {
	const idle = parseFireworksUsage({ rollingWindow: null, monthly });
	assert.equal(idle?.windows.length, 1);
	assert.equal(idle?.windows[0].key, "monthly");
	for (const value of [undefined, null, [], {}, "bad", { rollingWindow: null }, { monthly: { usedPercent: "90" } }]) {
		assert.equal(parseFireworksUsage(value), undefined);
	}
	for (const usedPercent of [null, NaN, Infinity, -5, true, "22"]) {
		assert.deepEqual(parseFireworksUsage({ monthly, rollingWindow: { ...rollingWindow, usedPercent } }), idle);
	}
	const badTime = parseFireworksUsage({ rollingWindow: { usedPercent: 10, endTime: "invalid" } });
	assert.equal(badTime?.windows[0].pct, 10);
	assert.equal(badTime?.windows[0].resetsAtMs, undefined);
	const reversed = parseFireworksUsage({ monthly: { ...monthly, endTime: monthly.startTime, usedPercent: 100 } });
	assert.equal(reversed?.windows[0].exhausted, true);
	assert.equal(reversed?.windows[0].resetsAtMs, undefined);
	assert.equal(reversed?.windows[0].windowSeconds, undefined);
});

test("the plan meter can exceed 100%; active paid overage is not proof of a block", async (t) => {
	for (const active of [true, false]) {
		const response = { monthly: { ...monthly, usedPercent: 100.3 }, overageStatus: active ? "OVERAGE_STATUS_ACTIVE" : "OVERAGE_STATUS_DISABLED" };
		const mock = t.mock.method(globalThis, "fetch", async (url: string) => url === USAGE ? Response.json(response) : withId());
		const entries = await LIMIT_POLLERS.fireworks.poll({ modelRegistry: registry() });
		assert.ok(entries);
		assert.equal(entries[0].usedPct, 100);
		assert.equal(entries[0].exhausted, !active);
		const now = Date.parse(rollingWindow.startTime);
		const report = usageReport([["fireworks", { source: "poll", entries, atMs: now }]], { provider: "fireworks" }, DEFAULT_GUARD_CONFIG, undefined, now);
		assert.equal(report.action, active ? "near-limit" : "exhausted");
		assert.equal(report.limits[0].status, active ? "full-but-allowed" : "exhausted");
		mock.mock.restore();
	}
});

test("the verified developer selects only their own seat, including on later pages; a second poll reuses the identity", async () => {
	const calls: string[] = [];
	const fetcher: FetchLike = async (url, init) => {
		calls.push(url);
		assert.equal(new Headers(init?.headers).get("authorization"), "Bearer lookup-fixture");
		assert.equal(init?.redirect, "error");
		assert.ok(init?.signal);
		if (url === API + "/verifyApiKey") return verified();
		if (url === USAGE) return Response.json({ name: "private", ...body });
		const page = new URL(url);
		assert.equal(page.origin + page.pathname, USERS);
		assert.equal(page.searchParams.get("readMask"), "name,email");
		assert.ok(!url.toLowerCase().includes("fixture"));
		if (page.searchParams.get("pageToken") === "a+b") return Response.json({ users: [seat] });
		return Response.json({ users: [{ name: "accounts/example/users/other", email: "unrelated" }], nextPageToken: "a+b" });
	};
	const source = registry("lookup-fixture");
	for (let i = 0; i < 2; i++) assert.deepEqual(await pollFireworksUsage(source, fetcher), parseFireworksUsage(body));
	assert.equal(calls.length, 5);
	assert.deepEqual(calls.slice(-2), [USAGE, USAGE]);
});

test("an empty user header falls back to the verified developer", async () => {
	const fetcher: FetchLike = async url => {
		if (url === API + "/verifyApiKey") return verified({ "x-fireworks-user-id": "" });
		if (url === USAGE) return Response.json(body);
		assert.ok(url.startsWith(USERS + "?"));
		return Response.json({ users: [seat] });
	};
	assert.deepEqual(await pollFireworksUsage(registry(), fetcher), parseFireworksUsage(body));
});

test("account path segments are encoded on both requests, while resource names stay raw", async () => {
	const fetcher: FetchLike = async url => {
		if (url === API + "/verifyApiKey") return verified({ "x-fireworks-account-id": "test+group" });
		const prefix = API + "/v1/accounts/test%2Bgroup/users";
		if (url.startsWith(prefix + "?")) return Response.json({ users: [{ ...seat, name: "accounts/test+group/users/seat+one" }] });
		assert.equal(url, prefix + "/seat%2Bone/nexusPlanUsage");
		return Response.json(body);
	};
	assert.deepEqual(await pollFireworksUsage(registry(), fetcher), parseFireworksUsage(body));
});

test("a warning tolerates reset jitter within the same Nexus cycle only", () => {
	const resetMs = Date.parse(rollingWindow.endTime);
	const now = Date.parse(rollingWindow.startTime);
	const details = { key: "fireworks|rolling|90|" + resetMs, provider: "fireworks", reason: "band" };
	for (const drift of [-600001, -600000, -1000, -1, 0, 1, 1000, 600000, 600001]) {
		const entry = { key: "rolling", label: "5h", usedPct: 91, resetMs: resetMs + drift };
		const applies = warningApplies(details, { provider: "fireworks" }, now, { atMs: now, source: "poll", entries: [entry] });
		assert.equal(applies, Math.abs(drift) <= CYCLE_TOLERANCE_MS, String(drift));
	}
});

test("a missing key, a custom host or an unverifiable identity never selects a different user's plan", async (t) => {
	const unexpected = async (): Promise<Response> => assert.fail("unexpected request");
	assert.equal(await pollFireworksUsage(registry(""), unexpected), undefined);
	t.mock.method(globalThis, "fetch", unexpected);
	assert.equal(await LIMIT_POLLERS.fireworks.poll({ modelRegistry: registry(), model: { provider: "fireworks", baseUrl: "https://other.invalid" } }), undefined);
	const invalid: Record<string, string>[] = [{}, { "x-fireworks-account-id": ".." }, { "x-fireworks-user-id": "../escape" }];
	for (const headers of invalid) {
		await assert.rejects(pollFireworksUsage(registry(), async url => {
			if (url === API + "/verifyApiKey") return verified(headers);
			assert.equal(new URL(url).pathname, new URL(USERS).pathname);
			return Response.json({ users: [null, { ...seat, email: "unrelated" }, { ...seat, name: "accounts/other/users/seat" }] });
		}), PollIdentityUnavailable);
	}
});

test("each credential change invalidates the previous seat even across repeated rotations", async () => {
	let current = "";
	const source = { getApiKeyForProvider: async () => current };
	const fetcher: FetchLike = async url => {
		if (url === API + "/verifyApiKey") return verified({ "x-fireworks-user-id": current });
		assert.equal(url, USERS + "/" + current + "/nexusPlanUsage");
		return Response.json(body);
	};
	for (let bits = 0; bits < 32; bits++) {
		for (let i = 0; i < 5; i++) {
			current = (bits >> i) & 1 ? "first" : "second";
			assert.ok(await pollFireworksUsage(source, fetcher));
		}
	}
});

test("only a seat usage 404 is a confirmed empty plan, not a failed poll", async () => {
	const absent = () => new Response("private", { status: 404 });
	const result = await pollFireworksUsage(registry(), async url => url === USAGE ? absent() : withId());
	assert.deepEqual(result, { provider: "fireworks", windows: [] });
	await assert.rejects(pollFireworksUsage(registry(), async () => absent()), { message: "HTTP 404" });
});

test("verification, user lookup and usage all preserve 402 and 429 Retry-After without provider text", async () => {
	for (const status of [402, 429]) {
		for (const stage of [0, 1, 2]) {
			let step = 0;
			const fetcher: FetchLike = async () => {
				if (step++ === stage) return new Response("private", { status, headers: { "retry-after": "120" } });
				return step === 1 ? verified() : Response.json({ users: [seat] });
			};
			await assert.rejects(pollFireworksUsage(registry(), fetcher), error => error instanceof PollRefused
				&& error.status === status && error.retryAfterMs === 120_000 && error.message === "HTTP " + status);
		}
	}
});

test("a cached seat that moved gets exactly one new verification before a 404 counts as no plan", async () => {
	const source = registry();
	let checks = 0;
	const paths: string[] = [];
	const fetcher: FetchLike = async url => {
		if (url === API + "/verifyApiKey") return verified({ "x-fireworks-user-id": ++checks === 1 ? "previous" : "seat" });
		paths.push(url);
		return paths.length === 2 ? new Response(null, { status: 404 }) : Response.json(body);
	};
	await pollFireworksUsage(source, fetcher);
	assert.deepEqual(await pollFireworksUsage(source, fetcher), parseFireworksUsage(body));
	assert.equal(checks, 2);
	assert.deepEqual(paths, [USERS + "/previous/nexusPlanUsage", USERS + "/previous/nexusPlanUsage", USAGE]);
});
