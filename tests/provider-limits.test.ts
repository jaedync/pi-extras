import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	chatgptLogin,
	parseOpenCodeGoUsage,
	usageWindowLabel,
	pollOpenCodeGoUsage,
} from "../lib/provider-limits.ts";
import { PollRefused, pollOpenRouterCredits } from "../lib/status-plus-limits.ts";

const made: string[] = [];
/** A temp folder that the closing hook removes, so a full run leaves nothing behind. */
function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	made.push(dir);
	return dir;
}
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

const goBody = {
	usage: {
		rolling: { percent: 100, status: "rate-limited", resetsAt: "2033-05-18T03:33:20Z" },
		weekly: { percent: 3, resetsAt: "2033-05-24T03:33:20Z" },
		monthly: { percent: "n/a" },
	},
};

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

test("window labels follow duration, not the primary or secondary slot", () => {
	assert.equal(usageWindowLabel({ key: "primary", pct: 11, windowSeconds: 604800 }), "Weekly limit");
	assert.equal(usageWindowLabel({ key: "secondary", pct: 11, windowSeconds: 18000 }), "5-hour limit");
	assert.equal(usageWindowLabel({ key: "primary", pct: 11, windowSeconds: 86400 }), "1-day limit");
	assert.equal(usageWindowLabel({ key: "rolling", pct: 11, windowSeconds: 1800 }), "30-minute limit");
	assert.equal(usageWindowLabel({ key: "monthly", pct: 11, windowSeconds: 2592000 }), "Monthly limit");
	for (const windowSeconds of [undefined, 0, -1, NaN, Infinity]) {
		assert.equal(usageWindowLabel({ key: "primary", pct: 11, windowSeconds }), "Primary limit");
	}
	assert.equal(usageWindowLabel({ key: "secondary", pct: 11 }), "Secondary limit");
});

test("parseOpenCodeGoUsage marks exhausted windows and skips non-numeric ones", () => {
	assert.deepEqual(parseOpenCodeGoUsage(goBody), {
		provider: "opencode-go",
		windows: [
			{ key: "rolling", pct: 100, windowSeconds: 18000, resetsAtMs: Date.parse("2033-05-18T03:33:20Z"), exhausted: true },
			{ key: "weekly", pct: 3, windowSeconds: 604800, resetsAtMs: Date.parse("2033-05-24T03:33:20Z"), exhausted: false },
		],
	});
	assert.equal(parseOpenCodeGoUsage({ usage: {} }), undefined);
});

test("pollOpenCodeGoUsage needs a registry api key", async () => {
	const fetchOk = async () => jsonResponse(goBody);
	assert.equal(await pollOpenCodeGoUsage({ async getApiKeyForProvider() { return undefined; } }, fetchOk), undefined);
	const usage = await pollOpenCodeGoUsage({ async getApiKeyForProvider() { return "go-key"; } }, fetchOk);
	assert.equal(usage?.windows.length, 2);
	assert.equal(usage?.windows[0].exhausted, true);
});

test("every usage poller passes the provider's Retry-After on", async () => {
	const tooMany = async () => new Response("{}", { status: 429, headers: { "retry-after": "120" } });
	const refused = (error: unknown) => error instanceof PollRefused && error.status === 429 && error.retryAfterMs === 120_000;
	const registry = { async getApiKeyForProvider() { return "test-key"; } };
	await assert.rejects(pollOpenCodeGoUsage(registry, tooMany), refused);
	const original = globalThis.fetch;
	globalThis.fetch = tooMany;
	try {
		await assert.rejects(pollOpenRouterCredits({ modelRegistry: { ...registry, getProvider: () => undefined } }), refused);
	} finally {
		globalThis.fetch = original;
	}
});

test("chatgptLogin is true only for an OAuth openai credential, not an API key", () => {
	const dir = tempDir("status-plus-");
	const authFile = join(dir, "auth.json");
	writeFileSync(authFile, JSON.stringify({ openai: { type: "oauth", access: "x" } }));
	assert.equal(chatgptLogin(authFile), true);
	writeFileSync(authFile, JSON.stringify({ openai: { type: "api_key", key: "sk" } }));
	assert.equal(chatgptLogin(authFile), false);
	assert.equal(chatgptLogin(join(dir, "missing.json")), false);
});
