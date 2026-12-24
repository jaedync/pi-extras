/**
 * The VM that `/swarm vm setup` installs: which files, and where they lie.
 * Each version has a folder of its own that appears whole, so a folder that
 * is there is complete.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** A file of the image's release on GitHub (scripts/swarm-image/build.sh). */
export interface ImageFile {
	readonly sha256: string;
	readonly bytes: number;
	/** Its size when it is unpacked. */
	readonly disk: number;
}

export const IMAGE_RELEASE = "swarm-image-1";
export const GONDOLIN_VERSION = "0.15.0";
/** By the processor, as Node names it. */
export const IMAGES: Readonly<Record<string, ImageFile>> = {
	x64: { sha256: "b80cba3537487e26e7c100250c9030176984f5a448c50e261d2cc6b347e17ebe", bytes: 244_996_265, disk: 1_026_437_756 },
	arm64: { sha256: "862929d1838a760ba4caf18a34f84b4b21b006eb4179d9b856e8eefa90a44824", bytes: 228_738_993, disk: 1_028_613_391 },
};
const HOST = "https://github.com/jaedync/pi-extras/releases/download";

export const imageName = (cpu: string): string => `${IMAGE_RELEASE}-${cpu}`;
/** `PI_EXTRAS_SWARM_VM_URL` names a copy of the release's files elsewhere; their checksums stay the same. */
export const imageUrl = (cpu: string, env: NodeJS.ProcessEnv = process.env): string =>
	`${(env.PI_EXTRAS_SWARM_VM_URL || `${HOST}/${IMAGE_RELEASE}`).replace(/\/+$/, "")}/${imageName(cpu)}.tar.zst`;

/** The folder with what setup installs, for all of the user's sessions. */
export const vmStore = (env: NodeJS.ProcessEnv = process.env): string => join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "pi-extras", "swarm-vm");

export interface VmFolders { readonly gondolin: string; readonly image: string }

/** The package's own folder inside the one that npm fills. */
export const gondolinIn = (folder: string): string => join(folder, "node_modules", "@earendil-works", "gondolin");

/** The names of the two folders that this version of pi-extras uses. A home folder can serve several machines, so they name the machine's kind. */
export const folderNames = (cpu: string, platform: string = process.platform): VmFolders => ({ gondolin: `gondolin-${GONDOLIN_VERSION}-${platform}-${cpu}`, image: imageName(cpu) });

/** What setup makes in its folder; all else there is not its own, and stays. */
const MADE = /^(?:new-)?(?:gondolin-\d+\.\d+\.\d+|swarm-image-\d+)-/;
export const isMade = (name: string): boolean => MADE.test(name);
/** Made by setup, and of no use to this version of pi-extras on any machine. */
export const isOld = (name: string): boolean => isMade(name) && !name.startsWith(`gondolin-${GONDOLIN_VERSION}-`) && !name.startsWith(`${IMAGE_RELEASE}-`);

/** What setup installed for this version of pi-extras, or undefined. */
export function installedVm(store = vmStore(), cpu: string = process.arch, platform: string = process.platform): VmFolders | undefined {
	const names = folderNames(cpu, platform);
	const found = { gondolin: gondolinIn(join(store, names.gondolin)), image: join(store, names.image) };
	return existsSync(found.gondolin) && existsSync(found.image) ? found : undefined;
}
