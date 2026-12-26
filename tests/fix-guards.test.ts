import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const INSTALL_HINT = "uv tool install -e ~/dev/fix-guards";

function isExternalCi(): boolean {
	return (
		process.env.GITHUB_ACTIONS === "true" ||
		process.env.GITLAB_CI === "true" ||
		process.env.BUILDKITE === "true"
	);
}

function candidateHomeDirs(): string[] {
	const homes = [homedir()];
	try {
		const realHome = userInfo().homedir;
		if (realHome && !homes.includes(realHome)) homes.push(realHome);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
	}
	return homes;
}

function findFixguardBinary(): string | undefined {
	const names = process.platform === "win32" ? ["fixguard.exe", "fixguard"] : ["fixguard"];
	const dirs: string[] = [];
	if (process.env.PATH) {
		dirs.push(...process.env.PATH.split(delimiter).filter(Boolean));
	}
	for (const home of candidateHomeDirs()) {
		dirs.push(join(home, ".local", "bin"));
	}
	for (const dir of dirs) {
		for (const name of names) {
			const candidate = join(dir, name);
			if (existsSync(candidate)) return candidate;
		}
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
			if (isExternalCi()) {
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
			if (isExternalCi()) {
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
			assert.match(bite.output, /FAIL ts-test-fixed-sleep: tests[\\/]sample\.test\.ts/);

			writeFileSync(sampleFile, cleanSource, "utf8");
			const recovered = runFixguard(bin, ["--root", tmpDir], tmpDir);
			assert.equal(recovered.status, 0, recovered.output);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
