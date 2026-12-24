/**
 * /swarm vm: whether runs get a VM, and the setup that installs it, turns it
 * off, or deletes it. In a terminal the setup works in the background; a
 * print or JSON session waits for it.
 */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { readSection, updateSection } from "../extras-config.ts";
import { isHeadless } from "../subagents/headless.ts";
import { shownPath } from "../subagents/reach.ts";
import { megabytes, removeVm, setupVm, unsupported } from "../swarm-vm/install.ts";
import { openVm } from "../swarm-vm/machines.ts";
import { IMAGES, installedVm, vmStore } from "../swarm-vm/release.ts";

type Json = Record<string, unknown>;
export interface VmCommandDeps {
	/** Whether a run is live here: its VM uses the installed files. */
	readonly busy: () => boolean;
	/** Tests replace the rest. */
	readonly read?: () => Json;
	readonly update?: (change: (section: Json) => Json) => void;
	readonly setup?: typeof setupVm;
	readonly remove?: typeof removeVm;
	readonly installed?: () => boolean;
	/** The folder of an open VM of any session. */
	readonly openVm?: () => Promise<string | undefined>;
}
export type VmContext = Pick<ExtensionCommandContext, "ui"> & { readonly mode?: string };

export const VM_VERBS = ["setup", "off", "remove"] as const;
const STATUS = "swarm-vm";
const USAGE = "Usage: /swarm vm shows the state, /swarm vm setup installs the VM and turns it on, /swarm vm off turns it off, /swarm vm remove deletes its files as well.";
const textOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isRecord = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
/** The user's own Gondolin or image, which no command changes. */
const isOwn = (vm: unknown): boolean => isRecord(vm) && (vm.gondolin !== undefined || vm.image !== undefined);

export class VmCommand {
	private readonly deps: Required<VmCommandDeps>;
	private working?: { readonly stop: AbortController; readonly done: Promise<void> };

	constructor(deps: VmCommandDeps) {
		this.deps = {
			read: () => readSection("swarm"), update: (change) => { updateSection("swarm", change); },
			setup: setupVm, remove: removeVm, installed: () => installedVm() !== undefined, openVm, ...deps,
		};
	}

	async run(verb: string | undefined, ctx: VmContext): Promise<void> {
		const say = (message: string, kind: "info" | "warning" = "info"): void => ctx.ui.notify(message, kind);
		if (!verb) return say(this.state());
		if (!VM_VERBS.some((each) => each === verb)) return say(USAGE, "warning");
		if (isOwn(this.deps.read().vm)) return say("swarm.vm in pi-extras.json names folders of your own, so this command leaves it as it is. Delete swarm.vm there to use the VM that pi-extras installs.", "warning");
		if (verb === "setup") return this.setup(ctx, say);
		const stopped = await this.stop();
		if (stopped) ctx.ui.setStatus(STATUS, undefined);
		if (verb === "remove" && this.deps.busy()) return say("A swarm run is live and may use the VM. Run this again when it has ended.", "warning");
		const open = verb === "remove" ? await this.deps.openVm() : undefined;
		if (open) return say(`A swarm run of another Pi session uses the VM, in ${shownPath(open)}. Run this again when it has ended.`, "warning");
		this.turn(false);
		if (verb === "off") return say(`${stopped ? "The setup stopped. " : ""}New swarm runs get no VM; their workers use the read-only sandbox on this machine.`);
		if (!(await this.deps.remove())) return say("New swarm runs get no VM. Its files are still there, because another Pi session sets it up now.", "warning");
		say("New swarm runs get no VM, and its files are deleted.");
	}

	/** Stops a setup that is at work; gives whether there was one. */
	async stop(): Promise<boolean> {
		if (!this.working) return false;
		this.working.stop.abort(new Error("stopped"));
		await this.working.done;
		return true;
	}

	private state(): string {
		const { vm } = this.deps.read();
		if (this.working) return "The setup of the swarm VM is at work. /swarm vm off stops it.";
		if (isOwn(vm)) return isRecord(vm) && vm.enabled === false ? "Swarm runs get no VM: swarm.vm in pi-extras.json has enabled: false." : "Swarm runs get a VM from the folders that swarm.vm in pi-extras.json names.";
		const [on, there] = [vm === true || (isRecord(vm) && vm.enabled !== false), this.deps.installed()];
		if (on && there) return `Swarm runs get a VM. Its files are in ${shownPath(vmStore())}. /swarm vm off turns it off.`;
		if (on) return "swarm.vm is on, but the VM of this version of pi-extras is not installed. Run /swarm vm setup.";
		const problem = unsupported(process.arch, process.platform);
		return problem ?? `Swarm runs get no VM. /swarm vm setup ${there ? "turns it on; its files are here already" : `installs it: ${sizes()}`}.`;
	}

	/** Changes the setting, and keeps the memory that the user gave the VM. Folders that the user named meanwhile stay; then it gives false. */
	private turn(on: boolean): boolean {
		let own = false;
		this.deps.update((section) => {
			const { vm, ...rest } = section;
			own = isOwn(vm);
			if (own) return section;
			const kept = isRecord(vm) && vm.memoryMb !== undefined ? { memoryMb: vm.memoryMb } : undefined;
			if (on) return { ...rest, vm: kept ?? true };
			return kept ? { ...rest, vm: { ...kept, enabled: false } } : rest;
		});
		return !own;
	}

	private async setup(ctx: VmContext, say: (message: string, kind?: "info" | "warning") => void): Promise<void> {
		if (this.working) return say("The setup is at work already. /swarm vm off stops it.");
		const stop = new AbortController();
		const headless = isHeadless(ctx.mode);
		if (!this.deps.installed()) say(`The setup of the swarm VM began: ${sizes()}.${headless ? "" : " You can go on with your work; /swarm vm off stops it."}`);
		const work = async (): Promise<void> => {
			try {
				await this.deps.setup({ signal: stop.signal, say: (step) => ctx.ui.setStatus(STATUS, `swarm VM: ${step}`) });
				const mine = this.turn(true);
				ctx.ui.setStatus(STATUS, undefined);
				if (!mine) return say("The swarm VM works, but swarm.vm in pi-extras.json now names folders of your own, so runs use those.");
				say("The swarm VM works. From now on, the shells and read tools of a run's workers use it. /swarm vm off turns it off.");
			} catch (error) {
				// After a stop, the one who stopped it says so, and the session may be gone.
				if (stop.signal.aborted) return;
				ctx.ui.setStatus(STATUS, undefined);
				say(`The setup of the swarm VM failed. ${textOf(error)}`, "warning");
			}
		};
		const done = work().finally(() => { this.working = undefined; });
		this.working = { stop, done };
		if (headless) await done;
	}
}

function sizes(): string {
	const image = IMAGES[process.arch];
	return image ? `a download of about ${megabytes(image.bytes + PACKAGE_BYTES)}, and ${megabytes(image.disk + PACKAGE_DISK)} on disk` : "";
}
/** What npm adds: the package with the engine for this machine. */
const PACKAGE_BYTES = 12_000_000, PACKAGE_DISK = 40_000_000;
