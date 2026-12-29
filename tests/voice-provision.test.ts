import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CPU_PACKAGES, LARGE_MODEL, SMALL_MODEL, VAD_MODEL } from "../lib/voice/assets.ts";
import {
	acquireLock,
	downloadFiles,
	downloadVerified,
	findHfSnapshot,
	parseUvVersion,
	provision,
	pruneMissingTiers,
	provisioningComplete,
	readTiers,
	skipReason,
	uvIsRecentEnough,
	voiceHome,
	writeTiers,
} from "../lib/voice/provision.ts";

async function withTemp(fn: (dir: string) => unknown): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "pv-prov-"));
	try {
		await fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function serve(body: Buffer) {
	const server = createServer((_req, res) => {
		res.writeHead(200, { "content-length": body.length });
		res.end(body);
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const { port } = server.address() as { port: number };
	return { url: `http://127.0.0.1:${port}/file`, close: () => server.close() };
}

const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

test("voice home honours PI_VOICE_HOME, then XDG_CACHE_HOME", () => {
	assert.equal(voiceHome({ PI_VOICE_HOME: "/x/v" }, "/home/u"), "/x/v");
	assert.equal(voiceHome({ XDG_CACHE_HOME: "/c" }, "/home/u"), "/c/pi-extras/voice");
	assert.equal(voiceHome({}, "/home/u"), "/home/u/.cache/pi-extras/voice");
});

test("verified download lands atomically and reports progress", async () => {
	await withTemp(async (dir) => {
		const body = Buffer.alloc(300_000, 7);
		const server = await serve(body);
		try {
			const seen: number[] = [];
			const dest = join(dir, "out.bin");
			await downloadVerified({ url: server.url, sha256: sha(body), bytes: body.length }, dest, (f) => seen.push(f));
			assert.deepEqual(readFileSync(dest), body);
			assert.equal(seen.at(-1), 1);
			assert.ok(seen.every((f, i) => i === 0 || f >= seen[i - 1]));
		} finally {
			server.close();
		}
	});
});

test("a digest mismatch leaves nothing behind", async () => {
	await withTemp(async (dir) => {
		const server = await serve(Buffer.from("tampered"));
		try {
			const dest = join(dir, "out.bin");
			await assert.rejects(downloadVerified({ url: server.url, sha256: "0".repeat(64), bytes: 8 }, dest, () => {}), /sha256 mismatch/);
			assert.equal(existsSync(dest), false);
			assert.equal(existsSync(`${dest}.part`), false);
		} finally {
			server.close();
		}
	});
});

test("a download longer than its pinned size stops there and leaves nothing behind", async () => {
	await withTemp(async (dir) => {
		const chunk = Buffer.alloc(64 * 1024, 7);
		// No length and no end: only the reader can stop it.
		const server = createServer((_req, res) => {
			const more = () => { while (!res.destroyed && res.write(chunk)); };
			res.on("drain", more);
			more();
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		const { port } = server.address() as { port: number };
		try {
			const dest = join(dir, "model.bin");
			// The deadline ends the test where nothing else stops the download.
			await assert.rejects(downloadVerified({ url: `http://127.0.0.1:${port}/x`, sha256: sha(chunk), bytes: chunk.length }, dest, () => {}, AbortSignal.timeout(2_000)), /more than the 65536 bytes/);
			assert.deepEqual(readdirSync(dir), []);
		} finally {
			server.closeAllConnections();
			server.close();
		}
	});
});

test("a download whose connection breaks leaves nothing behind", async () => {
	await withTemp(async (dir) => {
		const server = createServer((_req, res) => {
			res.writeHead(200, { "content-length": 1_000_000 });
			res.write(Buffer.alloc(100_000, 7), () => res.destroy());
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		const { port } = server.address() as { port: number };
		try {
			await assert.rejects(downloadVerified({ url: `http://127.0.0.1:${port}/x`, sha256: "0".repeat(64), bytes: 1_000_000 }, join(dir, "model.bin"), () => {}));
			assert.deepEqual(readdirSync(dir), []);
		} finally {
			server.close();
		}
	});
});

test("a download writes through no file that was there before, and removes what a stopped one left", { skip: process.platform === "win32" }, async () => {
	await withTemp(async (root) => {
		const dir = join(root, "models");
		mkdirSync(dir);
		const other = join(root, "other");
		writeFileSync(other, "not ours");
		const dest = join(dir, "model.bin");
		symlinkSync(other, `${dest}.part`);
		writeFileSync(`${dest}.0123456789abcdef.part`, "a download that stopped");
		writeFileSync(join(dir, "model.bin.notes"), "kept");
		writeFileSync(join(dir, "other.bin.0123456789abcdef.part"), "kept");
		const body = Buffer.from("a model");
		const server = await serve(body);
		try {
			await downloadVerified({ url: server.url, sha256: sha(body), bytes: body.length }, dest, () => {});
		} finally {
			server.close();
		}
		assert.equal(readFileSync(other, "utf8"), "not ours");
		assert.deepEqual(readFileSync(dest), body);
		assert.equal(statSync(dest).mode & 0o777, 0o600);
		assert.deepEqual(readdirSync(dir).sort(), ["model.bin", "model.bin.notes", "other.bin.0123456789abcdef.part"]);
	});
});

test("provisioning lock is exclusive and recovers from a dead holder", async () => {
	await withTemp(async (dir) => {
		const first = acquireLock(dir);
		assert.ok(first);
		assert.equal(acquireLock(dir), undefined, "held by a live process");
		first.release();
		writeFileSync(join(dir, "provision.lock"), "999999");
		const recovered = acquireLock(dir);
		assert.ok(recovered, "stale lock from a dead pid is taken over");
		recovered.release();
	});
});

test("the provisioning lock waits for a holder still writing its pid, and takes over one that never did", async () => {
	await withTemp(async (dir) => {
		const lock = join(dir, "provision.lock");
		writeFileSync(lock, "");
		assert.equal(acquireLock(dir), undefined, "a new empty lock is a holder mid-write");
		const old = new Date(Date.now() - 60_000);
		utimesSync(lock, old, old);
		const taken = acquireLock(dir);
		assert.ok(taken, "an empty lock left for a minute is taken over");
		assert.match(readFileSync(lock, "utf8"), new RegExp(`^${process.pid} `), "the lock never appears empty: it holds the pid");
		taken.release();
		assert.deepEqual(readdirSync(dir), [], "nothing is left behind");
	});
});

test("releasing a lock that was taken over leaves the new holder's lock", async () => {
	await withTemp(async (dir) => {
		const first = acquireLock(dir);
		assert.ok(first);
		writeFileSync(join(dir, "provision.lock"), "999999");
		const second = acquireLock(dir);
		assert.ok(second);
		first.release();
		assert.ok(existsSync(join(dir, "provision.lock")), "the old holder did not remove the new lock");
		second.release();
		assert.ok(!existsSync(join(dir, "provision.lock")));
	});
});

function runNode(script: string, args: string[]): Promise<{ code: number | null; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", script, ...args], { stdio: ["ignore", "ignore", "pipe"] });
		let stderr = "";
		child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
		child.on("close", (code) => resolve({ code, stderr }));
	});
}

test("Pi sessions that save tiers and the mic at the same time never collide on a temporary file", async () => {
	await withTemp(async (dir) => {
		const provision = new URL("../lib/voice/provision.ts", import.meta.url).href;
		const mics = new URL("../lib/voice/mics.ts", import.meta.url).href;
		const script = `const { writeTiers } = await import(${JSON.stringify(provision)});
const { writeMicSetting } = await import(${JSON.stringify(mics)});
const [home, id] = process.argv.slice(1);
for (let i = 0; i < 150; i++) { writeTiers(home, { python: id + i }); writeMicSetting(home, id + i); }`;
		const results = await Promise.all(["a", "b", "c", "d"].map((id) => runNode(script, [dir, id])));
		for (const result of results) assert.equal(result.code, 0, result.stderr);
		assert.deepEqual(readdirSync(dir).sort(), ["settings.json", "tiers.json"]);
	});
});

test("tiers file round-trips and tolerates garbage", async () => {
	await withTemp(async (dir) => {
		assert.deepEqual(readTiers(dir), {});
		writeFileSync(join(dir, "tiers.json"), "{nope");
		assert.deepEqual(readTiers(dir), {});
		writeTiers(dir, { python: "/p", "cpu-small": { ready: true, dir: "/m" } });
		assert.deepEqual(readTiers(dir), { python: "/p", "cpu-small": { ready: true, dir: "/m" } });
	});
});

test("an existing Hugging Face snapshot at the pinned revision is reused", async () => {
	await withTemp(async (dir) => {
		const snap = join(dir, "hub", "models--org--repo", "snapshots", "abc");
		assert.equal(findHfSnapshot({ HF_HOME: dir }, "/home/u", "org/repo", "abc", ["a.json"]), undefined);
		mkdirSync(snap, { recursive: true });
		writeFileSync(join(snap, "a.json"), "{}");
		assert.equal(findHfSnapshot({ HF_HOME: dir }, "/home/u", "org/repo", "abc", ["a.json"]), snap);
		assert.equal(findHfSnapshot({ HF_HOME: dir }, "/home/u", "org/repo", "abc", ["a.json", "b.bin"]), undefined);
		assert.equal(findHfSnapshot({ HF_HUB_CACHE: join(dir, "hub") }, "/home/u", "org/repo", "abc", ["a.json"]), snap);
	});
});

test("uv version gate", () => {
	assert.deepEqual(parseUvVersion("uv 0.10.6 (Homebrew 2026-02-01)"), [0, 10, 6]);
	assert.equal(parseUvVersion("garbage"), undefined);
	assert.equal(uvIsRecentEnough([0, 10, 6]), true);
	assert.equal(uvIsRecentEnough([0, 7, 9]), false);
	assert.equal(uvIsRecentEnough(undefined), false);
});

test("pruneMissingTiers drops deleted models and clears a stale preference", () => {
	const kept = { python: "/p", vad: "/v", preferred: "mlx", "cpu-small": { ready: true, dir: "/m" }, mlx: { ready: true, dir: "/gone" } } as const;
	const pruned = pruneMissingTiers({ ...kept }, (path) => path !== "/gone");
	assert.equal(pruned.mlx, undefined);
	assert.equal(pruned.preferred, "auto");
	assert.deepEqual(pruned["cpu-small"], { ready: true, dir: "/m" });
});

test("provisioning is complete only when every planned tier is ready on disk", async () => {
	await withTemp(async (dir) => {
		const python = join(dir, "python");
		writeFileSync(python, "");
		const small = { ready: true, dir };
		const mac = { platform: "darwin" as const, arch: "arm64", totalMemBytes: 32 * 1024 ** 3, cpus: 10 };
		assert.equal(provisioningComplete({ python, vad: python, "cpu-small": small }, mac), false, "CPU v3 still pending");
		assert.equal(provisioningComplete({ python, vad: python, "cpu-small": small, "cpu-large": small }, mac), true);
		assert.equal(provisioningComplete({ python, vad: python, "cpu-small": small, mlx: small }, mac), true, "MLX already has v3");
		assert.equal(
			provisioningComplete({ python, vad: python, "cpu-small": small, mlx: small }, mac, ["cpu-large"]),
			false,
			"a chosen extra tier is still pending",
		);
		assert.equal(
			provisioningComplete({ python, vad: python, "cpu-small": small, "cpu-large": small, preferred: "mlx" }, mac),
			false,
			"an opted-in MLX that never finished is still pending",
		);
		assert.equal(
			provisioningComplete({ python, vad: python, "cpu-small": small, mlx: { ready: true, dir: join(dir, "gone") } }, mac),
			false,
			"deleted MLX files do not count as v3",
		);
	});
});

test("an upgrade is skipped without twice its download free, and says why", () => {
	const MB = 1024 ** 2;
	assert.equal(skipReason("cpu-large", 2000 * MB, false), undefined);
	assert.equal(skipReason("cpu-large", 900 * MB, false, 652 * MB), undefined, "a resumed install needs room only for the missing files");
	assert.equal(skipReason("cpu-large", 600 * MB, false), "CPU Parakeet v3 needs 1.2 GB free to install, 600 MB available");
	assert.match(skipReason("mlx", 3000 * MB, false) ?? "", /^MLX Parakeet v3 needs 5\.[0-9] GB free to install, 2\.9 GB available$/);
	assert.equal(skipReason("mlx", 1000 * MB, true), undefined, "a cached model only needs the packages");
});

test("a file model lands every file in its folder, keeps finished files, and reports progress over all of them", async () => {
	await withTemp(async (dir) => {
		const bodies: Record<string, Buffer> = { "/a": Buffer.alloc(200_000, 1), "/b": Buffer.alloc(100_000, 2) };
		const requests: string[] = [];
		const server = createServer((req, res) => {
			requests.push(req.url ?? "");
			const body = bodies[req.url ?? ""] ?? Buffer.alloc(0);
			res.writeHead(200, { "content-length": body.length });
			res.end(body);
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
		try {
			const files = [
				{ file: "encoder.onnx", url: `${base}/a`, sha256: sha(bodies["/a"]!), bytes: 200_000 },
				{ file: "tokens.txt", url: `${base}/b`, sha256: sha(bodies["/b"]!), bytes: 100_000 },
			];
			const target = join(dir, "model");
			const seen: number[] = [];
			assert.equal(await downloadFiles(files, target, (f) => seen.push(f)), target);
			assert.deepEqual(readFileSync(join(target, "encoder.onnx")), bodies["/a"]);
			assert.deepEqual(readFileSync(join(target, "tokens.txt")), bodies["/b"]);
			assert.equal(seen.at(-1), 1);
			assert.ok(seen.every((f, i) => i === 0 || f >= seen[i - 1]!), "progress never goes back between files");
			requests.length = 0;
			rmSync(join(target, "tokens.txt"));
			await downloadFiles(files, target, () => {});
			assert.deepEqual(requests, ["/b"], "an interrupted install fetches only what is missing");
		} finally {
			server.close();
		}
	});
});

test("the large model is pinned to a Hugging Face commit, so an upstream re-upload cannot change it", () => {
	assert.ok(LARGE_MODEL.files.length > 0);
	for (const file of LARGE_MODEL.files) assert.match(file.url, /^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/[0-9a-f]{40}\//, file.file);
	assert.ok(LARGE_MODEL.files.some((file) => file.file === "tokens.txt"), "the daemon reads tokens.txt beside the onnx files");
});

const GB = 1024 ** 3;
const roomForLargeModel = statfsSync(tmpdir()).bavail * statfsSync(tmpdir()).bsize > 2 * GB;

test("an upgrade that fails is reported with its cause, and the floor stays ready", { skip: process.platform === "win32" || !roomForLargeModel }, async () => {
	await withTemp(async (home) => {
		// Every floor step finds its work done, so only the upgrade reaches for the network.
		const python = join(home, "env", "bin", "python");
		mkdirSync(dirname(python), { recursive: true });
		writeFileSync(python, "");
		writeFileSync(join(home, "env", ".installed-cpu"), CPU_PACKAGES.join(" "));
		mkdirSync(join(home, "models", SMALL_MODEL.dir), { recursive: true });
		writeFileSync(join(home, "models", SMALL_MODEL.dir, "tokens.txt"), "");
		writeFileSync(join(home, "models", VAD_MODEL.file), Buffer.alloc(VAD_MODEL.bytes));
		const oldPart = join(home, "models", `${LARGE_MODEL.dir}.tar.bz2.part`);
		writeFileSync(oldPart, "a download that 0.50.0 stopped");
		const uv = join(home, "bin", "uv");
		mkdirSync(dirname(uv), { recursive: true });
		writeFileSync(uv, "#!/bin/sh\necho 'uv 0.12.17'\n");
		chmodSync(uv, 0o755);
		const skipped: Array<[string, string]> = [];
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async () => {
			throw new Error("network is off in this test");
		}) as typeof fetch;
		try {
			const result = await provision({
				home,
				facts: { platform: "linux", arch: "x64", totalMemBytes: 16 * GB, cpus: 4 },
				env: { PATH: "" },
				homedir: home,
				onProgress() {},
				onSkip: (tier, reason) => skipped.push([tier, reason]),
			});
			assert.equal(result, "done");
		} finally {
			globalThis.fetch = realFetch;
		}
		assert.deepEqual(skipped, [["cpu-large", "CPU Parakeet v3 failed: network is off in this test"]]);
		assert.equal(readTiers(home)["cpu-small"]?.ready, true);
		assert.equal(readTiers(home)["cpu-large"], undefined);
		assert.equal(existsSync(oldPart), false, "the archive that 0.50.0 left half-downloaded is removed");
	});
});
