/**
 * A real Pi AgentSessionRuntime (Pi 1.4.0) with the real rate-limit-recovery
 * extension, a faux provider and no network. Shared by the repro-f*.mts
 * scripts and tests/rate-limit-resume-sdk.test.mts. Each world has its own
 * folder, so one process can run several. The faux model's base URL is http://localhost:0 at no cost, so
 * the extension treats it as a local server (local.ts localTarget). The waits
 * and the server check are the only fakes: a wait blocks until release(), and
 * the check always says that the server answers.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { agentRoot, piAiRoot } from "../../tests/support/pi-runtime.mjs";

const scratch = mkdtempSync(join(tmpdir(), "fv-rate-limit-repro-"));
process.env.HOME = scratch;
const agentDir = join(scratch, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
mkdirSync(agentDir, { recursive: true });
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
const sdk = await import(pathToFileURL(join(agentRoot, "dist/bundle/index.js")).href) as any;
export const ai = await import(pathToFileURL(join(piAiRoot, "dist/index.js")).href) as any;
const { default: recovery } = await import("../../extensions/rate-limit-recovery.ts");

export const LOCAL_FAILURE = () => ai.fauxAssistantMessage("", { stopReason: "error", errorMessage: "Connection error." });

export async function world(config: Record<string, unknown> = {}) {
	const home = mkdtempSync(join(scratch, "world-"));
	const configFile = join(home, "pi-extras.json");
	writeFileSync(configFile, JSON.stringify({ rateLimitRecovery: { autoWait: true, localRetry: true, ...config } }));
	const runtimeModels = await sdk.ModelRuntime.create({ allowModelNetwork: false });
	const faux = ai.fauxProvider({ provider: "kiln", models: [{ id: "qwen-local" }, { id: "qwen-other" }] });
	runtimeModels.registerNativeProvider(faux.provider);
	const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const blocked: Array<(finished: boolean) => void> = [];
	let open = false;
	const wait = (_ms: number, signal: AbortSignal) => new Promise<boolean>((resolve) => {
		if (signal.aborted) { resolve(false); return; }
		signal.addEventListener("abort", () => resolve(false), { once: true });
		if (open) setImmediate(() => resolve(true)); else blocked.push(resolve);
	});
	const errors: unknown[] = [];
	// Another extension's slow agent_end handler: the failed run's tail lasts tail.ms (repro-f9.mts).
	const tail = { ms: 0, inside: false };
	// An extension that loads before ours, with a slow agent_settled handler (repro-f10.mts).
	const settled = { ms: 0 };
	const uiContext = { notify() {}, setWidget() {}, getEditorText: () => "", onTerminalInput: () => () => {} };
	const createRuntime = async (options: { sessionManager: unknown; sessionStartEvent?: unknown }) => {
		const loader = new sdk.DefaultResourceLoader({
			cwd: scratch, agentDir, settingsManager,
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
			extensionFactories: [
				{ name: "slow-agent-settled", factory: (pi: { on(event: "agent_settled", handler: () => Promise<void>): void }) => pi.on("agent_settled", async () => { if (settled.ms) await sleep(settled.ms); }) },
				{ name: "rate-limit-recovery", factory: (pi: any) => recovery(pi, { configFile, env: {}, wait, probe: async () => true, random: () => 0.5 }) },
				{ name: "slow-agent-end", factory: (pi: { on(event: "agent_end", handler: () => Promise<void>): void }) => pi.on("agent_end", async () => { if (tail.ms) { tail.inside = true; await sleep(tail.ms); tail.inside = false; } }) },
			],
		});
		await loader.reload();
		const { session } = await sdk.createAgentSession({
			cwd: scratch, agentDir, modelRuntime: runtimeModels, model: faux.getModel("qwen-local"), settingsManager, resourceLoader: loader,
			sessionManager: options.sessionManager, sessionStartEvent: options.sessionStartEvent, noTools: "all",
		});
		return { session, services: { cwd: scratch, agentDir }, diagnostics: [] };
	};
	const bind = (session: any) => session.bindExtensions({ mode: "tui", uiContext, onError: (error: unknown) => errors.push(error) });
	const sessionManager = sdk.SessionManager.create(scratch, join(home, "sessions"));
	const host = await sdk.createAgentSessionRuntime(createRuntime, { cwd: scratch, agentDir, sessionManager });
	host.setRebindSession(async (session: any) => { await bind(session); });
	await bind(host.session);
	return {
		host, faux, errors, configFile, tail, settled,
		/** Let every wait end now and later ones end at once. */
		release() { open = true; for (const resolve of blocked.splice(0)) resolve(true); },
		/** Local-wait entries on the branch, oldest first. */
		localWaits: () => host.session.sessionManager.getBranch().filter((e: any) => e.type === "custom" && e.data?.kind === "local-wait").map((e: any) => e.data.state),
		/** The branch from the root to the leaf, one line for each entry. */
		branchShape: () => (host.session.sessionManager.getBranch() as Entry[]).map(entryShape),
		/** The id of the first user prompt on the branch: a /tree target that leaves the failed run. */
		firstPromptId: () => (host.session.sessionManager.getBranch() as Entry[]).find((e) => e.type === "message" && e.message?.role === "user")?.id,
		resumeMessages: () => host.session.sessionManager.getBranch().filter((e: any) => e.type === "custom_message" && e.customType === "rate-limit-recovery-local-resume").length,
		async idle() { for (let i = 0; i < 50; i++) { await sleep(20); if (host.session.isIdle) { await sleep(50); if (host.session.isIdle) return; } } },
		async close() {
			await host.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			host.session.dispose();
			rmSync(home, { recursive: true, force: true });
		},
	};
}

/** The fields of a session entry that the repros read. */
type Entry = {
	type: string; id: string; customType?: string; data?: { kind?: string; state?: string };
	message?: { role: string; content?: string | ReadonlyArray<{ text?: string }> };
};

/** One short line for each entry, so a repro can print the branch. */
function entryShape(e: Entry): string {
	if (e.type === "message" && e.message) {
		const content = e.message.content;
		return `${e.message.role}:${typeof content === "string" ? content : (content ?? []).map((c) => c.text ?? "").join("")}`;
	}
	if (e.type === "custom") return `custom:${e.data?.kind}:${e.data?.state ?? ""}`;
	return e.type === "custom_message" ? `custom_message:${e.customType}` : e.type;
}

/** Runs a repro from the command line: print its result, exit 1 when the bug shows. */
export async function cli(result: Promise<Record<string, unknown>>, bug: (r: any) => boolean): Promise<void> {
	const r = await result;
	console.log(JSON.stringify(r, null, 2));
	process.exit(bug(r) ? 1 : 0);
}
