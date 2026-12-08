import assert from "node:assert/strict";
import { test } from "node:test";
import { commandEnv, launchArgs, SHELL_COMMAND_ENV } from "../lib/shell-jobs-launch.ts";

test("a shell that reads its command from the environment gets it there, not as an argument", () => {
	const env = { shell: "C:/Windows/System32/bash.exe", args: ["-c", "runner"], commandTransport: "env" as const };
	assert.deepEqual(launchArgs(env, "echo hi", undefined), ["-c", "runner"]);
	assert.deepEqual(commandEnv(env, "echo hi", "set -e"), { [SHELL_COMMAND_ENV]: "set -e\necho hi" });
	const argv = { shell: "/bin/bash", args: ["-c"] };
	assert.deepEqual(launchArgs(argv, "echo hi", undefined), ["-c", "echo hi"]);
	assert.deepEqual(commandEnv(argv, "echo hi", undefined), {});
	assert.equal(SHELL_COMMAND_ENV, "PI_BASH_COMMAND", "Pi's name for it");
});
