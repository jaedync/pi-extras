/**
 * Which program runs the VM: the krun runner that npm installed beside the
 * Gondolin package, else QEMU.
 */
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { runCommand } from "../auto-update/run.ts";
import { errorCode } from "../subagents/worktree.ts";

export type Engine = { readonly vmm: "krun"; readonly krunRunnerPath: string } | { readonly vmm: "qemu" };

export interface Host {
	readonly platform: NodeJS.Platform;
	readonly cpu: string;
	/** Whether this user can open /dev/kvm. */
	readonly kvm: () => boolean;
	/** Whether a program starts here: a prebuilt one does not on every Linux. */
	readonly starts: (program: string) => Promise<boolean>;
}

const START_MS = 10_000;

export const thisHost: Host = {
	platform: process.platform, cpu: process.arch,
	kvm: () => {
		try { accessSync("/dev/kvm", constants.R_OK | constants.W_OK); return true; } catch (error) {
			if (["ENOENT", "EACCES", "EPERM"].includes(errorCode(error) ?? "")) return false;
			throw error;
		}
	},
	starts: async (program) => (await runCommand(program, ["--version"], { cwd: "/", timeoutMs: START_MS })).code === 0,
};

/** The runner that belongs to the package in `gondolin`, or undefined: npm has none for a Linux arm64 or an Intel Mac. */
async function runnerOf(gondolin: string, { platform, cpu, starts }: Host): Promise<string | undefined> {
	try {
		const found = createRequire(join(gondolin, "package.json")).resolve(`@earendil-works/gondolin-krun-runner-${platform}-${cpu}/package.json`);
		const runner = join(dirname(found), "bin", "gondolin-krun-runner");
		return existsSync(runner) && await starts(runner) ? runner : undefined;
	} catch (error) {
		if (errorCode(error) === "MODULE_NOT_FOUND") return undefined;
		throw error;
	}
}

const ARCH: Readonly<Record<string, string>> = { arm64: "aarch64", x64: "x86_64" };

/** An image of the user's own can lack the kernel that krun needs, or be for another processor. */
function fitsKrun(image: string, cpu: string): boolean {
	const manifest = join(image, "manifest.json");
	if (!existsSync(manifest)) return false;
	const { assets, config } = JSON.parse(readFileSync(manifest, "utf8")) as { assets?: { krunKernel?: unknown }; config?: { arch?: unknown } };
	return typeof assets?.krunKernel === "string" && (config?.arch === undefined || config.arch === ARCH[cpu]);
}

export async function engineFor(gondolin: string, image: string, host: Host = thisHost): Promise<Engine> {
	const usable = fitsKrun(image, host.cpu) && (host.platform !== "linux" || host.kvm());
	const krunRunnerPath = usable ? await runnerOf(gondolin, host) : undefined;
	return krunRunnerPath === undefined ? { vmm: "qemu" } : { vmm: "krun", krunRunnerPath };
}

/** What the user can do about a VM that did not start here, or nothing. */
export async function engineHint(gondolin: string, host: Host = thisHost): Promise<string> {
	const qemu = `qemu-system-${ARCH[host.cpu] ?? host.cpu}`;
	const kvm = host.platform !== "linux" || host.kvm();
	const parts = [
		...(kvm ? [] : ["Your user can't open /dev/kvm. On most systems, add your user to the group kvm, and log in again. Without it the VM is slow, and needs QEMU."]),
		...(kvm && await runnerOf(gondolin, host) ? [] : [`Without krun the VM needs the program ${qemu}: install QEMU.`]),
	];
	return parts.length ? `\n${parts.join(" ")}` : "";
}
