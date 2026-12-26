import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const INSTALL_HINT = "uv tool install -e ~/dev/fix-guards";

function findFixguardBinary(): string | undefined {
	const localBin = join(homedir(), ".local", "bin", "fixguard");
	if (existsSync(localBin)) {
		return localBin;
	}
	const probe = spawnSync("which", ["fixguard"], { encoding: "utf8" });
	if (probe.status === 0) {
		const resolved = probe.stdout.trim();
		if (resolved.length > 0) return resolved;
	}
	return undefined;
}

function runFixguard(bin: string, args: string[], cwd: string): { status: number; output: string } {
	const result = spawnSync(bin, args, {
		cwd,
		encoding: "utf8",
	});
	if (result.error) {
		throw result.error;
	}
	return {
		status: result.status ?? 1,
		output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
	};
}

describe("fix-guards slop ratchet", () => {
	it("passes rule tests and repository baseline with zero regressions", (t) => {
		const bin = findFixguardBinary();
		if (!bin) {
			if (process.env.CI === "true") {
				t.skip("fixguard binary is not installed in external CI");
				return;
			}
			assert.fail(`fixguard is not installed. Install it with: ${INSTALL_HINT}`);
		}
		const res = runFixguard(bin, ["--test", "--root", REPO_ROOT], REPO_ROOT);
		assert.equal(res.status, 0, res.output);
	});

	it("bites with exit 1 on a deliberate violation and exits 0 on clean code", (t) => {
		const bin = findFixguardBinary();
		if (!bin) {
			if (process.env.CI === "true") {
				t.skip("fixguard binary is not installed in external CI");
				return;
			}
			assert.fail(`fixguard is not installed. Install it with: ${INSTALL_HINT}`);
		}
		const tmpDir = mkdtempSync(join(tmpdir(), "pi-extras-fixguard-bite-"));
		try {
			const guardDir = join(tmpDir, "lint", "fix-guards");
			const testDir = join(tmpDir, "tests");
			mkdirSync(guardDir, { recursive: true });
			mkdirSync(testDir, { recursive: true });
			copyFileSync(
				join(REPO_ROOT, "lint", "fix-guards", "fixguard.toml"),
				join(guardDir, "fixguard.toml"),
			);
			const sampleFile = join(testDir, "sample.test.ts");
			const cleanSource = "export async function ok(): Promise<number> {\n\treturn 42;\n}\n";
			writeFileSync(sampleFile, cleanSource, "utf8");

			const init = runFixguard(bin, ["--update", "--root", tmpDir], tmpDir);
			assert.equal(init.status, 0, init.output);

			const clean = runFixguard(bin, ["--root", tmpDir], tmpDir);
			assert.equal(clean.status, 0, clean.output);

			const badSource =
				"export async function bad(): Promise<void> {\n\tawait new Promise((r) => setTimeout(r, 25));\n}\n";
			writeFileSync(sampleFile, badSource, "utf8");
			const bite = runFixguard(bin, ["--root", tmpDir], tmpDir);
			assert.equal(bite.status, 1, `expected exit 1 on violation, got:\n${bite.output}`);
			assert.match(bite.output, /FAIL ts-test-fixed-sleep: tests\/sample\.test\.ts/);

			writeFileSync(sampleFile, cleanSource, "utf8");
			const recovered = runFixguard(bin, ["--root", tmpDir], tmpDir);
			assert.equal(recovered.status, 0, recovered.output);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
