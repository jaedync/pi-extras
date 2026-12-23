/**
 * The swarm feature as the subagents extension installs it, for tests: a
 * team behind a fake launcher, main's mail, a terminal that draws each
 * overlay and presses Up, Up, Enter on it, each run's plan as text, and a
 * folder for the agent dir and the session.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Component } from "@earendil-works/pi-tui";
import type { HostState } from "../../lib/subagents/contract.ts";
import type { MainDelivery } from "../../lib/subagents/types.ts";
import { parseSwarmConfig } from "../../lib/swarm/config.ts";
import { installSwarm, type SwarmAccess } from "../../lib/swarm/extension.ts";
import { planText } from "../../lib/swarm/plan.ts";
import { teamHarness } from "./team-harness.ts";

export async function until(check: () => boolean, what: string): Promise<void> {
	for (let attempt = 0; attempt < 2_000; attempt++) {
		if (check()) return;
		await sleep(5);
	}
	throw new Error(`timed out waiting for ${what}`);
}

export const theme = { fg: (_key: string, text: string) => text, bold: (text: string) => text };
export const UP = "\x1b[A", ENTER = "\r";

/** Pi's events between extensions, for a test that listens to them. */
export interface Events { emit(name: string, payload: unknown): void; on(name: string, handler: (payload: unknown) => void): void }

export function setup(access: Partial<SwarmAccess> = {}, events?: Events) {
	const h = teamHarness({ warn: () => undefined });
	const delivered: MainDelivery[] = [];
	const warnings: string[] = [];
	const mail = { waiting: () => false, deliver: (delivery: MainDelivery) => { delivered.push(delivery); } };
	const host = { team: h.team, mail } as unknown as HostState;
	let open = true;
	const tools: Array<{ name: string; execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }> = [];
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const pi = { registerTool: (tool: never) => tools.push(tool), registerCommand: (name: string, command: never) => commands.set(name, command), ...(events ? { events } : {}) };
	const dir = mkdtempSync(join(tmpdir(), "swarm-ext-"));
	const swarm = installSwarm(pi as never, {
		host: () => (open ? host : null), agentDir: () => dir, warn: (message) => warnings.push(message),
		// CI runs on Node 22/24 (< 25.3); sandbox refusal itself is tested in swarm-tool.test.ts and swarm-sandbox-level.test.ts.
		config: () => parseSwarmConfig({ allowReducedSandbox: true }),
		goWindow: async () => ({ units: 12, source: "default", multiplier: 1 }), windowPct: () => undefined, ...access,
	});
	const widgets: unknown[] = [];
	const notes: string[] = [];
	const screens: string[] = [];
	const ui = {
		setWidget: (_id: string, content: unknown) => widgets.push(content),
		notify: (text: string) => notes.push(text),
		/** The person at the terminal: reads the overlay (the /swarm view), moves up twice, presses Enter. */
		custom: async <T>(factory: (tui: unknown, theme: unknown, keys: unknown, done: (result: T) => void) => Component) => new Promise<T>((resolve) => {
			const shown = factory({ terminal: { rows: 40 }, requestRender: () => undefined }, theme, {}, resolve);
			screens.push(shown.render(100).join("\n"));
			for (const key of [UP, UP, ENTER]) shown.handleInput?.(key);
		}),
	};
	const ctx = { hasUI: true, mode: "tui", ui, cwd: dir, isProjectTrusted: () => false, sessionManager: { getSessionFile: () => join(dir, "main.jsonl"), getSessionId: () => "s1" }, model: { provider: "anthropic", id: "claude-opus-5-5" } };
	const workers = () => h.team.list().filter((record) => record.swarm !== undefined && record.state === "running");
	/** Each run's plan as text, in start order: what the approval card showed before the owner removed it. */
	const plans = () => swarm.registry.list().map((run) => (run.plan ? planText(run.plan) : ""));
	return { h, mail, swarm, tools, commands, ctx, delivered, widgets, notes, screens, plans, workers, warnings, close: () => { open = false; }, cleanup: async () => { await swarm.registry.stopAll("the test ended", 50); rmSync(dir, { recursive: true, force: true }); }, dir };
}
