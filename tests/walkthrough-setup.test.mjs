import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as setup from "../skills/walkthrough-video/scripts/lib/setup.mjs";
import { interruptedAt, withFs, withoutLinks } from "./support/fs-steps.ts";

function scratch(t) {
	const dir = mkdtempSync(join(tmpdir(), "wv-setup-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const sha = (body) => createHash("sha256").update(body).digest("hex");
const dataUrl = (body) => `data:application/octet-stream;base64,${Buffer.from(body).toString("base64")}`;
const posix = { skip: process.platform === "win32" };

test("a model longer than the limit is refused while it downloads, and nothing stays behind", async (t) => {
	const dir = scratch(t);
	const body = Buffer.alloc(300_000, 7);
	await assert.rejects(setup.downloadModel(dataUrl(body), join(dir, "model.onnx"), sha(body), { maxBytes: 200_000 }), /larger than 200000 bytes/);
	assert.deepEqual(readdirSync(dir), []);
	await setup.downloadModel(dataUrl(body), join(dir, "model.onnx"), sha(body), { maxBytes: body.length });
	assert.deepEqual(readFileSync(join(dir, "model.onnx")), body);
});

test("a model download that the server refuses or cuts ends with its error, and nothing stays behind", async (t) => {
	const dir = scratch(t);
	const server = createServer((request, response) => {
		if (request.url === "/missing") return void response.writeHead(404).end();
		response.writeHead(200, { "content-length": 1_000_000 });
		response.write(Buffer.alloc(100_000, 7), () => response.destroy());
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
	t.after(() => server.close());
	const address = /** @type {import("node:net").AddressInfo} */ (server.address());
	const base = `http://127.0.0.1:${address.port}`;
	await assert.rejects(setup.downloadModel(`${base}/missing`, join(dir, "model.onnx"), "0".repeat(64)), /HTTP 404/);
	await assert.rejects(setup.downloadModel(`${base}/cut`, join(dir, "model.onnx"), "0".repeat(64)), /terminated/);
	assert.deepEqual(readdirSync(dir), []);
});

test("the limit has room for the two pinned models", () => {
	// Their sizes on 2026-12-28, from the release's Content-Length and from installed files with the pinned sums.
	for (const bytes of [325_532_387, 28_214_398]) assert.ok(setup.MODEL_MAX_BYTES > bytes);
});

test("a model download writes through no file that was there before, and removes what a stopped one left", posix, async (t) => {
	const root = scratch(t);
	const dir = join(root, "models");
	mkdirSync(dir);
	const other = join(root, "other");
	writeFileSync(other, "not ours");
	const dest = join(dir, "model.onnx");
	symlinkSync(other, `${dest}.part`);
	writeFileSync(`${dest}.0123456789abcdef.part`, "a download that stopped");
	writeFileSync(join(dir, "voices.bin.0123456789abcdef.part"), "kept");
	await setup.downloadModel(dataUrl("a model"), dest, sha("a model"));
	assert.equal(readFileSync(other, "utf8"), "not ours");
	assert.equal(readFileSync(dest, "utf8"), "a model");
	assert.equal(statSync(dest).mode & 0o777, 0o600);
	assert.deepEqual(readdirSync(dir).sort(), ["model.onnx", "voices.bin.0123456789abcdef.part"]);
});

const HOUR_MS = 3_600_000;
const age = (path, ms) => {
	const then = new Date(Date.now() - ms);
	utimesSync(path, then, then);
};

test("the setup lock is exclusive, and a stale one is taken over", (t) => {
	const dir = scratch(t);
	const path = join(dir, "home", ".lock");
	const lock = setup.acquireLock(path);
	assert.ok(lock);
	assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.equal(setup.acquireLock(path), null);
	age(path, HOUR_MS);
	assert.equal(setup.acquireLock(path), null, "an install can take over an hour");
	age(path, 2 * HOUR_MS);
	const next = setup.acquireLock(path);
	assert.ok(next, "no install takes two");
	const held = readFileSync(path, "utf8");
	lock.release();
	assert.equal(readFileSync(path, "utf8"), held, "the old holder does not remove the lock of the new one");
	next.release();
	assert.deepEqual(readdirSync(join(dir, "home")), []);
});

test("a lock path that cannot be made and does not resolve ends the try; it does not recurse for ever", posix, (t) => {
	const path = join(scratch(t), ".lock");
	symlinkSync(join(tmpdir(), "no-such-folder", "lock"), path);
	assert.equal(setup.acquireLock(path), null);
	assert.ok(lstatSync(path).isSymbolicLink(), "it is not this setup's to remove");
});

test("a lock that comes and goes on every look ends the try as busy", (t) => {
	const path = join(scratch(t), ".lock");
	const { openSync, lstatSync: lstat, statSync: stat } = fs;
	let looks = 0;
	// Another setup makes the lock before each try to make it, and removes it before each look at it.
	const gone = (look) => (...args) => {
		if (args[0] === path) {
			looks++;
			// Not rmSync: it looks at the file with lstatSync, which is this function.
			if (existsSync(path)) unlinkSync(path);
		}
		return look(...args);
	};
	const result = withFs({
		openSync: (...args) => {
			if (args[0] === path) fs.closeSync(openSync(path, "w"));
			return openSync(...args);
		},
		lstatSync: gone(lstat), statSync: gone(stat),
	}, () => setup.acquireLock(path));
	assert.equal(result, null);
	assert.ok(looks > 1 && looks < 50, `${looks} looks`);
});

const OTHER = "1 another setup\n";

const FILE_SYSTEMS = [{ on: "with hard links", run: (work) => work() }, { on: "without hard links", run: withoutLinks }];

for (const { on, run } of FILE_SYSTEMS) test(`a stale lock goes to one of two setups that find it at the same time, in every order of their steps, ${on}`, (t) => {
	for (let step = 1, more = true; more; step++) {
		const dir = scratch(t);
		const path = join(dir, ".lock");
		writeFileSync(path, "stale");
		age(path, 2 * HOUR_MS);
		let taken = false;
		const other = () => {
			// The other setup obeys the lock: it takes a stale one or none.
			if (existsSync(path) && readFileSync(path, "utf8") !== "stale") return;
			rmSync(path, { force: true });
			writeFileSync(path, OTHER);
			taken = true;
		};
		const { result: lock, interrupted } = run(() => interruptedAt(step, other, () => setup.acquireLock(path)));
		more = interrupted;
		const text = readFileSync(path, "utf8");
		if (taken) assert.deepEqual([lock, text], [null, OTHER], `the other took it before step ${step}`);
		else assert.ok(lock && text !== "stale" && text !== OTHER, `step ${step}`);
		assert.deepEqual(readdirSync(dir), [".lock"], "nothing else is left behind");
	}
});

for (const { on, run } of FILE_SYSTEMS) test(`release never removes a lock that another setup took over, in every order of their steps, ${on}`, (t) => {
	for (let step = 1, more = true; more; step++) {
		const dir = scratch(t);
		const path = join(dir, ".lock");
		const lock = setup.acquireLock(path);
		const takeOver = () => {
			rmSync(path, { force: true });
			writeFileSync(path, OTHER);
		};
		more = run(() => interruptedAt(step, takeOver, () => lock.release())).interrupted;
		if (more) assert.equal(existsSync(path) && readFileSync(path, "utf8"), OTHER, `taken over before step ${step}`);
		assert.deepEqual(readdirSync(dir), more ? [".lock"] : [], "nothing else is left behind");
	}
});
