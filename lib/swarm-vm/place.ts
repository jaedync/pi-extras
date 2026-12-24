/**
 * A swarm worker's shell and read tools when it works in the run's VM. Each is
 * Pi's own tool with the VM under it. A path that only the host has, such as a
 * skill, is read on the host, where the read guard decides (child.ts).
 */
import { createReadStream } from "node:fs";
import { tmpdir } from "node:os";
import { basename, posix } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { realTarget, toolPlaces, within } from "../subagents/worktree.ts";
import { grepInVm } from "./grep.ts";
import type { MachineWorker } from "./machine.ts";
import { bashOperations, findOperations, lsOperations, readOperations } from "./tools.ts";

type Sdk = typeof import("@earendil-works/pi-coding-agent");

/** What a worker has in the VM. */
export interface VmPlace {
	readonly home: string;
	readonly bash: ToolDefinition;
	/** Those of Pi's read tools that `names` holds. */
	tools(names: ReadonlySet<string>): ToolDefinition[];
	/** Whether a tool's `path` names a place that only the VM has: the worker's home folder, or its /tmp. */
	holds(path: string): boolean;
}

/** The VM's own folders for workers. */
const OWN = ["/w", "/tmp"];
const HOME = /^@?~(?=\/|$)/;

export interface PlaceInput {
	readonly cwd: string;
	/** The repositories that the VM has. */
	readonly work: readonly string[];
	/** Whether a tool's `path` names something that only the host has for this worker. */
	onHost(path: string): boolean;
}

export function vmPlace(sdk: Sdk, worker: MachineWorker, { cwd, work, onHost: named }: PlaceInput): VmPlace {
	// A repository can be a skill's folder too: its files are read in the VM, where those that git ignores are not.
	const inWork = (path: string): boolean => toolPlaces(cwd, path).some((each) => work.some((dir) => within(realTarget(dir), realTarget(each))));
	const onHost = (path: string): boolean => named(path) && !inWork(path);
	const holds = (path: string): boolean => {
		const whole = posix.resolve(cwd, path.replace(/^@/, ""));
		return (HOME.test(path) && !onHost(path)) || OWN.some((dir) => whole === dir || whole.startsWith(`${dir}/`));
	};
	const all: Record<string, () => ToolDefinition> = {
		read: () => elsewhere(inVm(sdk.createReadToolDefinition(cwd, { operations: readOperations(worker) }) as ToolDefinition, worker), sdk.createReadToolDefinition(cwd) as ToolDefinition, (path) => !holds(path) && onHost(path)),
		ls: () => inVm(sdk.createLsToolDefinition(cwd, { operations: lsOperations(worker) }) as ToolDefinition, worker),
		find: () => inVm(sdk.createFindToolDefinition(cwd, { operations: findOperations(worker) }) as ToolDefinition, worker),
		grep: () => inVm(grepInVm(sdk.createGrepToolDefinition(cwd) as ToolDefinition, worker, cwd), worker),
	};
	return {
		home: worker.home, holds,
		bash: withGuideline(keepingOutput(sdk.createBashToolDefinition(cwd, { operations: bashOperations(worker) }) as ToolDefinition, worker)),
		tools: (names) => Object.entries(all).filter(([name]) => names.has(name)).map(([, make]) => make()),
	};
}

const withGuideline = (definition: ToolDefinition): ToolDefinition => ({
	...definition,
	promptGuidelines: [...(definition.promptGuidelines ?? []), "A bash call waits for its background processes unless their output goes to a file: start a server with `command >~/server.log 2>&1 &`, and stop it when you are done."],
});

/** The tool with `~` as the worker's own home folder, not the user's. */
function inVm(definition: ToolDefinition, worker: MachineWorker): ToolDefinition {
	return {
		...definition,
		execute: (id, params, ...rest) => {
			const { path } = params as { path?: unknown };
			return definition.execute(id, typeof path === "string" ? { ...params as object, path: path.replace(HOME, worker.home) } : params, ...rest);
		},
	};
}

/** `definition`, or `other` for a path that `takes` it there. */
function elsewhere(definition: ToolDefinition, other: ToolDefinition, takes: (path: string) => boolean): ToolDefinition {
	return {
		...definition,
		execute: (id, params, ...rest) => {
			const { path } = params as { path?: unknown };
			return (typeof path === "string" && takes(path) ? other : definition).execute(id, params, ...rest);
		},
	};
}

const LONG_OUTPUT = /^pi-(?:bash|output)-[0-9a-f]{16}\.log$/;
/** Pi's line about that file in the message of a failed command. The command's own output comes before it. */
const SAID = /\n\n\[Showing [^\n]*Full output: ([^\]\n]+)\]\n\nCommand [^\n]*$/;

/** Bash whose file for a long output, which Pi writes on the host, is in the worker's home folder. */
function keepingOutput(definition: ToolDefinition, worker: MachineWorker): ToolDefinition {
	const kept = async (file: string): Promise<(text: string) => string> => {
		const same = (text: string): string => text;
		if (!LONG_OUTPUT.test(basename(file)) || file !== posix.join(tmpdir(), basename(file))) return same;
		const target = `${worker.home}/tmp/${basename(file)}`;
		try {
			const { exitCode } = await worker.run(["bash", "-c", 'cat > "$1"', "bash", target], { cwd: worker.home, stdin: createReadStream(file) });
			return exitCode === 0 ? (text) => text.replaceAll(file, target) : same;
		} catch (error) {
			// The command's own result counts for more than the file that repeats it.
			return (text) => `${text}\n(The file with the full output did not reach the VM: ${error instanceof Error ? error.message : String(error)})`;
		}
	};
	return {
		...definition,
		async execute(...call) {
			try {
				const result = await definition.execute(...call);
				const path = (result.details as { fullOutputPath?: string } | undefined)?.fullOutputPath;
				if (!path) return result;
				const change = await kept(path);
				// In codemode a script gets the path in `structuredContent` too.
				const { structuredContent } = result as { structuredContent?: { full_output_path?: string } };
				return {
					...result, details: { ...result.details as object, fullOutputPath: change(path) },
					...(structuredContent?.full_output_path ? { structuredContent: { ...structuredContent, full_output_path: change(path) } } : {}),
					content: result.content.map((part) => (part.type === "text" ? { ...part, text: change(part.text) } : part)),
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : "";
				const said = SAID.exec(message)?.[1];
				throw said === undefined ? error : new Error((await kept(said))(message), { cause: error });
			}
		},
	};
}
