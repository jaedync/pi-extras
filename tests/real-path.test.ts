import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { realTarget } from "../lib/real-path.ts";

test("realTarget terminates on a dangling symlink cycle instead of overflowing the stack", { skip: process.platform === "win32" }, () => {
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
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
