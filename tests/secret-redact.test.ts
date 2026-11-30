import { test } from "node:test";
import assert from "node:assert/strict";
import { redactSecrets } from "../lib/secret-redact.ts";
import { sanitize } from "../lib/auto-update/run.ts";

test("redactSecrets replaces well-known credential shapes and counts them", () => {
	const samples = [
		"gh" + "p_abcdefghijklmnopqrstuvwxyz0123456789",
		"gi" + "thub_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz",
		"sk" + "-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
		"sk" + "-proj-abcdefghijklmnopqrstuvwxyz0123",
		"xo" + "xb-1234567890-abcdefghij",
		"AK" + "IAABCDEFGHIJKLMNOP",
		"hf" + "_abcdefghijklmnopqrstuvwxyzABCDEFGH",
		"ey" + "JhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
	];
	for (const secret of samples) {
		const { text, count } = redactSecrets(`before ${secret} after`);
		assert.ok(!text.includes(secret), `${secret} stays in ${text}`);
		assert.ok(text.startsWith("before ") && text.endsWith(" after"), text);
		assert.equal(count, 1, secret);
	}
});

test("redactSecrets removes key=value secrets, bearer headers, URL passwords and private key blocks", () => {
	const cases: [string, string][] = [
		["export API_" + "KEY=abcd1234" + "efgh5678", "abcd1234" + "efgh5678"],
		["pass" + "word: hunter2" + "hunter2", "hunter2" + "hunter2"],
		["Authorization: Bearer abc.def.ghi-123456", "abc.def.ghi-123456"],
		["git clone https://user:s3cretpass@example.com/r.git", "s3cretpass"],
		["-----BEGIN OPENSSH " + "PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----", "b3" + "BlbnNzaC1rZXktdjEAAAAA"],
	];
	for (const [input, secret] of cases) {
		const { text, count } = redactSecrets(input);
		assert.ok(!text.includes(secret), `${secret} stays in ${text}`);
		assert.ok(count >= 1, input);
	}
});

test("redactSecrets removes the values of secret-named environment variables", () => {
	const env = { MY_SERVICE_TOKEN: "plainlookingvalue42", HOME: "/home/someone", SHORT_KEY: "abc" };
	const { text, count } = redactSecrets("the call sent plainlookingvalue42 to the server from /home/someone", env);
	assert.equal(text, "the call sent *** to the server from /home/someone");
	assert.equal(count, 1);
});

test("redactSecrets keeps ordinary tool error text", () => {
	const plain = [
		"artifact failed (refused by the safety scan): 2 finding(s). The matched text is not shown.",
		"Command timed out after 120 seconds",
		"SyntaxError: unexpected token in JSON at position 12",
		"cwd /srv/build/worktrees/x does not exist.",
		"commit 91c9232b1e0f and sha256 of the file",
	];
	for (const line of plain) assert.deepEqual(redactSecrets(line), { text: line, count: 0 });
});

test("auto-update sanitize still uses its own replacement shape", () => {
	assert.equal(sanitize("fatal: https://user:hunter2@github.com/a/b.git"), "fatal: https://***@github.com/a/b.git");
	assert.equal(sanitize("token ghp_abcdefghijklmnopqrstuvwxyz0123456789 here"), "token *** here");
});
