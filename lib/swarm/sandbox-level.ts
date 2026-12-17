/**
 * What keeps the swarm script's process in, on this host, in words for the
 * approval card: "process + namespaces + cgroup". The process part (Node's
 * permission model) is always there; namespaces and the cgroup need Linux
 * with unprivileged user namespaces and a user systemd (sandbox.ts).
 *
 * The network is the one part that must be closed for a run to start, and
 * only the permission model of Node 25.3 and later closes it. A network
 * namespace closes IP and abstract sockets, but not a Unix socket with a path,
 * such as the user's D-Bus, through which escaped code could ask systemd to
 * start any command (review M2 round 1, H1). Below Node 25.3 the run is refused
 * unless `swarm.allowReducedSandbox` says otherwise (M2, fail closed).
 */
import { cgroupMemoryMb, DEFAULT_MEMORY_MB, type HostPrograms, SCRIPT_TASKS_MAX } from "./sandbox.ts";

/**
 * The first Node release whose permission model refuses the network, Unix
 * sockets included: 25.0 let a Unix socket connect pass until the security
 * release 25.3.0 (CVE-2026-21636; review M2 round 2).
 */
export const NODE_NETWORK_PERMISSION = { major: 25, minor: 3 } as const;
const NETWORK_TEXT = `${NODE_NETWORK_PERMISSION.major}.${NODE_NETWORK_PERMISSION.minor}`;

export interface SandboxLevel {
	/** The parts, for the card: "process + namespaces + cgroup". */
	readonly text: string;
	/** What each part is. */
	readonly detail: string;
	/** Whether the script's process can't reach the network. */
	readonly network: boolean;
	/** What this host's sandbox lacks, for card warnings. */
	readonly gaps: readonly string[];
	/** The Node version the script's process runs, as major.minor. */
	readonly node: string;
}

/** Whether `version` is at least NODE_NETWORK_PERMISSION; and the version as major.minor. */
function nodeVersion(version: string): { text: string; network: boolean } {
	const [major = 0, minor = 0] = version.split(".").map((part) => Number(part) || 0);
	const { major: needMajor, minor: needMinor } = NODE_NETWORK_PERMISSION;
	return { text: `${major}.${minor}`, network: major > needMajor || (major === needMajor && minor >= needMinor) };
}

export function sandboxLevel(programs: HostPrograms, platform: string = process.platform, version: string = process.versions.node, memoryMb = DEFAULT_MEMORY_MB): SandboxLevel {
	const { text: node, network: nodeNet } = nodeVersion(version);
	const namespaces = platform === "linux" && programs.unshare !== undefined;
	const cgroup = platform === "linux" && programs.systemdRun !== undefined && programs.runtimeDir !== undefined;
	const detail = [
		`Node ${node} permission model${nodeNet ? " with no network" : ""}`,
		...(namespaces ? ["user, network and process namespaces"] : []),
		...(cgroup ? [`cgroup of ${cgroupMemoryMb(memoryMb)} MB and ${SCRIPT_TASKS_MAX} tasks`] : []),
	];
	const gaps = [
		...(namespaces ? [] : ["no namespaces: code that escaped the script's context shares this host's process list"]),
		...(cgroup ? [] : ["no cgroup: memory outside the script's heap has no limit"]),
		...(nodeNet ? [] : [`Node ${node}'s permission model does not cover the network or local sockets (such as the user's D-Bus)`]),
		...wrapperGaps(programs, platform, cgroup),
	];
	return { text: ["process", ...(namespaces ? ["namespaces"] : []), ...(cgroup ? ["cgroup"] : [])].join(" + "), detail: detail.join("; "), network: nodeNet, gaps, node };
}

/** The small wrappers this host lacks (review M2 round 1, L4): each takes away one guard, none opens the network. */
function wrapperGaps(programs: HostPrograms, platform: string, cgroup: boolean): string[] {
	if (platform === "win32") return [];
	return [
		...(platform === "linux" && !programs.setpriv ? ["no setpriv: the script's process may outlive Pi when Pi is killed"] : []),
		...(programs.sh ? [] : ["no /bin/sh: a script that runs out of memory may write a core file"]),
		...(programs.env || !cgroup ? [] : ["no env: the script's process keeps Pi's runtime folder in its environment"]),
	];
}

/** Why a run may not start on this host, or undefined when it may. */
export function reducedSandboxRefusal(level: SandboxLevel, allowReduced: boolean): string | undefined {
	if (level.network || allowReduced) return undefined;
	return `This Pi runs Node ${level.node}, so the swarm script's process could reach the network and local sockets such as the user's D-Bus (sandbox: ${level.text}). Run Pi on Node ${NETWORK_TEXT} or later. To run anyway, set swarm.allowReducedSandbox to true in pi-extras.json.`;
}
