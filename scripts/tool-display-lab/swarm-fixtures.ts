/**
 * Swarm runs as the transcript row reads them (lib/tool-display/swarm-view.ts),
 * shaped after lib/swarm on feat/swarm (design 4.5): a run starting with only
 * its plan, one in its vote phase, one a cap stopped, one that failed, and a
 * resumed one. Times are ms after T0.
 */
import type { SwarmAgentState, SwarmAgentView, SwarmPlanView, SwarmRunState, SwarmRunView } from "../../lib/tool-display/swarm-view.ts";

export const T0 = 1_000_000;

export const PLAN: SwarmPlanView = {
	name: "audit-routes",
	description: "Check every route handler for a missing auth guard, then verify each finding with two voters.",
	phases: ["Scout", "Verify", "Synthesize"],
	agents: "about 52",
	models: ["flash (opencode-go/deepseek-v4.1-flash): 5-hour window 41% used", "opus (anthropic/claude-opus-5-5): 5-hour window 12% used"],
	caps: "8 at once; no limit on agents, turns, time or spend",
	files: "read-only: workers can read what you can, without your logins, keys and other sessions; their shell has no network",
	web: "on: workers may search and fetch web pages; a URL can carry data out (meta web: false turns it off)",
	sandbox: "the script runs in process + namespaces + cgroup (Node 26.13 permission model with no network; cgroup of 512 MB and 64 tasks)",
	warnings: ["Go peak hours (8 to 11 AM Central): Go agents may queue."],
};

interface AgentSpec { phase: string; model: string; label: string; state: SwarmAgentState; start?: number; end?: number; reason?: string; vote?: boolean; wrapped?: boolean; replay?: SwarmAgentView["replay"]; restarts?: number }

function agent(seq: number, spec: AgentSpec): SwarmAgentView {
	return {
		seq, label: spec.label, phase: spec.phase, model: spec.model === "opus" ? "anthropic/claude-opus-5-5" : "opencode-go/deepseek-v4.1-flash", modelLabel: spec.model,
		vote: spec.vote === true, state: spec.state, units: 0.02,
		...(spec.state === "queued" || spec.state === "not-run" ? {} : { usage: { input: 24_000, output: 3_000, cacheRead: 96_000, cacheWrite: 0, cost: 0.034 } }), name: `${spec.model}-${seq}`,
		...(spec.start !== undefined ? { startedAt: T0 + spec.start } : {}),
		...(spec.end !== undefined ? { endedAt: T0 + spec.end } : {}),
		...(spec.reason ? { reason: spec.reason } : {}),
		...(spec.wrapped ? { wrapped: true } : {}),
		...(spec.replay ? { replay: spec.replay } : {}),
		...(spec.restarts ? { restarts: spec.restarts } : {}),
	};
}

interface RunSpec { state: SwarmRunState; phase?: string; agents: SwarmAgentView[]; ended?: number; stopReason?: string; interrupted?: boolean; units: number; total: number; tally?: Record<string, { verified: number; refuted: number; unverified: number }>; paused?: boolean; plan?: SwarmPlanView }

function run(id: string, spec: RunSpec): SwarmRunView {
	return {
		id, name: PLAN.name, description: PLAN.description, state: spec.state, phase: spec.phase, phases: PLAN.phases, startedAt: T0,
		...(spec.ended !== undefined ? { endedAt: T0 + spec.ended } : {}),
		...(spec.stopReason ? { stopReason: spec.stopReason } : {}),
		...(spec.interrupted ? { interrupted: true } : {}),
		agents: spec.agents, plan: spec.plan ?? PLAN,
		counts: () => ({ done: spec.agents.filter((a) => a.state === "done").length, total: spec.total, live: spec.agents.filter((a) => a.state === "live").length }),
		total: () => spec.total,
		goUse: () => ({ units: spec.units, cap: 3 }),
		controls: { paused: spec.paused === true, tally: (phase: string) => spec.tally?.[phase] ?? { verified: 0, refuted: 0, unverified: 0 } },
	};
}

const ROUTES = ["auth/login", "auth/logout", "users/:id", "users/:id/roles", "billing/invoices", "billing/webhook", "admin/flags", "admin/audit", "files/upload", "files/:id", "search", "health",
	"orgs/:id", "orgs/:id/members", "tokens", "tokens/:id", "sessions", "exports", "imports", "reports/:id", "webhooks", "settings", "teams", "teams/:id"];

/** 24 scouts, one per route; the 9th failed. */
const scouts = (until: number) => ROUTES.map((route, i) => agent(i + 1, {
	phase: "Scout", model: "flash", label: `scout ${route}`, state: i === 8 ? "failed" : "done", start: 300 + i * 40, end: Math.min(until, 9_000 + i * 900),
	...(i === 8 ? { reason: "the worker ended without a reply: provider 429 after 3 retries" } : {}),
}));

export const SWARM_RUNS: ReadonlyArray<{ readonly name: string; readonly run: SwarmRunView; readonly now: number }> = [
	{ name: "swarm-starting", now: T0 + 1_800, run: run("s1", { state: "running", phase: "Scout", agents: ROUTES.slice(0, 8).map((route, i) => agent(i + 1, { phase: "Scout", model: "flash", label: `scout ${route}`, state: i < 6 ? "live" : "queued", ...(i < 6 ? { start: 300 + i * 40 } : {}) })), units: 0.01, total: 52 }) },
	{ name: "swarm-verify", now: T0 + 134_000, run: run("s2", {
		state: "running", phase: "Verify", units: 1.8, total: 52,
		tally: { Verify: { verified: 5, refuted: 2, unverified: 0 } },
		agents: [
			...scouts(40_000),
			...Array.from({ length: 20 }, (_, i) => agent(25 + i, {
				phase: "Verify", model: i % 5 === 0 ? "opus" : "flash", label: `verify ${ROUTES[i % ROUTES.length]} finding`, vote: true,
				state: i < 7 ? "done" : i < 19 ? "live" : "queued", ...(i < 19 ? { start: 41_000 + i * 2_500 } : {}), ...(i < 7 ? { end: 70_000 + i * 6_000 } : {}),
			})),
		],
	}) },
	{ name: "swarm-capped", now: T0 + 200_000, run: run("s3", {
		state: "done", ended: 96_400, units: 3.0, total: 52, stopReason: "the Go allowance cap of 3.0 units was reached; no new agent started",
		tally: { Verify: { verified: 4, refuted: 1, unverified: 2 } },
		agents: [
			...scouts(40_000),
			...Array.from({ length: 12 }, (_, i) => agent(25 + i, {
				phase: "Verify", model: "flash", label: `verify ${ROUTES[i]} finding`, vote: true,
				state: i < 7 ? "done" : i < 9 ? "done" : "not-run", ...(i < 9 ? { start: 41_000 + i * 2_500, end: 80_000 + i * 1_800 } : {}), ...(i === 7 || i === 8 ? { wrapped: true } : {}),
			})),
		],
	}) },
	{ name: "swarm-failed", now: T0 + 30_000, run: run("s4", {
		state: "failed", ended: 12_300, units: 0.2, total: 52, stopReason: "script error: TypeError: findings.map is not a function (script line 41)",
		agents: scouts(12_000).slice(0, 10),
	}) },
	{ name: "swarm-resumed", now: T0 + 22_000, run: run("s5", {
		state: "running", phase: "Verify", units: 0.4, total: 30,
		plan: { ...PLAN, resume: "from run s3 (done at a cap): 31 done results reused, 9 run again" },
		agents: [
			...ROUTES.slice(0, 6).map((route, i) => agent(i + 1, { phase: "Scout", model: "flash", label: `scout ${route}`, state: "done", replay: "reused", start: 0, end: 0 })),
			...Array.from({ length: 4 }, (_, i) => agent(7 + i, { phase: "Verify", model: "flash", label: `verify ${ROUTES[i]} finding`, vote: true, state: i < 3 ? "live" : "done", start: 2_000 + i * 900, ...(i === 3 ? { end: 9_000, restarts: 1 } : {}) })),
		],
	}) },
];
