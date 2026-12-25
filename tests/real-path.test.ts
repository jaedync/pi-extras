import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { realTarget } from "../lib/real-path.ts";

test("realTarget terminates on a dangling symlink cycle and resolves deep missing paths under symlinks", { skip: process.platform === "win32" }, () => {
	const dir = mkdtempSync(join(tmpdir(), "real-path-cycle-"));
	try {
		const selfCycle = join(dir, "loop");
		symlinkSync("missing/../loop", selfCycle);
		assert.equal(realTarget(selfCycle), selfCycle);

		const a = join(dir, "a");
		const b = join(dir, "b");
		symlinkSync("missing/../b", a);
		symlinkSync("missing/../a", b);
		assert.equal(realTarget(a), a);

		const realBase = join(dir, "real-base");
		const linkBase = join(dir, "link-base");
		mkdirSync(realBase);
		symlinkSync(realBase, linkBase);
		const deepSuffix = Array.from({ length: 45 }, (_, i) => `d${i}`).join("/");
		assert.equal(realTarget(join(linkBase, deepSuffix)), join(realpathSync(realBase), deepSuffix));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
