/**
 * Makes child sessions in this Pi process with the SDK. A child gets the
 * parent's tools minus the ones that make no sense below it (mesh, goals,
 * desktop control, background jobs), tool-owning extensions, Cache Compaction
 * and a quota guard. Status bars, voice and other UI extensions stay out.
 */
import type { AgentSession, EventBus, InlineExtension, ModelRuntime, SettingsManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { addTimeoutGuidelines, applyDefaultTimeout, resolveDefaultSeconds } from "../../extensions/bash-default-timeout.ts";
import { isBlockingPeer } from "../band/glyph.ts";
import { markChildSession } from "../child-session.ts";
import { compactionPoint, type CompactionLimits } from "../compaction-point.ts";
import { holdBusy } from "../idle-gc.ts";
import { hostMessages, messageRoute, type MessageRoute } from "../message-route.ts";
import { errorText, operationalError } from "../operational-log.ts";
import { isVirtualModel } from "../routed-model.ts";
import { CHILD_GUARD_NAME, CHILD_GUARD_PATH, createChildRateLimitGuard } from "../rate-limit-recovery/child.ts";
import { callPhrase } from "../tool-phrase.ts";
import type { VmPlace } from "../swarm-vm/place.ts";
import { treeBashOperations, withTreeGuideline } from "../tree-bash.ts";
import { PI_READ_TOOLS, READ_ONLY_TOOLS, readOnlyTools } from "./allowlist.ts";
import { guardBash } from "./bash-guard.ts";
import { restingBash } from "./bash-rest.ts";
import { bashCheck } from "./checks.ts";
import { callId, type HostActivity } from "./contract.ts";
import { agyProblem, AGY_PROVIDER, confineAgy, markAgyCutOff } from "./antigravity.ts";
import { type ChildSide, outsideList, skillPlaces } from "./child-view.ts";
import { FETCH_TOOLS } from "./fetch-address.ts";
import { inReach, type Place } from "./reach.ts";
import { withOutsideNotes } from "./reach-note.ts";
import { onlyPublicRepos, type RepoCheck } from "./public-repos.ts";
import { covered, HIDDEN_READ_TOOLS, hiddenEdit, hiddenReason, type HiddenPaths, NOTHING_HIDDEN } from "./hidden.ts";
import { confine, type HidingSource, hidingFor, NO_HIDING, readOnlyShellFor, type Sandbox, sandboxFor } from "./sandbox.ts";
import { withoutSecrets } from "./secrets.ts";
import { loginReason, withoutLogins } from "./without-logins.ts";
import { freshModels, piModelsCheck } from "./fresh-models.ts";
import { withChildRetry } from "./retry.ts";
import { endsTurn } from "./sessions.ts";
import { launchFiles, resourceFiles, stampCurrent, stampOf, withFiles } from "./stamp.ts";
import { NO_USAGE, WAITING_FOR_MODEL, type AgentRecord, type AgentWork, type ChildHandle, type ChildHooks, type Launcher, type ModelShare, type Usage } from "./types.ts";
import { editTarget, outsideWorktree, realTarget, sourceCheckout, sourcePlace, toolPlaces, workspaceError } from "./worktree.ts";
import { CHILD_INSTRUCTIONS_FILE, childContextFiles } from "./child-context.ts";
import type { ChildCodemode } from "./config.ts";
import { promptGate, type GateError, type PromptGate } from "./child-prompt.ts";
import { allowanceMeter, METER_PATH } from "./allowance-meter.ts";
import { LIMIT_TELEMETRY_PATH, limitTelemetry, recordChildLimit, type LimitTelemetryOptions } from "./limit-telemetry.ts";

type Sdk = typeof import("@earendil-works/pi-coding-agent");

/** Never given to a child, whatever the parent has. */
export const CHILD_TOOL_EXCLUDE: readonly string[] = [
	"subagent", "message", "stop_subagent", "subagents_enable", "bg_wait", "subagent_supervisor",
	"agent_send", "agent_request", "list_peers",
	// pi-intercom. A child runs in main's process, so its copy would join the broker as one more
	// peer that any session can start a turn in, and would change the process environment that main's copy reads.
	"intercom", "contact_supervisor",
	"get_goal", "create_goal", "propose_goal_draft", "complete_goal", "update_goal_progress",
	"shell_job_start", "shell_job", "computer_use", "windows_use", "usage", "codemode", "tool_search",
	// Its hook hides tools behind codemode, which a child does not have (extensions/tool-loadout.ts).
	"tool_loadout",
	// Only the main session starts a swarm (lib/swarm/gate.ts): a child never gets the tool.
	"swarm",
	// Reads main's session and those of all agents, which the read guard hides from a child (hidden.ts).
	"session_log",
];
/** The calls the edit guard checks; `bash` can change files too, but its targets can't be read from its input (bash-guard.ts checks after it). */
const EDIT_TOOLS = new Set(["edit", "write"]);
/** Pi's `codemode` tool; a child gets its own copy only when `subagents.codemode` turns it on. */
const CODEMODE_TOOL = "codemode";
const CODEMODE_NAME = "subagent-codemode";
const CODEMODE_PATH = `<inline:${CODEMODE_NAME}>`;
const EDIT_GUARD_NAME = "subagent-edit-guard";
const EDIT_GUARD_PATH = `<inline:${EDIT_GUARD_NAME}>`;
const READ_GUARD_NAME = "subagent-read-guard";
const READ_GUARD_PATH = `<inline:${READ_GUARD_NAME}>`;
const HOST_GUARD_NAME = "subagent-host-guard";
const HOST_GUARD_PATH = `<inline:${HOST_GUARD_NAME}>`;
const BUDGET_GUARD_NAME = "subagent-budget-guard";
const BUDGET_GUARD_PATH = `<inline:${BUDGET_GUARD_NAME}>`;
const TIMEOUT_NAME = "subagent-default-timeout";
const TIMEOUT_PATH = `<inline:${TIMEOUT_NAME}>`;
/** The shell tools whose calls get main's default timeout. */
const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell"]);
const SHUTDOWN_TIMEOUT_MS = 2_000;
export const CHILD_CACHE_COMPACTION_PATH = fileURLToPath(new URL("../../extensions/cache-compaction.ts", import.meta.url));

/**
 * The extension files that own a child's tools, each once. Built-in, SDK and
 * inline owners have no file to load; a child gets those some other way or not at all.
 */
export function childExtensionPaths(all: readonly { name: string; sourceInfo?: { path?: string } }[], toolNames: readonly string[]): string[] {
	const wanted = new Set(toolNames);
	const paths = all.filter((tool) => wanted.has(tool.name)).map((tool) => tool.sourceInfo?.path ?? "")
		.filter((path) => path !== "" && !path.startsWith("builtin:") && !path.startsWith("<"));
	return [...new Set(paths)];
}


/** What a swarm never does: publish (artifacts, Postbox) or reach other sessions (intercom, peers). */
const SWARM_REFUSED = /^(artifact_|postbox_|publish$|intercom$|contact_supervisor$|agent_send$|agent_request$|list_peers$)/;

/**
 * What a swarm writer may have: the read-only tools, and edit and write in its
 * worktree. A shell only when its script asks for one, since that runs in a
 * sandbox with no network (`childBash`): it can't push or publish (review
 * round 2, H-C). An allowlist, because an MCP or extension tool that main
 * loaded could push or post (review round 3).
 */
const SWARM_WRITER_TOOLS: ReadonlySet<string> = new Set([...READ_ONLY_TOOLS, "edit", "write"]);

/** The tools that fetch or search the web: a GET URL can carry data out, so a script can take them from its swarm workers (M2). */
export const WEB_TOOLS: ReadonlySet<string> = new Set(["pull_link", "fetch_content", "get_search_content", "web_search", "kagi_search", "web_fetch"]);

/** A swarm worker's tools: a read-only worker's sandboxed bash, or a writer's edit and write, and bash with `shell`, beside the read-only tools; the web tools with `web`; never these. */
export function swarmToolNames(names: readonly string[], readOnly: boolean, web = false, shell = false): string[] {
	const allowed = readOnly ? readOnlyTools(true) : SWARM_WRITER_TOOLS;
	return names.filter((name) => (allowed.has(name) || (shell && name === "bash")) && !SWARM_REFUSED.test(name) && (web || !WEB_TOOLS.has(name)));
}

/** The tool names a child gets, before its own `message` (and maybe `subagent`). */
export function childToolNames(parentActive: readonly string[], readOnly: boolean, extraExclude: readonly string[] = [], shell = false): string[] {
	const exclude = new Set([...CHILD_TOOL_EXCLUDE, ...extraExclude]);
	const allowed = readOnlyTools(shell);
	const kept = parentActive.filter((name) => !exclude.has(name) && (!readOnly || allowed.has(name)));
	const withRead = readOnly ? [...PI_READ_TOOLS, ...kept] : kept;
	return [...new Set(withRead)];
}

const oneLine = (text: unknown, max: number): string => {
	const line = String(text ?? "").replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

const shortPath = (path: unknown): string => {
	const text = String(path ?? "");
	const parts = text.split("/").filter(Boolean);
	return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : text;
};

/** A few words for the widget: what a tool call is doing. */
export function describeTool(name: string, args: unknown): string {
	const input = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
	switch (name) {
		case "bash": return `bash ${oneLine(input.command, 48)}`;
		case "read": case "edit": case "write": case "ls": return `${name} ${shortPath(input.path)}`;
		case "grep": case "find": return `${name} ${oneLine(input.pattern, 40)}`;
		case "web_search": return `search ${oneLine(input.query, 44)}`;
		case "fetch_content": {
			const url = typeof input.url === "string" ? input.url : Array.isArray(input.urls) ? String(input.urls[0] ?? "") : "";
			try { return `fetch ${new URL(url).host}`; } catch { return "fetch"; }
		}
		case "message": return `message ${oneLine(input.to, 24)}`;
		case "subagent": return `subagent ${oneLine(input.name ?? input.task, 32)}`;
		default: return name;
	}
}

interface AssistantLike {
	role?: string;
	provider?: string;
	model?: string;
	content?: unknown;
	stopReason?: string;
	errorMessage?: string;
	/** When its request began. */
	timestamp?: number;
	usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };
}

export function addUsage(total: Usage, usage: AssistantLike["usage"]): Usage {
	if (!usage) return total;
	return {
		input: total.input + (usage.input ?? 0),
		output: total.output + (usage.output ?? 0),
		cacheRead: total.cacheRead + (usage.cacheRead ?? 0),
		cacheWrite: total.cacheWrite + (usage.cacheWrite ?? 0),
		cost: total.cost + (usage.cost?.total ?? 0),
	};
}

type Spent = Required<Pick<AgentRecord, "usage" | "turns" | "airtimeMs">>;
type ReplyTotals = Spent & { readonly shares: readonly ModelShare[] };

const addReply = (spent: Spent, message: AssistantLike, now: number): Spent => ({
	usage: addUsage(spent.usage, message.usage),
	// A request that failed brought no reply: it uses up none of a run's turns.
	turns: spent.turns + (message.stopReason === "error" ? 0 : 1),
	airtimeMs: spent.airtimeMs + Math.max(0, now - (message.timestamp ?? now)),
});

function addToShare(shares: readonly ModelShare[], message: AssistantLike, now: number): ModelShare[] {
	const { provider = "", model = "" } = message;
	const same = (share: ModelShare): boolean => share.provider === provider && share.model === model;
	const none: ModelShare = { provider, model, usage: NO_USAGE, turns: 0, airtimeMs: 0 };
	const added = shares.some(same) ? shares : [...shares, none];
	return added.map((share) => (same(share) ? { provider, model, ...addReply(share, message, now) } : share));
}

/** `totals` and one more reply, which ended at `now`. */
export const countReply = (totals: ReplyTotals, message: AssistantLike, now: number): ReplyTotals => ({
	...addReply(totals, message, now),
	shares: addToShare(totals.shares, message, now),
});

/**
 * Whether a child may load the project settings and resources of `dir`, a
 * directory a spawn named, decided as Pi decides at a start with no one to
 * ask: nothing there needs trust, or you trusted it, or defaultProjectTrust
 * is "always". A Pi without these checks trusts nothing there.
 */
export function projectTrusted(sdk: Sdk, agentDir: string, dir: string, fallback: string): boolean {
	if (typeof sdk.hasTrustRequiringProjectResources !== "function" || typeof sdk.ProjectTrustStore !== "function") return false;
	try {
		if (!sdk.hasTrustRequiringProjectResources(dir)) return true;
		return new sdk.ProjectTrustStore(agentDir).get(dir) ?? fallback === "always";
	} catch {
		// A trust file that can't be read trusts nothing, as no answer would.
		return false;
	}
}

export interface LauncherDeps {
	sdk: Sdk;
	agentDir: string;
	cwd: string;
	/** The module evaluation this launcher came from; a session another one launched is not current (stamp.ts). Default 0. */
	generation?: number;
	/** Where child sessions are written; null keeps them in memory. */
	sessionDir: string | null;
	/**
	 * Whether main trusts its project (Pi's `ctx.isProjectTrusted()` at the
	 * session start). A child in main's directory loads that project's `.pi/`
	 * only then; unset leaves Pi's default.
	 */
	projectTrusted?: boolean;
	modelRuntime(): Promise<ModelRuntime>;
	modelAllowed?(model: string): boolean;
	/** Tool names and custom tools for this child. */
	toolsFor(record: AgentRecord): { tools: string[]; customTools: ToolDefinition[]; extensionPaths?: readonly string[] };
	/** Its `message` tool with the names that an extension of the child takes (message-route.ts). */
	routed?(tool: ToolDefinition, route: MessageRoute | undefined): ToolDefinition;
	instructions(record: AgentRecord, place?: VmPlace): string;
	onExtensionError?(error: unknown): void;
	/** Before each `edit` or `write` call of the resolved `target`: takes its workspace's lock, or says why the child can't edit now. */
	claimEdit?(name: string, target?: string): string | undefined;
	/** Problems the user should see, such as a sandbox tool that does not work here. */
	warn?(message: string): void;
	/** Every agent's running edit and bash calls; with `bashChanged`, a child's bash call that changes files takes the lock. */
	activity?: HostActivity;
	/** Whether the child may edit in the work tree `root` now without taking its lock. */
	mayEdit?(name: string, root: string): boolean;
	/** After a bash call changed files in the work tree `root`: takes its lock, or returns a note for the call's result. */
	bashChanged?(name: string, paths: readonly string[], root: string): string | undefined;
	/** This child's shell and read tools on a machine of its own, such as its swarm's VM; undefined leaves them on the host. `onHost` names what only the host has for it. */
	place?(record: AgentRecord, cwd: string, hidden: HiddenPaths | undefined, onHost: (path: string) => boolean): Promise<VmPlace | undefined>;
	/** What this child may not read (child-view.ts); undefined hides nothing. */
	hidden?(record: AgentRecord, side: ChildSide): HiddenPaths | undefined;
	/** Whether this child gets Pi's `codemode` tool, and its `codemode.mode` (config.ts `codemodeFor`); unset is off. */
	codemode?(record: AgentRecord): ChildCodemode;
}

/** The sandbox of a worktree child's commands, tried at the first need: its bash and an agy process (antigravity.ts) share it. */
function worktreeSandbox(record: AgentRecord, deps: LauncherDeps, hiding: HidingSource | undefined): () => Sandbox | undefined {
	let made: { readonly sandbox: Sandbox | undefined } | undefined;
	return () => (made ??= { sandbox: record.worktree && sandboxFor(record.worktree, (why) => deps.warn?.(`subagents: commands in worktrees run without a sandbox, so they can write into your checkout. ${why}`),
		(why) => deps.warn?.(`subagents: ${record.name}'s sandbox keeps all git data read-only, so its commits will fail. ${why}`), hiding) }).sandbox;
}

/**
 * Pi's bash tool with the shell settings of the child's directory (main's,
 * unless a spawn named one), replacing whichever bash the child would get. A spawn hook confines a worktree child's commands, so
 * its transcript keeps the command it wrote.
 */
export function childBash(sdk: Sdk, cwd: string, settings: SettingsManager, record: AgentRecord, deps: LauncherDeps, hidden: HiddenPaths | undefined, place?: VmPlace, ownSandbox?: () => Sandbox | undefined): ToolDefinition {
	const warn = (message: string) => deps.warn?.(message);
	const hiding = hidden ? () => covered(hidden) : undefined;
	// A swarm writer's commands, its check too, run code that it wrote with nobody to watch: they get this sandbox or none.
	if (record.readOnlyShell || (record.swarm !== undefined && record.worktree)) {
		const shell = place ? place.bash : readOnlyBash(sdk, cwd, settings, record, warn, hiding);
		return hidden ? withOutsideNotes(shell, hidden, cwd, place?.home) : shell;
	}
	const sandbox = (ownSandbox ?? worktreeSandbox(record, deps, hiding))();
	// A worktree child's sandbox hides them too; without one (no worktree, or none for its checkout), a sandbox only hides.
	const hide = !sandbox && hiding ? hidingFor(hiding, (why) => warn(`subagents: a subagent's bash can read other agents' sessions, because no sandbox runs here. ${why}`)) : undefined;
	const prefix = sandbox?.prefix ?? hide;
	const { activity, bashChanged } = deps;
	const changes = activity && bashChanged ? {
		cwd, agent: record.name, activity, warn, ...(record.worktree ? { worktree: record.worktree } : {}),
		mayEdit: (root: string) => deps.mayEdit?.(record.name, root) ?? false,
		changed: (paths: readonly string[], root: string) => bashChanged(record.name, paths, root),
	} : undefined;
	const shellPath = settings.getShellPath();
	const definition = withTreeGuideline(sdk.createBashToolDefinition(cwd, {
		commandPrefix: settings.getShellCommandPrefix(),
		...(shellPath ? { shellPath } : {}),
		// Every process a call starts ends with the call, also one that left its group (lib/process-tree.ts).
		operations: treeBashOperations(sdk, shellPath),
		...(prefix ? { spawnHook: confine(prefix) } : {}),
	}));
	return guardBash(definition, { ...(sandbox ? { sandbox } : {}), ...(changes ? { changes } : {}) }) as ToolDefinition;
}

/**
 * A read-only shell child's bash: every command in the read-only sandbox,
 * else none at all, since without it the child could write anything. A swarm
 * writer's is the same with its worktree writable.
 */
function readOnlyBash(sdk: Sdk, cwd: string, settings: SettingsManager, record: AgentRecord, warn: (message: string) => void, hiding: HidingSource | undefined): ToolDefinition {
	let why = "The sandbox tool failed.";
	const writes = record.readOnly ? undefined : record.worktree;
	const prefix = readOnlyShellFor(hiding ?? NO_HIDING, (reason) => { why = reason; }, cwd, writes);
	const shellPath = settings.getShellPath();
	const definition = withTreeGuideline(sdk.createBashToolDefinition(cwd, {
		commandPrefix: settings.getShellCommandPrefix(),
		...(shellPath ? { shellPath } : {}),
		operations: treeBashOperations(sdk, shellPath),
		...(prefix ? { spawnHook: (context) => confine(prefix)({ ...context, env: withoutSecrets(context.env) }) } : {}),
	})) as ToolDefinition;
	if (prefix) return writes ? guardBash(definition, { sandbox: { root: sourceCheckout(writes.path) ?? cwd, prefix } }) as ToolDefinition : definition;
	warn(`subagents: ${record.name}'s bash is off, because its read-only sandbox does not run here. ${why}`);
	return noShell(definition, why);
}

/** A bash tool that refuses every command, with why. */
export function noShell(definition: ToolDefinition, why: string): ToolDefinition {
	return {
		...definition,
		async execute() { throw new Error(`bash is off: readOnlyShell needs a sandbox (bwrap on Linux, sandbox-exec on macOS), and none runs here. ${why}`); },
	};
}

/** Why the child may not `edit` or `write` a path now, or undefined when it may. */
type EditCheck = (path: unknown, tool?: string) => string | undefined;

/**
 * An edit or write tool that checks its path again as it runs. The edit guard
 * checks every call of a reply before any of them runs, so a link that an
 * earlier call of the same reply makes (a bash `ln -s`) could take the path
 * out of the worktree in between.
 */
export function recheckedEdit(definition: ToolDefinition, check: EditCheck): ToolDefinition {
	return {
		...definition,
		async execute(id, params, signal, onUpdate, ctx) {
			const reason = check((params as { path?: unknown }).path, definition.name);
			if (reason) throw new Error(reason);
			return definition.execute(id, params, signal, onUpdate, ctx);
		},
	};
}

/** Pi's edit and write tools for the child, each checked again as it runs; they replace whichever ones the child would get. */
function childEdits(sdk: Sdk, cwd: string, wanted: ReadonlySet<string>, check: EditCheck): ToolDefinition[] {
	const made = { edit: () => sdk.createEditToolDefinition(cwd), write: () => sdk.createWriteToolDefinition(cwd) } as const;
	return (["edit", "write"] as const).filter((name) => wanted.has(name)).map((name) => recheckedEdit(made[name]() as ToolDefinition, check));
}

/** The child's edit calls that run, by call id, so its own and other agents' bash calls don't count their changes. */
export interface EditTracker {
	start(id: string, path: unknown, tool: string): void;
	end(id: string): void;
}

/** Blocks, before it runs, an edit the child may not make; the reason is the call's result. */
export function editGuard(check: EditCheck, track?: EditTracker): InlineExtension {
	return {
		name: EDIT_GUARD_NAME,
		factory(pi) {
			pi.on("tool_call", (event) => {
				if (!EDIT_TOOLS.has(event.toolName)) return undefined;
				const path = (event.input as { path?: unknown }).path;
				const reason = check(path, event.toolName);
				if (reason) return { block: true, reason };
				track?.start(event.toolCallId, path, event.toolName);
				return undefined;
			});
			// Also sent for a call another handler blocked, unlike tool_result.
			pi.on("tool_execution_end", (event) => track?.end(event.toolCallId));
		},
	};
}

/**
 * Keeps a child's read, grep, find and ls calls out of the paths hidden from
 * it (hidden.ts). A call is checked before it runs and again on its result:
 * a link that an earlier call of the same reply makes could take the path
 * into a hidden folder in between, and then the result is replaced. So are the
 * local files that a call gives a fetch tool. With `publicOnly` the fetch
 * tools take none of the user's logins (without-logins.ts), and from GitHub
 * only what anyone can see (public-repos.ts).
 */
export function readGuard(hidden: HiddenPaths, cwd: string, repository: RepoCheck = onlyPublicRepos, publicOnly = lacksLogins(hidden)): InlineExtension {
	return {
		name: READ_GUARD_NAME,
		factory(pi) {
			pi.on("tool_call", async (event) => {
				const reason = hiddenReason(hidden, event.toolName, event.input, cwd)
					?? (publicOnly ? loginReason(event.toolName, event.input) ?? await repository(event.toolName, event.input) : undefined);
				return reason ? { block: true, reason } : undefined;
			});
			pi.on("tool_result", (event) => {
				if (!HIDDEN_READ_TOOLS.has(event.toolName) && !FETCH_TOOLS.has(event.toolName)) return undefined;
				const reason = hiddenReason(hidden, event.toolName, event.input, cwd);
				return reason ? { content: [{ type: "text", text: reason }], details: undefined, isError: true } : undefined;
			});
		},
	};
}

/** Whether a child with `hidden` goes without the user's logins: they are hidden from it, or it reads only some places. */
const lacksLogins = (hidden: HiddenPaths | undefined): boolean => hidden?.secrets !== undefined || hidden?.only !== undefined;

/**
 * Pull Link's host guard for a child that has any web tool. Main has it with
 * `pull_link`, but a child loads only the files that own its tools, so one
 * with `fetch_content` alone would go without. It registers no tool. Beside a
 * loaded Pull Link it asks the same question twice, with the same answer.
 * It is read with the first such child, since Pull Link's code brings an HTML
 * parser that main's start should not wait for. Where it can't be read the
 * launch fails: Pi only notes a factory that fails, and the child would run
 * without the guard.
 */
async function hostGuard(): Promise<InlineExtension> {
	const { registerHostGuard } = await import("../link-context/host-guard.ts");
	return { name: HOST_GUARD_NAME, factory(pi) { registerHostGuard(pi); } };
}

/** Makes the fetch tools of `extension` run without the user's logins (without-logins.ts). */
function fetchWithoutLogins(extension: { readonly tools: Map<string, { definition: ToolDefinition }> }): void {
	for (const [name, tool] of extension.tools) {
		if (!FETCH_TOOLS.has(name)) continue;
		const { definition } = tool;
		// In place: the extension's own API writes to this map.
		extension.tools.set(name, { ...tool, definition: { ...definition, execute: (...call) => withoutLogins(() => definition.execute(...call)) } });
	}
}

/** Blocks every tool call while the run wraps up at its budget (wrap-up.ts); `blocked` says why, and that is the call's result. */
export function budgetGuard(blocked: () => string | undefined): InlineExtension {
	return {
		name: BUDGET_GUARD_NAME,
		factory(pi) {
			pi.on("tool_call", () => {
				const reason = blocked();
				return reason ? { block: true, reason } : undefined;
			});
		},
	};
}

/**
 * Main's Bash Default Timeout for a child's shell calls that omit one. That
 * extension owns no tool, so it never loads in a child, and a call would run
 * until the run's time budget ends.
 */
export function defaultTimeout(seconds: number): InlineExtension {
	return {
		name: TIMEOUT_NAME,
		factory(pi) {
			pi.on("tool_call", (event) => {
				// Pi's tool_call contract: the input is changed in place.
				if (SHELL_TOOLS.has(event.toolName)) applyDefaultTimeout(event.input, seconds);
				return undefined;
			});
			pi.on("before_agent_start", (event) => {
				addTimeoutGuidelines(event.systemPromptOptions, seconds);
			});
		},
	};
}

function editTracker(activity: HostActivity | undefined, agent: string, cwd: string): EditTracker | undefined {
	if (!activity) return undefined;
	return {
		start(id, path, tool) {
			const target = editTarget(cwd, path, tool);
			if (target !== undefined) activity.editStart(callId(agent, id), target);
		},
		end: (id) => activity.end(callId(agent, id)),
	};
}

/**
 * Why a launch refuses the child's model: it is out of main's scoped models.
 * A swarm worker's model was checked against swarm.models instead (swarm/models.ts).
 */
export function scopeError(record: Pick<AgentRecord, "model" | "swarm">, modelAllowed?: (model: string) => boolean): string | undefined {
	if (!modelAllowed || record.swarm !== undefined || modelAllowed(record.model)) return undefined;
	return `The child's model ${record.model} is out of scope. Resume explicitly on the current default model.`;
}

export function createLauncher(deps: LauncherDeps): Launcher {
	const generation = deps.generation ?? 0;
	// Each reason once: a swarm launches hundreds of children, and all read the same file.
	const told = new Set<string>();
	const unreadContext = (why: string) => {
		if (told.has(why)) return;
		told.add(why);
		deps.warn?.(`subagents: children get main's AGENTS.md files, because ${CHILD_INSTRUCTIONS_FILE} could not be read. ${why}`);
	};
	return {
		async launch(record: AgentRecord, hooks: ChildHooks): Promise<ChildHandle> {
			const { sdk, agentDir } = deps;
			const cwd = record.cwd ?? record.worktree?.path ?? deps.cwd;
			const missing = workspaceError(cwd);
			if (missing) throw new Error(missing);
			if (record.restored && record.runs > 0 && record.sessionFile && !existsSync(record.sessionFile)) throw new Error(`The saved child session is missing: ${record.sessionFile}. Locate its transcript before resuming.`);
			const outOfScope = scopeError(record, deps.modelAllowed);
			if (outOfScope) throw new Error(outOfScope);
			const { tools, customTools: listed, extensionPaths = [] } = deps.toolsFor(record);
			// CHILD_TOOL_EXCLUDE keeps main's codemode from a child; this setting gives the child its own.
			const asked = deps.codemode?.(record) ?? "off";
			// A Pi without createCodemodeExtension (before 1.6.0) keeps the child as it was.
			const codemode = asked !== "off" && typeof deps.sdk.createCodemodeExtension !== "function" ? "off" : asked;
			if (codemode !== asked) deps.warn?.(`subagents.codemode: this Pi has no createCodemodeExtension, so ${record.name} runs without codemode.`);
			const scripted = codemode !== "off";
			const loaded = [...new Set([...extensionPaths, CHILD_CACHE_COMPACTION_PATH])];
			// Taken before anything is read, so a file that changes during the launch makes this session stale, never current.
			const begun = Date.now();
			const settled = stampOf(generation, launchFiles(agentDir, cwd, sdk.CONFIG_DIR_NAME ?? ".pi"));
			const { modelRuntime, model } = await childModel(deps, record);
			const unconfined = agyProblem(model, { ...record, elsewhere: realTarget(cwd) !== realTarget(deps.cwd) }, () => modelRuntime.getModels(AGY_PROVIDER).length > 0);
			if (unconfined) throw new Error(unconfined);
			const wanted = new Set(scripted ? [...tools, CODEMODE_TOOL] : tools);
			const webGuard = [...wanted].some((name) => WEB_TOOLS.has(name)) ? await hostGuard() : undefined;
			const telemetryOptions: LimitTelemetryOptions = {
				shareDir: join(agentDir, "status-plus-limits"),
				onShareError: (error) => operationalError(join(agentDir, "subagents-child.log"), "subagents", `${record.name}: limit share failed: ${errorText(error)}`),
			};
			const guard = createChildRateLimitGuard({
				configFile: join(agentDir, "pi-extras.json"),
				hostWaits: record.swarm !== undefined,
				onWarning: (code) => operationalError(join(agentDir, "rate-limit-recovery.log"), CHILD_GUARD_NAME, `transport protection: ${code}`),
				onLimit: (limit, modelId, ctx) => recordChildLimit(limit, modelId, ctx, telemetryOptions),
			});
			const settingsManager = childSettings(deps, cwd, record);
			// An SDK tool wins over a built-in or extension tool of the same name.
			let skills: readonly Place[] = [];
			const side: ChildSide = { skills: () => skills, outside: outsideList(record.outside, (outside) => hooks.update({ outside })) };
			const seen = deps.hidden?.(record, side);
			const place = await deps.place?.(record, cwd, seen, (path) => toolPlaces(cwd, path).some((each) => inReach(skills, realTarget(each))));
			const hidden = seen && place ? { ...seen, apart: place.holds } : seen;
			const sandbox = worktreeSandbox(record, deps, hidden && (() => covered(hidden)));
			const shell = wanted.has("bash") ? childBash(sdk, cwd, settingsManager, record, deps, hidden, place, sandbox) : undefined;
			// The session comes later; until it does, no call runs.
			let alone = () => false;
			const bash = shell && hooks.rest ? restingBash(shell, hooks.rest, () => alone()) : shell;
			const editCheck = childEditCheck(deps, record, cwd, hidden);
			const ownTools = [...listed, ...(bash ? [bash] : []), ...(place?.tools(wanted) ?? []), ...childEdits(sdk, cwd, wanted, editCheck)];
			// A check runs as the child's own bash would; a child without bash gets one made the same way when it needs it.
			let checkBash = bash;
			const check: ChildHandle["check"] = (command, options) => bashCheck(checkBash ??= childBash(sdk, cwd, settingsManager, record, deps, hidden, place, sandbox), command, options);
			// Its own bus, so its Postbox answers here, and never as main.
			const events = typeof sdk.createEventBus === "function" ? sdk.createEventBus() : undefined;
			hostMessages(events, () => ownTools.some((tool) => tool.name === "message"));
			const loader = childLoader(deps, record, { cwd, events, settingsManager, guard, webGuard, wanted, loaded, editCheck, hidden, place, codemode, unreadContext, blocked: () => hooks.wrapUp?.(), allowance: (units) => hooks.update({ allowance: units }), telemetryOptions });
			await loader.reload();
			const customTools = ownTools.map((tool) => (tool.name === "message" ? deps.routed?.(tool, messageRoute(events, false)) ?? tool : tool));
			// After the loader: it reads the settings files again, which drops every override.
			withChildRetry(settingsManager);
			skills = skillPlaces(loader);
			const stamp = withFiles(settled, resourceFiles(loader), begun);
			// A path fixed at spawn opens as a new session written there.
			const sessionManager = record.sessionFile ? sdk.SessionManager.open(record.sessionFile, dirname(record.sessionFile), cwd)
				: deps.sessionDir ? sdk.SessionManager.create(cwd, deps.sessionDir) : sdk.SessionManager.inMemory(cwd);
			// The task arrives as a typed prompt; this tells extensions such as Pull Link's auto-pull that no user typed it.
			markChildSession(sessionManager);
			const { session } = await sdk.createAgentSession({
				cwd, agentDir, modelRuntime, settingsManager, resourceLoader: loader, sessionManager,
				model,
				...(record.thinking ? { thinkingLevel: record.thinking } : {}),
				tools: [...wanted, ...customTools.map((tool) => tool.name)],
				customTools,
			}).catch((error) => { guard.dispose(); throw error; });
			alone = () => pendingCalls(session) === 1;
			// Posts that came during one tool call reach a worker in one turn (swarm/board.ts); Pi's default is a turn for each. On the agent, since
			// the session's own setter saves the mode, and the loader's reload above drops an override of the settings.
			if (record.swarmBoard !== undefined) session.agent.steeringMode = "all";
			// Its other tools work outside the sandbox of its bash: a command that ran beside an edit or a read could make its checked path a link.
			if (record.swarmShell) session.agent.toolExecution = "sequential";
			await bindChild(session, guard, deps.onExtensionError);
			// After all that can fail, so a failed launch leaves no entry, and before the first request. Whatever its model: a virtual one
			// can pick an Antigravity model at any request. agy has a shell, so a read-only child's gets a read-only shell's view.
			const agyView = record.readOnly ? deps.hidden?.({ ...record, readOnlyShell: true }, side) : undefined;
			const endAgy = confineAgy(sessionManager.getSessionId(), cwd, record, () => (agyView ? covered(agyView) : NO_HIDING), sandbox);
			const context = childContext(deps, settingsManager, modelRuntime, model, record);
			const gateError: GateError = (what, error) => operationalError(join(agentDir, "subagents-child.log"), "subagents", `${record.name}: ${what} failed: ${errorText(error)}`);
			const handle = handleFor(session, hooks, context, guard, record, gateError);
			const dispose = async (): Promise<void> => { try { await handle.dispose(); } finally { await endAgy(); } };
			const prompt = (text: string): Promise<void> => handle.prompt(text).catch((error) => { throw markAgyCutOff(sessionManager.getSessionId(), error); });
			return { ...handle, prompt, dispose, stamp, check };
		},
		current: (handle) => !handle.stamp || stampCurrent(handle.stamp, generation),
		codeCurrent: (handle) => !handle.stamp || handle.stamp.generation === generation,
	};
}

/** The child's model from main's runtime, brought up to models.json first (fresh-models.ts). */
async function childModel(deps: LauncherDeps, record: AgentRecord) {
	const modelRuntime = await deps.modelRuntime();
	await freshModels(modelRuntime, join(deps.agentDir, "models.json"), piModelsCheck(deps.sdk, modelRuntime), (message) => deps.warn?.(message));
	const resolved = deps.sdk.resolveCliModel({ cliModel: record.model, modelRuntime });
	if (resolved.error || !resolved.model) throw new Error(resolved.error ?? `Unknown model ${record.model}.`);
	return { modelRuntime, model: resolved.model };
}

/**
 * The child's window for each reply and its compaction settings, read at launch from its own settings as Pi
 * reads them: a settings change applies to the next launch. As in Pi, the reserve is the selection's, and the
 * window is that of the model that answered, which under a virtual selection is the physical model it routed to.
 */
function childContext(deps: LauncherDeps, settingsManager: SettingsManager, modelRuntime: ModelRuntime, model: { provider: string; id: string; api: string; contextWindow?: number }, record: AgentRecord): ChildContext {
	let limits: CompactionLimits | undefined;
	try {
		limits = settingsManager.getCompactionSettings(model);
	} catch (error) {
		// Pi itself rejects a malformed compaction setting when it next checks; the row only loses its point.
		deps.warn?.(`subagents: ${record.name}'s context share uses the whole window. ${(error as Error).message}`);
	}
	const routed = (message: AssistantLike) => (isVirtualModel(model) && message.provider && message.model ? modelRuntime.getPhysicalModel(message.provider, message.model)?.contextWindow : undefined);
	return { window: (message) => routed(message) || model.contextWindow, limits };
}

/** A directory a spawn named is used as Pi would use it with no one to ask; main's own as main uses it. */
function childSettings(deps: LauncherDeps, cwd: string, record: AgentRecord): SettingsManager {
	const { sdk, agentDir } = deps;
	const place = record.worktree ? sourcePlace(record.worktree, cwd) : cwd;
	// Main's decision, never Pi's default, which trusts: an untrusted repository's .pi/ (a shellCommandPrefix, a
	// SYSTEM.md) would reach the child where main refused it. It covers main's own directory only: a worktree child
	// of main in /repo/sub starts at the worktree's top, a copy of /repo, whose .pi/ main never weighed.
	if (!record.cwd && realTarget(place) === realTarget(deps.cwd)) {
		return sdk.SettingsManager.create(cwd, agentDir, deps.projectTrusted === undefined ? {} : { projectTrusted: deps.projectTrusted });
	}
	const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	settingsManager.setProjectTrusted(projectTrusted(sdk, agentDir, place, settingsManager.getDefaultProjectTrust()));
	return settingsManager;
}

/** Why the child may not edit `path` now: outside its worktree is refused before the lock is taken, so a refused edit holds nothing. */
export function childEditCheck(deps: Pick<LauncherDeps, "claimEdit">, record: AgentRecord, cwd: string, hidden?: HiddenPaths): EditCheck {
	return (path, tool) => (hidden ? hiddenEdit(hidden, path, cwd) : undefined) ?? (record.worktree ? outsideWorktree(record.worktree, cwd, path) : undefined)
		?? deps.claimEdit?.(record.name, editTarget(cwd, path, tool));
}

interface LoaderInputs {
	readonly cwd: string;
	/** The bus between its extensions; undefined on a Pi whose loader makes one. */
	readonly events: EventBus | undefined;
	readonly settingsManager: SettingsManager;
	readonly guard: ReturnType<typeof createChildRateLimitGuard>;
	/** For a child with a web tool. */
	readonly webGuard: InlineExtension | undefined;
	/** The child's tools, and the extension files that own them. */
	readonly wanted: ReadonlySet<string>;
	readonly loaded: readonly string[];
	readonly editCheck: (path: unknown) => string | undefined;
	readonly hidden: HiddenPaths | undefined;
	readonly place: VmPlace | undefined;
	/** The child's codemode mode; its scripts' calls pass the same guards as direct calls (Pi runs tool_call handlers for them). */
	readonly codemode: ChildCodemode;
	/** Hears why AGENTS.child.md could not be read. */
	readonly unreadContext: (why: string) => void;
	/** Why every tool call is blocked now (types.ts `ChildHooks.wrapUp`). */
	readonly blocked: () => string | undefined;
	/** The Go allowance its replies used so far (allowance-meter.ts). */
	readonly allowance: (units: number) => void;
	/** Telemetry options for forwarding reply headers and plan limits to sharedLimitStore and disk share. */
	readonly telemetryOptions: LimitTelemetryOptions;
}

function childLoader(deps: LauncherDeps, record: AgentRecord, inputs: LoaderInputs) {
	const { cwd, events, settingsManager, guard, webGuard, wanted, loaded, editCheck, hidden, place, codemode, unreadContext, blocked, allowance, telemetryOptions } = inputs;
	// Read at each launch, as main reads it at each session start.
	const timeout = resolveDefaultSeconds(process.env.PI_BASH_DEFAULT_TIMEOUT);
	const publicOnly = record.readOnlyShell === true || lacksLogins(hidden);
	const guarded = hidden ?? (publicOnly ? NOTHING_HIDDEN : undefined);
	return new deps.sdk.DefaultResourceLoader({
		cwd, agentDir: deps.agentDir, settingsManager, noPromptTemplates: true, noThemes: true, ...(events ? { eventBus: events } : {}),
		// Besides Cache Compaction, load only files that own the child's tools. Every factory is handed the
		// child's API, and one that keeps it in module state (remote-pi does) then delivers the
		// parent's messages to the child, even if the extension is filtered out afterwards.
		noExtensions: true, additionalExtensionPaths: [...loaded],
		// After APPEND_SYSTEM.md, which Pi finds as it finds SYSTEM.md, project trust and all; a plain
		// appendSystemPrompt would take its place.
		appendSystemPromptOverride: (base) => [...base, deps.instructions(record, place)],
		agentsFilesOverride: (base) => ({ agentsFiles: childContextFiles(base.agentsFiles, { agentDir: deps.agentDir, cwd, full: record.fullInstructions === true, warn: unreadContext }) }),
		// The budget guard comes first: a call it blocks takes no edit lock.
		extensionFactories: [budgetGuard(blocked), guard.extension, editGuard(editCheck, editTracker(deps.activity, record.name, cwd)),
			...(webGuard ? [webGuard] : []),
			...(guarded ? [readGuard(guarded, cwd, onlyPublicRepos, publicOnly)] : []), ...(timeout === undefined ? [] : [defaultTimeout(timeout)]), allowanceMeter(allowance, record.allowance ?? 0), limitTelemetry(telemetryOptions),
			// Pi's own codemode with the child's mode, so main's `codemode.mode` setting does not decide it.
			...(codemode === "off" ? [] : [{ name: CODEMODE_NAME, factory: deps.sdk.createCodemodeExtension({ mode: codemode }) }])],
		extensionsOverride: (base) => {
			const extensions = base.extensions.filter((extension) => [BUDGET_GUARD_PATH, CHILD_GUARD_PATH, EDIT_GUARD_PATH, HOST_GUARD_PATH, READ_GUARD_PATH, TIMEOUT_PATH, METER_PATH, LIMIT_TELEMETRY_PATH, CHILD_CACHE_COMPACTION_PATH, CODEMODE_PATH].includes(extension.path)
				|| [...extension.tools.keys()].some((name) => wanted.has(name)));
			if (publicOnly) extensions.forEach(fetchWithoutLogins);
			return { ...base, extensions };
		},
	});
}

async function bindChild(session: AgentSession, guard: ReturnType<typeof createChildRateLimitGuard>, onError: LauncherDeps["onExtensionError"]): Promise<void> {
	try { await session.bindExtensions({ mode: "print", onError: (error: unknown) => onError?.(error) } as never); }
	catch (error) { guard.dispose(); session.dispose(); throw error; }
}

/**
 * What a streaming reply says an agent is doing: thinking, writing, or the
 * call it is writing, in the words main's phase line uses (tool-phrase.ts).
 */
export function streamingActivity(update: { type?: string; contentIndex?: number }, message: { content?: unknown } | undefined): Activity | undefined {
	const kind = update.type ?? "";
	// A block that has opened but sent no text yet is still the wait for the model.
	if (kind === "thinking_delta") return { activity: "thinking", work: "thinking" };
	if (kind === "text_delta") return { activity: "writing", work: "writing" };
	if (!kind.startsWith("toolcall")) return undefined;
	const blocks = Array.isArray(message?.content) ? message.content as Array<{ type?: string; name?: unknown; arguments?: unknown }> : [];
	const block = update.contentIndex === undefined ? undefined : blocks[update.contentIndex];
	const activity = block?.type === "toolCall" && typeof block.name === "string" ? callPhrase(block.name, block.arguments) : callPhrase(undefined);
	return { activity, work: "call" };
}

/** A turn as Pi's `finishTurn` sees it: the reply that ended it and the tool results recorded for it. */
export interface TurnEnd {
	readonly message: { readonly stopReason?: string };
	readonly toolResults: readonly unknown[];
}

/**
 * Whether the agent loop would ask the model again after `turn`: a normal
 * reply whose tool results are in, or steering that waits, with no tool
 * running and no compaction. Only there may a run end for a swap (swap.ts):
 * anywhere else it would cut the run short, or leave a call without its result.
 */
export function turnGoesOn(turn: TurnEnd, session: { readonly queued: boolean; readonly toolsRunning: number; readonly compacting: boolean }): boolean {
	// Pi also ends the loop after a batch whose results all set `terminate`, which the turn does not show. No
	// pi-extras tool sets it; after such a batch, a swap would go on with a run that Pi ended.
	const stop = turn.message.stopReason;
	if (stop === "error" || stop === "aborted" || session.toolsRunning > 0 || session.compacting) return false;
	return turn.toolResults.length > 0 || session.queued;
}

type FinishTurn = (turn: TurnEnd, signal?: AbortSignal) => unknown;

/**
 * Ends the run after a turn when the team asks (a swap, swap.ts), through the
 * agent's own `finishTurn`: Pi calls it once the turn's tool results are in,
 * and `{ action: "end" }` ends the loop before it reads its queues or asks the
 * model again, so no aborted reply is left in the session. Steering that came
 * by then would make Pi go on, so it leaves the queue for `held`; the team has
 * it as unread steering for the new session.
 */
export function endAtTurn(session: AgentSession, hooks: ChildHooks, held: string[]): { ending(): boolean; reset(): void } {
	let ending = false;
	const turnEnd = { ending: () => ending, reset: () => { ending = false; } };
	// A session without Pi's agent (a test's) never ends a run for a swap.
	const agent = (session as { agent?: unknown }).agent as { finishTurn?: FinishTurn; hasQueuedMessages?(): boolean; state?: { pendingToolCalls?: ReadonlySet<string> } } | undefined;
	if (!agent) return turnEnd;
	const previous = agent.finishTurn;
	agent.finishTurn = async (turn, signal) => {
		const decision = await previous?.(turn, signal) as { action?: string } | undefined;
		// Pi can still go on after an end, to compact; the next turn ends too.
		if (ending) return { action: "end" };
		if (decision?.action === "end" || !hooks.turnEnded) return decision;
		const goesOn = turnGoesOn(turn, { queued: agent.hasQueuedMessages?.() === true, toolsRunning: agent.state?.pendingToolCalls?.size ?? 0, compacting: session.isCompacting === true });
		if (!goesOn || !hooks.turnEnded()) return decision;
		ending = true;
		const { steering, followUp } = session.clearQueue();
		held.push(...steering, ...followUp);
		return { action: "end" };
	};
	return turnEnd;
}

/** What an agent does now, in words and as its spinner's state. */
export interface Activity {
	readonly activity: string;
	readonly work: AgentWork;
}

/** The parts of a child session's events that say what it does. */
export interface ChildEvent {
	readonly type: string;
	readonly toolCallId?: string;
	readonly toolName?: string;
	readonly args?: unknown;
	readonly attempt?: number;
	readonly maxAttempts?: number;
	readonly message?: { content?: unknown };
	readonly assistantMessageEvent?: { type?: string; contentIndex?: number };
}

/**
 * Follows a child session's events to what it does now, with the states main's
 * phase spinner has: a tool runs, or only waits on other agents; its model is
 * asked once every tool is done; a compaction; a retry. Undefined: unchanged.
 */
export function activityWatch(): (event: ChildEvent) => Activity | undefined {
	const running = new Map<string, { readonly words: string; readonly peer: boolean }>();
	const runningNow = (): Activity | undefined => {
		const calls = [...running.values()];
		const last = calls.at(-1);
		return last ? { activity: last.words, work: calls.every((call) => call.peer) ? "peer" : "tool" } : undefined;
	};
	return (event) => {
		switch (event.type) {
			case "tool_execution_start":
				running.set(event.toolCallId ?? `call ${running.size}`, { words: describeTool(event.toolName ?? "", event.args), peer: isBlockingPeer(event.toolName ?? "", event.args) });
				return runningNow();
			case "tool_execution_end":
				running.delete(event.toolCallId ?? "");
				return runningNow() ?? WAITING_FOR_MODEL;
			case "compaction_start": return { activity: "compacting context", work: "compacting" };
			case "auto_retry_start": {
				const { attempt, maxAttempts } = event;
				const counted = Number.isInteger(attempt) && Number.isInteger(maxAttempts) ? `, attempt ${attempt} of ${maxAttempts}` : "";
				return { activity: `retrying${counted}`, work: "retrying" };
			}
			case "compaction_end": case "auto_retry_end": return WAITING_FOR_MODEL;
			case "message_update": return streamingActivity(event.assistantMessageEvent ?? {}, event.message);
			default: return undefined;
		}
	};
}

/** A compaction that finished; one that was aborted or failed left the context as it was. */
export function compactionDone(event: { readonly type: string; readonly result?: unknown; readonly aborted?: boolean }): boolean {
	return event.type === "compaction_end" && event.result !== undefined && event.aborted !== true;
}

interface ChildContext { window(message: AssistantLike): number | undefined; readonly limits: CompactionLimits | undefined }

function watchChild(session: AgentSession, hooks: ChildHooks, context: ChildContext, record: AgentRecord): () => void {
	let totals: ReplyTotals = { usage: { ...record.usage }, turns: record.turns ?? 0, airtimeMs: record.airtimeMs ?? 0, shares: record.shares ?? [] };
	let toolCalls = record.toolCalls;
	let compactions = record.compactions ?? 0;
	const watch = activityWatch();
	let shown: Activity | undefined;
	return session.subscribe((event) => {
		const e = event as ChildEvent & { message?: AssistantLike };
		const next = watch(e);
		if (next && (next.activity !== shown?.activity || next.work !== shown?.work)) {
			shown = next;
			hooks.update({ activity: next.activity, work: next.work });
		}
		// Pi's own rule: the size is unknown until a reply after the compaction.
		if (e.type === "compaction_end") hooks.update({ contextTokens: undefined, ...(compactionDone(e) ? { compactions: ++compactions } : {}) });
		else if (e.type === "tool_execution_start") hooks.toolCalled?.(e.toolName ?? "");
		else if (e.type === "tool_execution_end") hooks.update({ toolCalls: ++toolCalls });
		else if (e.type === "message_end" && e.message?.role === "assistant") {
			totals = countReply(totals, e.message, Date.now());
			const u = e.message.usage;
			const contextTokens = u ? (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + (u.output ?? 0) : undefined;
			const contextWindow = context.window(e.message);
			const compactAt = compactionPoint(contextWindow, context.limits);
			const { shares, ...spent } = totals;
			// Any other child's replies are counted from its session file.
			hooks.update({ ...spent, ...(record.swarmBoard !== undefined && endsTurn(e.message) ? { replied: true } : {}), ...(record.swarm ? { shares } : {}), ...(contextTokens ? { contextTokens } : {}), ...(contextWindow ? { contextWindow } : {}), ...(compactAt ? { compactAt } : {}) });
		}
	});
}

export function childDisposer(session: Pick<AgentSession, "extensionRunner" | "dispose">, unsubscribe: () => void, guard: { dispose(): void }, gate: PromptGate): () => Promise<void> {
	let disposed: Promise<void> | null = null;
	return () => disposed ??= (async () => {
		// Pi's dispose takes away the listener that stops a run at its start; a prompt in flight would then run unseen.
		if (gate.busy()) await gate.shut().catch(() => undefined);
		// SDK disposal can skip or time out extension shutdown handlers.
		guard.dispose();
		unsubscribe();
		// Pi's own hosts let extensions release watchers and timers before disposing.
		const runner = session.extensionRunner as { hasHandlers?(name: string): boolean; emit?(event: unknown): Promise<unknown> } | undefined;
		if (runner?.hasHandlers?.("session_shutdown")) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					runner.emit!({ type: "session_shutdown", reason: "quit" }).catch(() => undefined),
					new Promise<void>((resolve) => { timer = setTimeout(resolve, SHUTDOWN_TIMEOUT_MS); timer.unref?.(); }),
				]);
			} finally { if (timer) clearTimeout(timer); }
		}
		session.dispose();
	})();
}

/** The assistant message being streamed, until it ends and joins the session's messages. */
function watchStreaming(session: AgentSession): { current: () => unknown; stop: () => void } {
	let current: unknown;
	const stop = session.subscribe((event) => {
		const e = event as { type: string; message?: { role?: string } };
		if ((e.type === "message_start" || e.type === "message_update") && e.message?.role === "assistant") current = e.message;
		else if (e.type === "message_end" || e.type === "agent_end") current = undefined;
	});
	return { current: () => current, stop };
}

/** The tool calls of the turn that have not ended; Pi runs a turn's calls in parallel. */
const pendingCalls = (session: AgentSession): number => (session.agent as { state?: { pendingToolCalls?: ReadonlySet<string> } }).state?.pendingToolCalls?.size ?? 0;

function handleFor(session: AgentSession, hooks: ChildHooks, context: ChildContext, guard: ReturnType<typeof createChildRateLimitGuard>, record: AgentRecord, gateError: GateError): ChildHandle {
	const streaming = watchStreaming(session);
	const unwatch = watchChild(session, hooks, context, record);
	const gate = promptGate(session, gateError);
	const dispose = childDisposer(session, () => { streaming.stop(); unwatch(); }, guard, gate);
	const held: string[] = [];
	const turnEnd = endAtTurn(session, hooks, held);
	return {
		sessionFile: session.sessionFile,
		async prompt(text) {
			turnEnd.reset();
			// Main can be idle while a child streams; Idle GC must not pause the process under it.
			const release = holdBusy();
			try {
				await gate.prompt(text);
			} finally {
				release();
			}
			const failure = guard.failure();
			if (failure) throw new Error(failure);
			const last = [...session.messages].reverse().find((message) => (message as AssistantLike).role === "assistant") as AssistantLike | undefined;
			if (last?.stopReason === "error") throw new Error(last.errorMessage || "The model returned an error.");
		},
		steer(text) {
			// A run that ended at a turn for a swap reads nothing more here, nor does one that wraps up at its budget: its next run does.
			if (turnEnd.ending() || hooks.wrapUp?.() !== undefined) held.push(text);
			else gate.steer(text);
		},
		abort: () => gate.abort(),
		planLimit: () => guard.planLimit(),
		steering: () => gate.steering(),
		toolsRunning: () => pendingCalls(session) > 0,
		lastText: () => session.getLastAssistantText(),
		messages: () => session.messages,
		streaming: streaming.current,
		tool: (name) => session.getToolDefinition(name),
		takeQueued() {
			const kept = held.splice(0);
			const agent = session.agent as { hasQueuedMessages?: () => boolean };
			if (agent.hasQueuedMessages?.() !== true) return kept;
			const { steering, followUp } = session.clearQueue();
			return [...kept, ...steering, ...followUp];
		},
		dispose,
	};
}
