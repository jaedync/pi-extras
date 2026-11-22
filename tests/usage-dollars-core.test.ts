import { test } from "node:test";
import assert from "node:assert/strict";
import type { LimitEntry } from "../lib/status-plus-logic.ts";
import {
	MIN_PCT_FOR_IMPLIED,
	dollarsSummary,
	entryDollars,
	impliedLimitUsd,
	type DollarInputs,
	type SpendQuery,
} from "../lib/usage-dollars/core.ts";
import { openCodeGoMonthlyCap } from "../lib/usage-dollars/opencode-go.ts";

/** The tests read fields of each union member directly. */
const figures = (...args: Parameters<typeof entryDollars>) => entryDollars(...args) as Record<string, any> | undefined;

const TZ = "America/Chicago";
// Saturday 2026-10-10 12:00 CDT.
const SAT = Date.UTC(2026, 9, 10, 17, 0);
// Monday 2026-10-12 12:00 CDT.
const MON = Date.UTC(2026, 9, 12, 17, 0);
const HOUR = 3_600_000;

const five = (pct: number, resetMs = SAT + HOUR): LimitEntry =>
	({ label: "5h", key: "five_hour", usedPct: pct, windowSeconds: 5 * 3600, resetMs });
const seven = (pct: number, resetMs = SAT + 100 * HOUR): LimitEntry =>
	({ label: "7d", key: "seven_day", usedPct: pct, windowSeconds: 7 * 86400, resetMs });

function inputs(patch: Partial<DollarInputs> = {}): DollarInputs {
	return { now: SAT, timeZone: TZ, ...patch };
}

test("an implied limit needs enough of the window used and some spend", () => {
	assert.equal(impliedLimitUsd(10, MIN_PCT_FOR_IMPLIED - 0.1), undefined);
	assert.equal(impliedLimitUsd(0, 50), undefined);
	assert.equal(impliedLimitUsd(115.88, 15), 772.53);
});

test("tokenfold spend sets the implied limit and the current percent sets what remains", () => {
	const dollars = figures("anthropic", five(20), inputs({
		tokenfold: {
			fetchedAtMs: SAT - 30_000,
			updatedAtMs: SAT - 90_000,
			fiveHour: { pctUsed: 15, spendUsd: 115.88, impliedLimitUsd: 772.53, resetsAtMs: SAT + HOUR - 40_000 },
		},
	}));
	assert.deepEqual(dollars, {
		basis: "implied",
		source: "tokenfold",
		scope: "all personal machines",
		spentUsd: 115.88,
		limitUsd: 772.53,
		remainingUsd: 618.02,
		dataAgeSeconds: 90,
	});
});

test("a tokenfold window with another reset is not this account's window: local spend is used", () => {
	const queries: SpendQuery[] = [];
	const dollars = figures("anthropic", five(20), inputs({
		tokenfold: { fetchedAtMs: SAT, fiveHour: { pctUsed: 15, spendUsd: 115.88, resetsAtMs: SAT + 3 * HOUR } },
		spend: (query) => { queries.push(query); return 50; },
	}));
	assert.equal(queries.length, 1);
	assert.deepEqual(queries[0], { provider: "anthropic", sinceMs: SAT + HOUR - 5 * HOUR, untilMs: SAT });
	assert.equal(dollars?.source, "local");
	assert.equal(dollars?.scope, "this machine");
	assert.equal(dollars?.limitUsd, 250);
	assert.equal(dollars?.remainingUsd, 200);
	assert.match(dollars?.note ?? "", /tokenfold/i);
});

test("local estimates say that other machines make the limit read low", () => {
	const dollars = figures("anthropic", seven(40), inputs({ spend: () => 400 }));
	assert.equal(dollars?.limitUsd, 1000);
	assert.equal(dollars?.remainingUsd, 600);
	assert.match(dollars?.note ?? "", /this machine/);
});

test("a model-family window counts only that family's spend", () => {
	const queries: SpendQuery[] = [];
	const fable: LimitEntry = { ...seven(10), label: "7d-fable", key: "seven_day_fable", modelFamily: "fable" };
	figures("anthropic", fable, inputs({
		tokenfold: { fetchedAtMs: SAT, weekly: { pctUsed: 10, spendUsd: 999, resetsAtMs: fable.resetMs! } },
		spend: (query) => { queries.push(query); return 30; },
	}));
	// Tokenfold's weekly spend covers every model, so a family window never uses it.
	assert.equal(queries[0]?.family, "fable");
});

test("under five percent used there is spend but no limit yet", () => {
	const dollars = figures("anthropic", five(3), inputs({ spend: () => 12.5 }));
	assert.equal(dollars?.spentUsd, 12.5);
	assert.equal(dollars?.limitUsd, undefined);
	assert.equal(dollars?.remainingUsd, undefined);
	assert.match(dollars?.note ?? "", /5%/);
});

test("OpenCode Go windows give exact dollars per model from the plan caps", () => {
	const rolling: LimitEntry = { label: "5h", key: "rolling", usedPct: 40, windowSeconds: 5 * 3600, resetMs: SAT + HOUR };
	const dollars = figures("opencode-go", rolling, inputs({
		openCodeGo: { plan: "go", caps: {}, models: ["deepseek-v4.1-flash", "glm-5.3", "not-a-go-model"] },
	}));
	assert.deepEqual(dollars, {
		basis: "plan cap",
		source: "plan table",
		perModel: {
			"deepseek-v4.1-flash": { limitUsd: 20, remainingUsd: 12 },
			"glm-5.3": { limitUsd: 40, remainingUsd: 24 },
		},
		note: "No published cap for: not-a-go-model.",
	});
});

test("OpenCode Go fallback caps match the model list of 2026-11-22, and keep a retired model's last cap", () => {
	assert.equal(openCodeGoMonthlyCap("step-5-preview", "go"), 15);
	assert.equal(openCodeGoMonthlyCap("step-5-preview", "go-plus"), 60);
	assert.equal(openCodeGoMonthlyCap("deepseek-v4.1-flash", "go"), 100);
	assert.equal(openCodeGoMonthlyCap("glm-5.3", "go"), 200);
	assert.equal(openCodeGoMonthlyCap("gemini-4-argon-contributor", "go"), 60);
	assert.equal(openCodeGoMonthlyCap("gemini-4-argon-contributor", "go-plus"), 240);
});

test("OpenCode Go settings choose Go Plus and override one cap", () => {
	const monthly: LimitEntry = { label: "mo", key: "monthly", usedPct: 50, windowSeconds: 30 * 86400, resetMs: SAT + 99 * HOUR };
	const dollars = figures("opencode-go", monthly, inputs({
		openCodeGo: { plan: "go-plus", caps: { "glm-5.3": 100 }, models: ["glm-5.3", "kimi-k3", "deepseek-v4.1-flash"] },
	}));
	assert.deepEqual(dollars?.perModel, {
		"glm-5.3": { limitUsd: 100, remainingUsd: 50 },
		"deepseek-v4.1-flash": { limitUsd: 200, remainingUsd: 100 },
		"kimi-k3": { limitUsd: 60, remainingUsd: 30 },
	});
});

const meter: LimitEntry = { label: "", kind: "budget", usedUsd: 1170.83, limitUsd: 2000, resetMs: Date.UTC(2026, 10, 1), resetApprox: true };

test("a monthly meter on a weekend spreads what remains over the business days left", () => {
	const dollars = figures("anthropic", meter, inputs({ meterToday: { anthropic: { spentUsd: 4, sinceMs: SAT - 3 * HOUR, atMs: SAT } } }));
	assert.equal(dollars?.basis, "meter");
	assert.equal(dollars?.remainingUsd, 829.17);
	assert.equal(dollars?.businessDaysLeft, 15);
	assert.equal(dollars?.calendarDaysLeft, 22);
	assert.equal(dollars?.perBusinessDayUsd, 55.28);
	assert.equal(dollars?.meterSpentTodayUsd, 4);
	// A weekend day has no share of its own.
	assert.equal(dollars?.leftTodayUsd, undefined);
	assert.equal(dollars?.resetApprox, true);
});

test("on a business day, today's share counts from the start of the day", () => {
	const monday: LimitEntry = { ...meter, usedUsd: 1210.83 };
	const dollars = figures("anthropic", monday, inputs({ now: MON, meterToday: { anthropic: { spentUsd: 40, sinceMs: MON - 12 * HOUR, atMs: MON } } }));
	// (789.17 + 40) / 15 = 55.28; 55.28 - 40 = 15.28.
	assert.equal(dollars?.perBusinessDayUsd, 55.28);
	assert.equal(dollars?.leftTodayUsd, 15.28);
	assert.equal(dollars?.meterSpentTodaySinceLocal !== undefined, true);
});

test("an overspent day reports a negative amount left", () => {
	const dollars = figures("anthropic", meter, inputs({ now: MON, meterToday: { anthropic: { spentUsd: 100, sinceMs: MON - 12 * HOUR, atMs: MON } } }));
	assert.ok((dollars?.leftTodayUsd ?? 0) < 0);
});

test("a meter that grows slower than list-price spend reports the ratio and a note that names the governing figures", () => {
	// 2026-11-10 on op01: the meter grew 46.02 while the session files recorded 60.28 at list price.
	const since = MON - 5 * HOUR;
	const monday: LimitEntry = { ...meter, usedUsd: 1216.85 };
	const queries: SpendQuery[] = [];
	const dollars = figures("anthropic", monday, inputs({
		now: MON,
		meterToday: { anthropic: { spentUsd: 46.02, sinceMs: since, atMs: MON - 60_000 } },
		spend: (query) => { queries.push(query); return query.sinceMs === since ? 60.28 : 0; },
	}));
	assert.equal(dollars?.meterSpentTodayUsd, 46.02);
	assert.equal(dollars?.spentTodayUsd, undefined);
	assert.equal(dollars?.meterPerListDollar, 0.763);
	// The ratio's list spend stops at the meter reading, not at now.
	assert.deepEqual(queries.find((query) => query.sinceMs === since), { provider: "anthropic", sinceMs: since, untilMs: MON - 60_000 });
	assert.match(dollars?.note ?? "", /76% of list price/);
	assert.match(dollars?.note ?? "", /maxCost/);
});

test("a meter within 10% of list price reports the ratio without a note", () => {
	const since = MON - 5 * HOUR;
	const dollars = figures("anthropic", meter, inputs({
		now: MON,
		meterToday: { anthropic: { spentUsd: 19, sinceMs: since, atMs: MON } },
		spend: (query) => query.sinceMs === since ? 20 : 0,
	}));
	assert.equal(dollars?.meterPerListDollar, 0.95);
	assert.equal(dollars?.note, undefined);
});

test("too little list-price spend since the first reading gives no ratio", () => {
	const since = MON - HOUR;
	const dollars = figures("anthropic", meter, inputs({
		now: MON,
		meterToday: { anthropic: { spentUsd: 0.5, sinceMs: since, atMs: MON } },
		spend: (query) => query.sinceMs === since ? 1 : 0,
	}));
	assert.equal(dollars?.meterPerListDollar, undefined);
	assert.equal(dollars?.note, undefined);
	// Without the ledger there is no ratio either.
	const blind = figures("anthropic", meter, inputs({ now: MON, meterToday: { anthropic: { spentUsd: 40, sinceMs: since, atMs: MON } } }));
	assert.equal(blind?.meterPerListDollar, undefined);
});

test("list-price spend before the first meter reading of the day gets a note with a meter estimate", () => {
	// The first reading came at 10:00 CDT; this machine spent 1 USD per minute from 08:00.
	const dayStart = Date.UTC(2026, 9, 12, 5, 0);
	const since = MON - 2 * HOUR;
	const spend = (query: SpendQuery) => Math.max(0, query.untilMs - Math.max(query.sinceMs, dayStart + 8 * HOUR)) / 60_000;
	const dollars = figures("anthropic", meter, inputs({
		now: MON,
		meterToday: { anthropic: { spentUsd: 96, sinceMs: since, atMs: MON } },
		spend,
	}));
	assert.equal(dollars?.meterPerListDollar, 0.8);
	assert.match(dollars?.note ?? "", /Before the first meter reading/);
	// 120 USD at list price before 10:00, times 0.8.
	assert.match(dollars?.note ?? "", /\$120\.00 at list price \(about \$96\.00 on the meter\)/);
});

test("a meter with no reset uses the next UTC month", () => {
	const dollars = figures("anthropic", { label: "", kind: "budget", usedUsd: 0, limitUsd: 100 }, inputs());
	assert.equal(dollars?.resetsAt, new Date(Date.UTC(2026, 10, 1)).toISOString());
	assert.equal(dollars?.resetApprox, true);
});

test("OpenRouter balances carry the key's UTC-day spend and budget", () => {
	const credits: LimitEntry = { label: "", kind: "credits", balanceUsd: 42.5 };
	const dollars = figures("openrouter", credits, inputs({
		openRouterKey: { usageDailyUsd: 3.2, limitRemainingUsd: 20, effectiveBudget: { limitUsd: 50, spendUsd: 40, remainingUsd: 10, resetInterval: "weekly" } },
	}));
	assert.deepEqual(dollars, {
		basis: "balance",
		source: "provider",
		balanceUsd: 42.5,
		spentTodayUtcUsd: 3.2,
		keyLimitRemainingUsd: 20,
		budget: { limitUsd: 50, spendUsd: 40, remainingUsd: 10, resetInterval: "weekly" },
	});
});

test("rate limits and entries with no dollar data get nothing", () => {
	assert.equal(figures("anthropic", { label: "rpm", kind: "rate", usedPct: 10 }, inputs()), undefined);
	assert.equal(figures("openrouter", { label: "", kind: "credits", remainingText: "$5 credits" }, inputs()), undefined);
});

test("the summary names the tightest window and today's spend per provider", () => {
	const summary = dollarsSummary([
		{ provider: "anthropic", window: "5h", applies: true, dollars: { basis: "implied", source: "local", remainingUsd: 120 } },
		{ provider: "anthropic", window: "7d", applies: true, dollars: { basis: "implied", source: "local", remainingUsd: 90 } },
		{ provider: "anthropic", window: "7d-fable", applies: false, dollars: { basis: "implied", source: "local", remainingUsd: 5 } },
		{ provider: "opencode-go", window: "5h", applies: false, dollars: { basis: "plan cap", source: "plan table", perModel: { "glm-5.3": { limitUsd: 3, remainingUsd: 2 } } } },
		{ provider: "opencode-go", window: "7d", applies: false, dollars: { basis: "plan cap", source: "plan table", perModel: { "glm-5.3": { limitUsd: 7.5, remainingUsd: 1 } } } },
	], inputs({ today: { byProvider: { anthropic: 301.05, "opencode-go": 0.4, "lan-box": 0 } }, tokenfold: { fetchedAtMs: SAT, costTodayUsd: 455.9 } }));
	assert.equal(summary.date, "2026-10-10");
	assert.equal(summary.timeZone, TZ);
	assert.equal(summary.listSpentTodayThisMachineUsd, 301.45);
	assert.equal(summary.listSpentTodayAllPersonalMachinesUsd, 455.9);
	assert.deepEqual(summary.providers.anthropic, { listSpentTodayUsd: 301.05, remainingUsd: 90, bindingWindow: "7d" });
	assert.deepEqual(summary.providers["opencode-go"], { listSpentTodayUsd: 0.4, remainingUsdByModel: { "glm-5.3": 1 } });
	assert.equal(summary.providers["lan-box"], undefined);
	assert.ok(summary.notes.some((note) => /list price/i.test(note)));
	assert.ok(summary.notes.some((note) => /maxCost/.test(note)));
});

test("a model-family window never sets a provider's summary unless it governs the active model", () => {
	const summary = dollarsSummary([
		{ provider: "anthropic", window: "5h", applies: false, dollars: { basis: "implied", source: "local", remainingUsd: 120 } },
		{ provider: "anthropic", window: "7d-fable", applies: false, dollars: { basis: "implied", source: "local", modelFamily: "fable", remainingUsd: 5 } },
	], inputs());
	assert.deepEqual(summary.providers.anthropic, { remainingUsd: 120, bindingWindow: "5h" });
	const fable = dollarsSummary([
		{ provider: "anthropic", window: "7d-fable", applies: true, dollars: { basis: "implied", source: "local", modelFamily: "fable", remainingUsd: 5 } },
	], inputs());
	assert.deepEqual(fable.providers.anthropic, { remainingUsd: 5, bindingWindow: "7d-fable" });
});

test("a family window's dollars name the family", () => {
	const fable: LimitEntry = { ...seven(10), label: "7d-fable", key: "seven_day_fable", modelFamily: "fable" };
	assert.equal(figures("anthropic", fable, inputs({ spend: () => 30 }))?.modelFamily, "fable");
});

test("a meter reset outside the date range falls back to the next UTC month", () => {
	const dollars = figures("anthropic", { label: "", kind: "budget", usedUsd: 1, limitUsd: 10, resetMs: 1e20 }, inputs());
	assert.equal(dollars?.resetsAt, new Date(Date.UTC(2026, 10, 1)).toISOString());
});

test("under five percent used, an earlier window's size stands in", () => {
	const lastSizes = { "anthropic|five_hour": { limitUsd: 790, atMs: SAT - 3 * HOUR, source: "tokenfold" as const } };
	const dollars = figures("anthropic", five(1), inputs({
		tokenfold: { fetchedAtMs: SAT, fiveHour: { pctUsed: 1, spendUsd: 1.65, resetsAtMs: SAT + HOUR } },
		lastSizes,
	}));
	assert.equal(dollars?.limitUsd, 790);
	assert.equal(dollars?.remainingUsd, 782.1);
	assert.equal(dollars?.sizeFrom, "earlier window");
	// A size older than the longest window plus a day is not trusted.
	const stale = figures("anthropic", five(1), inputs({ spend: () => 1, lastSizes: { "anthropic|five_hour": { limitUsd: 790, atMs: SAT - 9 * 24 * HOUR, source: "local" as const } } }));
	assert.equal(stale?.limitUsd, undefined);
});

test("the summary names windows that have no dollar size yet", () => {
	const summary = dollarsSummary([
		{ provider: "anthropic", window: "5h", applies: true, dollars: { basis: "implied", source: "tokenfold", spentUsd: 2.5 } },
		{ provider: "anthropic", window: "7d", applies: true, dollars: { basis: "implied", source: "tokenfold", remainingUsd: 1959 } },
	], inputs());
	assert.deepEqual(summary.providers.anthropic, { remainingUsd: 1959, bindingWindow: "7d", unsizedWindows: ["5h"] });
});

// A granted mid-window reset voids the usage before it, so spend from before
// it must not size the window. The start is the latest of the cycle start,
// Tokenfold's window_start and a confirmed reset seen here.
const RESET7 = SAT + 100 * HOUR;
const BASE7 = RESET7 - 7 * 24 * HOUR;
const grant = (startMs: number, approximate = false, resetMs = RESET7) =>
	({ startMs, resetMs, beforePct: 97, lastHighMs: startMs - 5 * 60_000, approximate });
const seen = (startMs: number, approximate = false, resetMs = RESET7) =>
	({ "anthropic|seven_day": { resetMs, grant: grant(startMs, approximate, resetMs) } });

function local(entry: LimitEntry, patch: Partial<DollarInputs>, spent = 50) {
	const queries: SpendQuery[] = [];
	const dollars = figures("anthropic", entry, inputs({ spend: (query) => { queries.push(query); return spent; }, ...patch }));
	return { dollars, sinceMs: queries[0]?.sinceMs, family: queries[0]?.family };
}

test("local spend starts at a granted reset this machine saw", () => {
	const { dollars, sinceMs } = local(seven(10), { resetEvidence: seen(SAT - 2 * HOUR) });
	assert.equal(sinceMs, SAT - 2 * HOUR);
	assert.equal(dollars?.limitUsd, 500);
	assert.match(dollars?.note ?? "", /granted reset/);
	assert.equal(dollars?.spendStartApprox, undefined);
});

test("a granted reset from another cycle does not move the start", () => {
	const { dollars, sinceMs } = local(seven(10), { resetEvidence: seen(SAT - 2 * HOUR, false, RESET7 - 7 * 24 * HOUR) });
	assert.equal(sinceMs, BASE7);
	assert.doesNotMatch(dollars?.note ?? "", /granted reset/);
});

test("an approximate granted reset says that the size can read low", () => {
	const { dollars } = local(seven(10), { resetEvidence: seen(SAT - 2 * HOUR, true) });
	assert.equal(dollars?.spendStartApprox, true);
	assert.match(dollars?.note ?? "", /can read low/);
});

test("Tokenfold without window_start counts spend from before a granted reset, so local spend is used", () => {
	const { dollars, sinceMs } = local(seven(10), {
		tokenfold: { fetchedAtMs: SAT, weekly: { pctUsed: 10, spendUsd: 5200, impliedLimitUsd: 52000, resetsAtMs: RESET7 } },
		resetEvidence: seen(SAT - 2 * HOUR),
	});
	assert.equal(sinceMs, SAT - 2 * HOUR);
	assert.equal(dollars?.source, "local");
	assert.equal(dollars?.spentUsd, 50);
	assert.equal(dollars?.limitUsd, 500);
	assert.match(dollars?.note ?? "", /Tokenfold counts spend from before the granted reset/);
});

test("a granted reset seen here that is later than Tokenfold's window_start wins", () => {
	const { dollars, sinceMs } = local(seven(10), {
		tokenfold: { fetchedAtMs: SAT, weekly: { pctUsed: 10, spendUsd: 600, resetsAtMs: RESET7, windowStartMs: SAT - 30 * HOUR } },
		resetEvidence: seen(SAT - 2 * HOUR),
	});
	assert.equal(dollars?.source, "local");
	assert.equal(sinceMs, SAT - 2 * HOUR);
	assert.match(dollars?.note ?? "", /Tokenfold counts spend from before the granted reset/);
});

test("Tokenfold is used when its window_start is as late as the granted reset seen here", () => {
	const dollars = figures("anthropic", seven(10), inputs({
		tokenfold: { fetchedAtMs: SAT, weekly: { pctUsed: 10, spendUsd: 60, resetsAtMs: RESET7, windowStartMs: SAT - 2 * HOUR - 3 * 60_000 } },
		spend: () => { throw new Error("local spend is not needed"); },
		resetEvidence: seen(SAT - 2 * HOUR, true),
	}));
	assert.equal(dollars?.source, "tokenfold");
	assert.equal(dollars?.spentUsd, 60);
	assert.equal(dollars?.limitUsd, 600);
});

const fable: LimitEntry = { ...seven(10), label: "7d-fable", key: "seven_day_fable", modelFamily: "fable" };
const weeklyStart = (windowStartMs: number) =>
	({ fetchedAtMs: SAT, weekly: { pctUsed: 10, spendUsd: 60, resetsAtMs: RESET7 - 40_000, windowStartMs } });

test("a family window takes Tokenfold's weekly start only when its own readings fell there", () => {
	const fell = { "anthropic|seven_day_fable": { resetMs: RESET7, drops: [
		{ fromMs: SAT - 3 * HOUR - 4 * 60_000, atMs: SAT - 3 * HOUR + 60_000 },
		// A later one-point dip must not hide the fall at the grant.
		{ fromMs: SAT - HOUR, atMs: SAT - HOUR + 5 * 60_000 },
	] } };
	const corroborated = local(fable, { tokenfold: weeklyStart(SAT - 3 * HOUR), resetEvidence: fell }, 20);
	assert.equal(corroborated.sinceMs, SAT - 3 * HOUR);
	assert.equal(corroborated.family, "fable");
	assert.equal(corroborated.dollars?.source, "local");
	assert.equal(corroborated.dollars?.limitUsd, 200);
	// No fall in the family's own readings: the weekly start does not apply.
	assert.equal(local(fable, { tokenfold: weeklyStart(SAT - 3 * HOUR) }, 20).sinceMs, BASE7);
	// The family's own confirmed reset still applies, and the later start wins.
	const own = { "anthropic|seven_day_fable": { resetMs: RESET7, grant: grant(SAT - HOUR), drops: [{ fromMs: SAT - 3 * HOUR - 4 * 60_000, atMs: SAT - 3 * HOUR + 60_000 }] } };
	assert.equal(local(fable, { tokenfold: weeklyStart(SAT - 3 * HOUR), resetEvidence: own }, 20).sinceMs, SAT - HOUR);
});

// 2026-10-12: Pi was off at the 02:22 grant. Its first reading after it came
// hours later, so its own grant is approximate, and Tokenfold's exact start
// (inside the gap) must win.
const GRANT = SAT - 6 * HOUR;
const LAST_HIGH = SAT - 7 * HOUR;
const FIRST_LOW = SAT - 30 * 60_000;
const offAtGrant = (key: string) => ({ [key]: {
	resetMs: RESET7,
	grant: { startMs: FIRST_LOW, resetMs: RESET7, beforePct: 97, lastHighMs: LAST_HIGH, approximate: true },
	drops: [{ fromMs: LAST_HIGH, atMs: FIRST_LOW }],
} });

test("Tokenfold's exact start inside the reading gap wins over an approximate grant seen here", () => {
	const dollars = figures("anthropic", seven(10), inputs({
		tokenfold: { fetchedAtMs: SAT, weekly: { pctUsed: 10, spendUsd: 600, resetsAtMs: RESET7, windowStartMs: GRANT } },
		spend: () => { throw new Error("local spend is not needed"); },
		resetEvidence: offAtGrant("anthropic|seven_day"),
	}));
	assert.equal(dollars?.source, "tokenfold");
	assert.equal(dollars?.spentUsd, 600);
	assert.equal(dollars?.limitUsd, 6000);
	assert.equal(dollars?.spendStartApprox, undefined);
	assert.doesNotMatch(dollars?.note ?? "", /Tokenfold counts spend|can read low/);
});

test("a family window in the same case starts at Tokenfold's exact start, not approximate", () => {
	const { dollars, sinceMs } = local(fable, { tokenfold: weeklyStart(GRANT), resetEvidence: offAtGrant("anthropic|seven_day_fable") }, 20);
	assert.equal(sinceMs, GRANT);
	assert.equal(dollars?.spendStartApprox, undefined);
	assert.doesNotMatch(dollars?.note ?? "", /can read low/);
});

test("an approximate grant still wins when Tokenfold's start is before the reading gap", () => {
	const { dollars, sinceMs } = local(seven(10), {
		tokenfold: { fetchedAtMs: SAT, weekly: { pctUsed: 10, spendUsd: 600, resetsAtMs: RESET7, windowStartMs: BASE7 } },
		resetEvidence: offAtGrant("anthropic|seven_day"),
	});
	assert.equal(dollars?.source, "local");
	assert.equal(sinceMs, FIRST_LOW);
	assert.equal(dollars?.spendStartApprox, true);
	assert.match(dollars?.note ?? "", /can read low/);
});
