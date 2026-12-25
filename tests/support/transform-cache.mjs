import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agentRoot } from "./pi-runtime.mjs";

// Pi transforms each TypeScript file of an extension with jiti (Babel) and caches the result in `$TMPDIR/jiti`. A test
// that gives Pi a new TMPDIR pays the whole transform again: for all of pi-extras 40 s of CPU, 51 to 62 s on a loaded
// op01. jiti names each cached file by its path and checks its content, so one cache can serve every run of this checkout.

const versionOf = (packageJson) => (existsSync(packageJson) ? JSON.parse(readFileSync(packageJson, "utf8")).version : undefined);

// jiti's key holds the source and its own format version, not the Babel setup or Pi's options: a Pi or jiti upgrade
// gets a new folder. Pi nests jiti, or npm hoists it next to the scope folder.
function cacheName() {
	const pi = versionOf(join(agentRoot, "package.json"));
	if (!pi) throw new Error(`Cannot read the Pi version at ${agentRoot}`);
	const jiti = [join(agentRoot, "node_modules", "jiti"), join(agentRoot, "..", "..", "jiti")].map((dir) => versionOf(join(dir, "package.json"))).find(Boolean);
	return `pi-extras-test-jiti-pi-${pi}${jiti ? `-jiti-${jiti}` : ""}`;
}

const DEFAULT_CACHE_ROOT = fileURLToPath(new URL("../../node_modules/.cache/", import.meta.url));
const CACHE_ROOT = process.env.PI_TEST_CACHE_DIR ? resolve(process.env.PI_TEST_CACHE_DIR) : DEFAULT_CACHE_ROOT;

export const TEST_TRANSFORM_CACHE = join(CACHE_ROOT, cacheName());

/** Makes `<tmpDir>/jiti` a link to the checkout's transform cache, so a new TMPDIR keeps a warm cache. */
export function linkTransformCache(tmpDir) {
	mkdirSync(TEST_TRANSFORM_CACHE, { recursive: true });
	symlinkSync(TEST_TRANSFORM_CACHE, join(tmpDir, "jiti"), "dir");
}

/**
 * Removes the cached transforms of the files under `root`, a copy of the package that is about to go: jiti names them by
 * their path, so no later run reads them. Each copy left 700 files in `/tmp/jiti`, which is memory on op01.
 */
export function dropTransforms(root) {
	const cache = join(tmpdir(), "jiti");
	for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const path = join(entry.parentPath, entry.name);
		const hash = createHash("md5").update(path).digest("hex").slice(0, 8);
		for (const interop of ["", ".i"]) rmSync(join(cache, `${basename(dirname(path))}-${parse(path).name}${interop}.${hash}.mjs`), { force: true });
	}
}
