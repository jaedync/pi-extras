/**
 * The case of 2026-12-31 with the real Postbox extension: a subagent's report
 * and a Postbox message come after the decision to restart. Postbox sends a
 * message again until a turn had it, so pi-extras does nothing for it. Needs a
 * Postbox checkout: PI_EXTRAS_POSTBOX=<checkout>/pi, and for a Postbox that
 * needs a later Pi than the pinned one PI_TEST_AGENT_ROOT (pi-runtime.mjs).
 */
import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { extrasConfig, removeScratch, scratch, until, waitingInBash } from "./support/reload-harness.mts";
import { pause, quitLast, startPi, told } from "./support/update-restart.mts";

const postbox = process.env.PI_EXTRAS_POSTBOX;
const MESSAGE = "postbox-reply", REPORT = "subagent-report";

afterEach(quitLast);
after(removeScratch);

for (const [registerMs, withReport, writes] of [[0, false, true], [3_000, false, true], [0, true, true], [3_000, true, true], [0, false, false]] as const) {
	test(`a Postbox message${withReport ? " and a report" : ""} in a restart${writes ? "" : " that does not get into the session file"}: one turn each in the next Pi, which registers in ${registerMs} ms`, { skip: !postbox }, async (t) => {
		const { startFakeHub, fakeClient } = await import(pathToFileURL(join(postbox!, "test/helpers/fake_hub.mjs")).href);
		const hub = await startFakeHub();
		t.after(() => hub.close());
		const extension = join(scratch, "postbox.mjs");
		writeFileSync(extension, `import postbox from ${JSON.stringify(join(postbox!, "src/pi_extension.mjs"))};\nexport default (pi) => postbox(pi, globalThis.postboxOptions());\n`);
		const serve = (ms: number) => Object.assign(globalThis, { postboxOptions: () => {
			const client = fakeClient(hub, "dev-2");
			return { client: { ...client, register: async (info: unknown) => { await pause(ms); return client.register(info); } }, readTabLabel: async () => null };
		} });
		extrasConfig({ batchMs: 20 });

		serve(0);
		const old = await startPi({ extensions: [extension], reply: () => pause(200) });
		await old.session.prompt("Hello");
		await until("Postbox listens", () => hub.streams.size === 1);
		await old.spawn("worker", "Wait for the flag.");
		await waitingInBash(old, "worker");
		const manager = old.session.sessionManager, persist = manager._persist.bind(manager);
		let refused = 0;
		if (!writes) manager._persist = (entry: { customType?: string; message?: { customType?: string } }) => {
			if ((entry.customType ?? entry.message?.customType) !== MESSAGE) return persist(entry);
			refused++;
			throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
		};
		old.decide();
		if (withReport) old.release("worker");
		hub.emit({ kind: "peer_message", to: "dev-2", from: "peer-x", text: "The build is red." });
		await until("Postbox hands it to Pi", () => writes ? told(old, MESSAGE).messages === 1 : refused > 0);
		if (withReport) await until("the worker ends", () => old.record("worker")?.state === "idle");
		await old.quit();
		assert.deepEqual([told(old, MESSAGE).replies, told(old, REPORT).replies], [0, 0], "the restart cut the run of the message off");
		assert.equal(told(old, REPORT, "worker done").messages, withReport ? 1 : 0, "the session has the report");

		serve(registerMs);
		const next = await startPi({ file: old.file, extensions: [extension] });
		const turns = withReport ? 2 : 1;
		await until("main hears all", () => next.requests.length === turns && next.session.isIdle && (!withReport || told(next, REPORT, "worker done").replies > 0));
		await pause(registerMs + 2_500);
		assert.equal(next.requests.length, turns, "one request for each");
		assert.equal(JSON.stringify(next.requests.at(-1)).split("The build is red.").length - 1, 1, "the model has one copy of the message");
		assert.ok(told(next, MESSAGE).replies > 0);
		await next.quit();
	});
}
