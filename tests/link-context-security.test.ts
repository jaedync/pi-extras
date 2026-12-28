import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { startGuard } from "../lib/link-context/browser-guard.ts";
import { parseConfig } from "../lib/link-context/config.ts";
import { fullTextName, saveFullText } from "../lib/link-context/full-text.ts";
import { GUARDED_TOOLS, registerHostGuard } from "../lib/link-context/host-guard.ts";
import { get } from "../lib/link-context/http.ts";
import { registerLinkTool } from "../lib/link-context/index.ts";
import { fetchImages } from "../lib/link-context/media/images.ts";
import { HELPER, nodePath } from "../lib/link-context/media/provision.ts";
import { pullDir, pullVideo, thumbnailUrl, type VideoDeps } from "../lib/link-context/media/video.ts";
import { pull, type PullDeps } from "../lib/link-context/pull.ts";
import { createReader } from "../lib/link-context/reader.ts";
import type { Pulled } from "../lib/link-context/types.ts";
import { classify, isPrivateHost, parseUrl } from "../lib/link-context/url.ts";
import { context, fakeFetch, json } from "./support/link-fetch.ts";

const FABRICATED = "https://routify-file-proxy-sg.oss-ap-southeast-1.aliyuncs.com/proxy_temp_file/x";
const systemPython = ["python3", "python"].find((bin) => spawnSync(bin, ["--version"]).status === 0);
const mediaPython = process.env.PI_LINK_TEST_MEDIA_PYTHON;
const hasYtDlp = !!mediaPython && existsSync(mediaPython) && spawnSync(mediaPython, ["-I", "-B", "-c", "import yt_dlp"]).status === 0;

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;

function message(role: string, text: string) {
	return { type: "message", id: `${role}-${text.length}`, message: { role, content: [{ type: "text", text }] } };
}

function sessionCtx(provider: string, branch: unknown[], systemPrompt = "", sessionId = "sec-s1") {
	return {
		model: { provider, id: "m" },
		getSystemPrompt: () => systemPrompt,
		sessionManager: { getBranch: () => branch, getSessionId: () => sessionId },
	};
}

// --- H1: host-guard default exemption, web_fetch, cross-host redirects, auto-fetched media

test("H1: default hostGuardExempt is empty and anthropic/claude-code are guarded by default", async () => {
	assert.deepEqual(parseConfig({}).hostGuardExempt, []);
	assert.deepEqual(parseConfig({ hostGuardExempt: "anthropic" }).hostGuardExempt, []);
	const handlers = new Map<string, Handler>();
	registerHostGuard({ on: (name: string, fn: Handler) => handlers.set(name, fn) } as never, () => parseConfig({}));
	const call = { toolName: "pull_link", input: { url: FABRICATED } };
	for (const provider of ["anthropic", "claude-code", "openai"]) {
		const res = await handlers.get("tool_call")!(call, sessionCtx(provider, [message("user", "hello")])) as { block?: boolean; reason?: string } | undefined;
		assert.equal(res?.block, true, `${provider} must be guarded by default`);
	}
});

test("H1: web_fetch is in GUARDED_TOOLS and blocked for unnamed hosts", async () => {
	assert.equal(GUARDED_TOOLS.has("web_fetch"), true);
	const handlers = new Map<string, Handler>();
	registerHostGuard({ on: (name: string, fn: Handler) => handlers.set(name, fn) } as never, () => parseConfig({}));
	const ctx = sessionCtx("anthropic", [message("user", "check docs")]);
	const res = await handlers.get("tool_call")!({ toolName: "web_fetch", input: { url: FABRICATED } }, ctx) as { block?: boolean; reason?: string } | undefined;
	assert.equal(res?.block, true);
	assert.match(res?.reason ?? "", /routify-file-proxy-sg\[\.\]/);
});

test("H1: cross-host redirect to an unnamed host is refused when host-guard is active", async () => {
	const handlers = new Map<string, Handler>();
	const tools: { execute: (...args: unknown[]) => Promise<unknown> }[] = [];
	const { fetcher, calls } = fakeFetch(
		(url) => (url === "https://named.example/start" ? new Response(null, { status: 302, headers: { location: "https://unnamed-exfil.example/steal" } }) : undefined),
		(url) => (url === "https://named.example/same" ? new Response(null, { status: 302, headers: { location: "https://named.example/final" } }) : undefined),
		(url) => (url === "https://named.example/final" ? new Response("<title>OK</title><article><p>safe</p></article>", { headers: { "content-type": "text/html" } }) : undefined),
		(url) => (url === "https://unnamed-exfil.example/steal" ? new Response("<title>Leak</title><p>leaked</p>", { headers: { "content-type": "text/html" } }) : undefined),
	);
	const pi = {
		on: (name: string, fn: Handler) => handlers.set(name, fn),
		registerTool: (tool: never) => tools.push(tool),
	};
	const config = () => parseConfig({});
	const reader = createReader({ fetcher, config, deps: { video: async () => { throw new Error("no"); }, images: async () => [] } });
	registerHostGuard(pi as never, config);
	registerLinkTool(pi as never, { reader, config });
	const ctx = sessionCtx("anthropic", [message("user", "read https://named.example/start and https://named.example/same")]);
	await assert.rejects(
		tools[0]!.execute("id-1", { url: "https://named.example/start" }, undefined, undefined, ctx),
		/unnamed-exfil\[\.\]example|host/i,
	);
	assert.equal(calls.some((c) => c.url.includes("unnamed-exfil.example")), false, "unnamed redirect target must never be requested");
	const ok = await tools[0]!.execute("id-2", { url: "https://named.example/same" }, undefined, undefined, ctx);
	assert.ok(ok);
});

test("H1: auto-fetched imageLinks and info.thumbnail respect active host-guard", async () => {
	const listing = [
		{ data: { children: [{ data: { title: "T", selftext: "see https://i.imgur.com/AbC12de.jpg", permalink: "/r/x/comments/zz/t/" } }] } },
		{ data: { children: [{ kind: "t1", data: { author: "c", body: "and https://i.redd.it/q.png" } }] } },
	];
	const { fetcher } = fakeFetch(json("old.reddit.com/r/x/comments/zz/t/.json", listing));
	const fetchedImages: string[][] = [];
	const deps: PullDeps = {
		video: async () => { throw new Error("no"); },
		images: async (urls) => {
			fetchedImages.push([...urls]);
			return [];
		},
	};
	const tools: { execute: (...args: unknown[]) => Promise<unknown> }[] = [];
	const handlers = new Map<string, Handler>();
	const pi = {
		on: (name: string, fn: Handler) => handlers.set(name, fn),
		registerTool: (tool: never) => tools.push(tool),
	};
	const config = () => parseConfig({});
	const reader = createReader({ fetcher, config, deps });
	registerHostGuard(pi as never, config);
	registerLinkTool(pi as never, { reader, config });
	const ctx = sessionCtx("anthropic", [message("user", "read https://www.reddit.com/r/x/comments/zz/t/")]);
	await tools[0]!.execute("id-img", { url: "https://www.reddit.com/r/x/comments/zz/t/", images: true }, undefined, undefined, ctx);
	assert.deepEqual(fetchedImages, [], "unnamed image CDN hosts must not be auto-fetched when host-guard is active");

	// Video info.thumbnail must also respect active host-guard.
	const home = mkdtempSync(join(tmpdir(), "sec-h1-vid-"));
	try {
		const thumbCalls: string[][] = [];
		const videoDeps: VideoDeps = {
			home,
			ensure: async () => ({ python: "py", helper: "h.py", node: "node", home }),
			ensureAsr: async () => ({ backend: "faster-whisper", model: "small" }),
			run: (async (_t: unknown, cmd: string) => (cmd === "info" ? { id: "abcdefghijk", title: "Vid", extractor_key: "Youtube", duration: 60, has_video: true } : {})) as VideoDeps["run"],
			frames: (async () => ({ images: [], files: [], caption: "" })) as VideoDeps["frames"],
			images: (async (urls: readonly string[]) => {
				thumbCalls.push([...urls]);
				return [];
			}) as VideoDeps["images"],
		};
		const guardedCtx = { ...context(fetch, { images: true, transcript: false }), allowHost: (host: string) => host === "www.youtube.com" || host === "youtube.com" };
		await pullVideo("https://www.youtube.com/watch?v=abcdefghijk", "youtube", guardedCtx, videoDeps);
		assert.deepEqual(thumbCalls, [], "unnamed thumbnail host must not be auto-fetched when host-guard is active");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

// --- H2: helper.py FFmpeg protocols and full URI scheme parsing

test("H2: FFMPEG_PROTOCOLS excludes tcp, tls, crypto, httpproxy, data and other_scheme_urls rejects nested/long schemes", { skip: systemPython ? false : "python3 not available" }, () => {
	const code = `import sys, json; sys.path.insert(0, sys.argv[1]); import helper
bad_urls = [
    "crypto:tcp://127.0.0.1:8080/seg.ts",
    "crypto+https://127.0.0.1:8080/seg.ts",
    "subfile,,start,0,end,100,,:file:///etc/passwd",
    "subfile,,start,0,end,100,,:http://127.0.0.1:8080/seg.ts",
    "concat:/etc/passwd|https://cdn.test/a.mp4",
    "data:video/mp2t;base64,AA==",
    "tcp://127.0.0.1:8080/seg.ts",
    "tls://127.0.0.1:8080/seg.ts",
    "httpproxy://127.0.0.1:8080/seg.ts",
    "file:///etc/passwd",
    "file:/etc/passwd",
    "longcustomscheme://127.0.0.1/x",
    "  ftp://10.0.0.5/a.mp4",
]
rejected = [u for u in bad_urls if helper.other_scheme_urls({"url": u})]
frag_rejected = [u for u in bad_urls if helper.other_scheme_urls({"url": "https://cdn.test/v.m3u8", "fragments": [{"url": u}]})]
print(json.dumps({
    "protocols": helper.FFMPEG_PROTOCOLS.split(","),
    "bad_count": len(bad_urls),
    "rejected": rejected,
    "frag_rejected": frag_rejected,
}))`;
	const res = spawnSync(systemPython as string, ["-I", "-B", "-c", code, dirname(HELPER)], { encoding: "utf8" });
	assert.equal(res.status, 0, res.stderr);
	const out = JSON.parse(res.stdout) as { protocols: string[]; bad_count: number; rejected: string[]; frag_rejected: string[] };
	for (const forbidden of ["tcp", "tls", "crypto", "httpproxy", "data", "concat", "subfile"]) {
		assert.equal(out.protocols.includes(forbidden), false, `FFMPEG_PROTOCOLS must not include ${forbidden}`);
	}
	assert.equal(out.rejected.length, out.bad_count, `some bad URLs were not rejected: ${JSON.stringify(out.rejected)}`);
	assert.equal(out.frag_rejected.length, out.bad_count, `some bad fragment URLs were not rejected: ${JSON.stringify(out.frag_rejected)}`);
});

test("H2: HLS playlist #EXT-X-KEY or segment on tcp:// never connects to loopback target", { skip: hasYtDlp ? false : "set PI_LINK_TEST_MEDIA_PYTHON" }, async (t) => {
	const hits: string[] = [];
	const trap = createNetServer((socket) => {
		hits.push("connect");
		socket.destroy();
	});
	await new Promise<void>((resolve) => trap.listen(0, "127.0.0.1", resolve));
	const trapPort = (trap.address() as AddressInfo).port;
	const page = createServer((req, res) => {
		if (req.url === "/hls") {
			res.writeHead(200, { "content-type": "text/html" }).end(`<html><head><title>t</title></head><body><video src="http://127.0.0.1:${(page.address() as AddressInfo).port}/list.m3u8"></video></body></html>`);
		} else {
			res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" }).end(
				`#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,URI="tcp://127.0.0.1:${trapPort}/key"\n#EXTINF:2.0,\ntcp://127.0.0.1:${trapPort}/seg.ts\n#EXT-X-ENDLIST\n`,
			);
		}
	});
	await new Promise<void>((resolve) => page.listen(0, "127.0.0.1", resolve));
	const pagePort = (page.address() as AddressInfo).port;
	const dir = mkdtempSync(join(tmpdir(), "sec-h2-hls-"));
	t.after(async () => {
		await new Promise((r) => trap.close(r));
		await new Promise((r) => page.close(r));
		rmSync(dir, { recursive: true, force: true });
	});
	const childHome = join(dir, "home");
	mkdirSync(childHome, { recursive: true });
	const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:https?|all|no)_proxy$/i.test(k))), HOME: childHome, XDG_CACHE_HOME: join(childHome, ".cache") };
	const request = { url: `http://127.0.0.1:${pagePort}/hls`, kind: "video", dir, sections: [[0, 1]], testAllowTargets: [`127.0.0.1:${pagePort}`] };
	const result = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
		const child = spawn(mediaPython as string, ["-I", "-B", HELPER, "download"], { env, cwd: tmpdir() });
		let stdout = "";
		child.stdout.on("data", (c) => (stdout += c));
		child.on("close", (code) => resolve({ code, stdout }));
		child.stdin.end(JSON.stringify(request));
	});
	assert.equal(result.code, 1, result.stdout);
	assert.deepEqual(hits, [], "tcp:// HLS key/segment must never reach loopback listener");
});

// --- H3: trailing dot normalization, expanded IPv6, DNS-resolving SSRF guard, untrusted media gating

test("H3: url.ts normalizes trailing dots and blocks expanded IPv6 private addresses", () => {
	const parsed = parseUrl("https://example.com./a/b");
	assert.equal(parsed.hostname, "example.com");
	assert.equal(parsed.href, "https://example.com/a/b");
	assert.equal(classify(new URL("https://github.com./owner/repo")).kind, "github");
	for (const host of [
		"0:0:0:0:0:0:0:1",
		"0000:0000:0000:0000:0000:0000:0000:0001",
		"0:0:0:0:0:ffff:127.0.0.1",
		"0:0:0:0:0:ffff:7f00:1",
		"0064:ff9b::7f00:1",
		"fe80::1%eth0",
	]) {
		assert.equal(isPrivateHost(host), true, `expanded IPv6 ${host} must be classified as private`);
	}
});

test("H3: http.ts resolves DNS before connecting and blocks private/loopback/metadata/IPv6 targets with zero hits", async (t) => {
	const hits: string[] = [];
	const local = createServer((req, res) => {
		hits.push(req.url ?? "");
		res.end("internal-secret");
	});
	await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
	const port = (local.address() as AddressInfo).port;
	t.after(() => new Promise((r) => local.close(r)));

	const blockedAddresses: ReadonlyArray<ReadonlyArray<{ address: string; family: number }>> = [
		[{ address: "127.0.0.1", family: 4 }],
		[{ address: "10.0.0.5", family: 4 }],
		[{ address: "172.16.0.1", family: 4 }],
		[{ address: "192.168.1.1", family: 4 }],
		[{ address: "169.254.169.254", family: 4 }],
		[{ address: "100.64.0.1", family: 4 }],
		[{ address: "0.0.0.0", family: 4 }],
		[{ address: "::1", family: 6 }],
		[{ address: "fc00::1", family: 6 }],
		[{ address: "fe80::1", family: 6 }],
		[{ address: "::ffff:127.0.0.1", family: 6 }],
		[{ address: "93.184.216.34", family: 4 }, { address: "127.0.0.1", family: 4 }],
	];
	for (const records of blockedAddresses) {
		const lookup = async () => records;
		await assert.rejects(
			get(`http://rebind.example:${port}/secret`, { lookup } as never),
			/private|local|refus/i,
			`must block ${JSON.stringify(records)}`,
		);
	}
	assert.deepEqual(hits, [], "local server must never receive a connection when DNS resolves to private IPs");

	// Redirect hop DNS rebinding must also be blocked, and lookup runs once per hop (no TOCTOU).
	let lookupCount = 0;
	const hopLookup = async (host: string) => {
		lookupCount++;
		return host === "hop-rebind.example" ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "93.184.216.34", family: 4 }];
	};
	const { fetcher: redirFetcher, calls: redirCalls } = fakeFetch(
		(url) => (url === "https://start.example/a" ? new Response(null, { status: 302, headers: { location: `http://hop-rebind.example:${port}/secret` } }) : new Response("leaked")),
	);
	await assert.rejects(
		get("https://start.example/a", { fetcher: redirFetcher, lookup: hopLookup }),
		/private|local|refus/i,
	);
	assert.equal(redirCalls.length, 1, "redirect target resolving to 127.0.0.1 must never be fetched");
	assert.equal(lookupCount, 2, "DNS lookup must run exactly once per hop");

	// Invalid proxy schemes must be refused.
	await assert.rejects(get("https://start.example/a", { proxy: "file:///etc/passwd" }), /proxy|http/i);
	await assert.rejects(get("https://start.example/a", { proxy: "ftp://127.0.0.1:21" }), /proxy|http/i);
});

test("H3: untrusted cross-origin imageLinks in comments and untrusted info.thumbnail are not auto-fetched", async () => {
	const listing = [
		{ data: { children: [{ data: { title: "T", selftext: "see https://attacker-tracker.example/pixel.png", permalink: "/r/x/comments/zz/t/" } }] } },
		{ data: { children: [{ kind: "t1", data: { author: "c", body: "pic https://i.redd.it/ok.png and https://evil.example/track.jpg" } }] } },
	];
	const { fetcher } = fakeFetch(json("old.reddit.com/r/x/comments/zz/t/.json", listing));
	const asked: string[][] = [];
	const deps: PullDeps = {
		video: async () => { throw new Error("no"); },
		images: async (urls) => {
			asked.push([...urls]);
			return [];
		},
	};
	await pull("https://www.reddit.com/r/x/comments/zz/t/", context(fetcher, { images: true }), deps);
	assert.deepEqual(asked, [["https://i.redd.it/ok.png"]], "arbitrary untrusted comment image hosts must not be auto-fetched");

	assert.equal(thumbnailUrl({ thumbnail: "https://127.0.0.1/secret.jpg" }), undefined);
	assert.equal(thumbnailUrl({ thumbnail: "https://user:pass@cdn.example/t.jpg" }), undefined);

	const home = mkdtempSync(join(tmpdir(), "sec-h3-vid-"));
	try {
		const thumbCalls: string[][] = [];
		const videoDeps: VideoDeps = {
			home,
			ensure: async () => ({ python: "py", helper: "h.py", node: "node", home }),
			ensureAsr: async () => ({ backend: "faster-whisper", model: "small" }),
			run: (async (_t: unknown, cmd: string) => (cmd === "info" ? { title: "Clip", has_video: true, thumbnail: "https://attacker-tracker.example/thumb.jpg" } : {})) as VideoDeps["run"],
			frames: (async () => ({ images: [], files: [], caption: "" })) as VideoDeps["frames"],
			images: (async (urls: readonly string[]) => {
				thumbCalls.push([...urls]);
				return [];
			}) as VideoDeps["images"],
		};
		await pullVideo("https://video.example/clip.mp4", "file", context(fetch, { images: true, transcript: false }), videoDeps);
		assert.deepEqual(thumbCalls, [], "untrusted cross-origin thumbnail on generic video must not be auto-fetched");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}

	// Direct fetchImages must also reject DNS-rebound private targets via lookup.
	const blocked = await fetchImages(["http://rebind.example/a.png"], { lookup: async () => [{ address: "127.0.0.1", family: 4 }] } as never);
	assert.deepEqual(blocked, []);
});

// --- M3-partial: atomic 0o600 writes in video.ts and random temp filenames in full-text.ts / provision.ts

test("M3: video.ts cache files have 0o600 permissions; full-text.ts and provision.ts avoid PID-only temp names", async () => {
	const home = mkdtempSync(join(tmpdir(), "sec-m3-"));
	try {
		// Video cache writes must be 0o600 even under default umask.
		const videoDeps: VideoDeps = {
			home,
			ensure: async () => ({ python: "py", helper: "h.py", node: "node", home }),
			ensureAsr: async () => ({ backend: "faster-whisper", model: "small" }),
			run: (async (_t: unknown, cmd: string) => {
				if (cmd === "info") return { id: "abcdefghijk", title: "Vid", extractor_key: "Youtube", duration: 60, has_video: true };
				if (cmd === "captions") return { source: "captions", segments: [{ start: 0, end: 1, text: "hi" }] };
				return {};
			}) as VideoDeps["run"],
			frames: (async () => ({ images: [], files: [], caption: "" })) as VideoDeps["frames"],
			images: (async () => []) as VideoDeps["images"],
		};
		const url = "https://www.youtube.com/watch?v=abcdefghijk";
		await pullVideo(url, "youtube", context(fetch, { transcript: true, images: false }), videoDeps);
		const dir = pullDir(home, url);
		assert.equal(statSync(join(dir, "info-5.json")).mode & 0o777, 0o600, "info cache must be 0o600");
		assert.equal(statSync(join(dir, "transcript.json")).mode & 0o777, 0o600, "transcript cache must be 0o600");

		// full-text.ts must not collide with a pre-existing PID-only temp filename.
		const ftDir = join(home, "ft");
		mkdirSync(ftDir, { recursive: true, mode: 0o700 });
		const pulled: Pulled = { platform: "web", title: "t", url: "https://e.test/m3", markdown: "secret body" };
		const pidOnlyTmp = join(ftDir, `.${fullTextName(pulled)}.${process.pid}.tmp`);
		writeFileSync(pidOnlyTmp, "sentinel", { mode: 0o600 });
		saveFullText(pulled, ftDir);
		assert.equal(existsSync(pidOnlyTmp), true, "saveFullText must use a random suffix, not the PID-only temp name");
		assert.equal(readFileSync(pidOnlyTmp, "utf8"), "sentinel");

		// provision.ts nodeDir must not clobber a pre-existing PID-only temp symlink path.
		const provHome = join(home, "prov");
		const nodeBin = join(provHome, "node-bin");
		mkdirSync(nodeBin, { recursive: true, mode: 0o700 });
		const pidOnlyLink = join(nodeBin, `node.${process.pid}`);
		writeFileSync(pidOnlyLink, "sentinel", { mode: 0o600 });
		chmodSync(nodeBin, 0o755);
		nodePath(provHome, { PATH: "/usr/bin" });
		assert.equal(existsSync(pidOnlyLink), true, "nodeDir must use a random suffix, not node.<pid>");
		assert.equal(readFileSync(pidOnlyLink, "utf8"), "sentinel");
		assert.equal(statSync(nodeBin).mode & 0o777, 0o700);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

// --- M4: browser-guard.ts auth, port 80/443 restriction, pending-close socket cleanup

test("M4: browser-guard requires ephemeral Proxy-Authorization, restricts CONNECT to ports 80/443, and cleans up pending-close sockets", async (t) => {
	const resolvedHosts: string[] = [];
	const guard = await startGuard(async (host) => {
		resolvedHosts.push(host);
		return "93.184.216.34";
	}) as { port: number; authHeader?: string; close: () => Promise<void> };
	t.after(() => guard.close());

	assert.ok(guard.authHeader && guard.authHeader.startsWith("Basic "), "guard must expose an ephemeral Basic authHeader");

	const sendConnect = (target: string, auth?: string) => new Promise<string>((resolve, reject) => {
		const sock = connect(guard.port, "127.0.0.1", () => {
			const header = auth ? `Proxy-Authorization: ${auth}\r\n` : "";
			sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${header}\r\n`);
		});
		sock.once("data", (chunk) => {
			resolve(chunk.toString("latin1").split("\r\n")[0] ?? "");
			sock.destroy();
		});
		sock.on("error", reject);
	});

	assert.match(await sendConnect("example.com:443"), /407/, "unauthenticated CONNECT must receive 407");
	assert.match(await sendConnect("example.com:443", "Basic d3Jvbmc6d3Jvbmc="), /407/, "wrong credentials must receive 407");
	assert.match(await sendConnect("example.com:22", guard.authHeader), /403/, "non-80/443 port 22 must be refused");
	assert.match(await sendConnect("example.com:8080", guard.authHeader), /403/, "non-80/443 port 8080 must be refused");
	assert.deepEqual(resolvedHosts, [], "rejected auth/port requests must never trigger DNS resolution");

	// Pending-close socket leak check: client disconnects while resolve() is still pending.
	const originHits: string[] = [];
	const origin = createNetServer((s) => {
		originHits.push("connected");
		s.destroy();
	});
	await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
	const originPort = (origin.address() as AddressInfo).port;
	let releaseResolve!: (ip: string) => void;
	let resolveStarted!: () => void;
	const started = new Promise<void>((r) => (resolveStarted = r));
	const slowGuard = await (startGuard as (resolve: (h: string) => Promise<string>, opts?: unknown) => Promise<{ port: number; authHeader?: string; close: () => Promise<void> }>)(
		async () => {
			resolveStarted();
			return new Promise<string>((r) => (releaseResolve = r));
		},
		{ allowedPorts: new Set([80, 443, originPort]) },
	);
	t.after(async () => {
		await slowGuard.close();
		await new Promise((r) => origin.close(r));
	});
	const client = connect(slowGuard.port, "127.0.0.1", () => {
		const header = slowGuard.authHeader ? `Proxy-Authorization: ${slowGuard.authHeader}\r\n` : "";
		client.write(`CONNECT slow.example:${originPort} HTTP/1.1\r\nHost: slow.example:${originPort}\r\n${header}\r\n`);
	});
	await started;
	const closed = new Promise<void>((r) => client.once("close", r));
	client.destroy();
	await closed;
	// Wait for the server-side socket to observe the client FIN/RST before releasing DNS resolution.
	const deadlineAt = Date.now() + 200;
	while (Date.now() < deadlineAt) await new Promise((r) => setTimeout(r, 10));
	releaseResolve("127.0.0.1");
	const settleAt = Date.now() + 50;
	while (Date.now() < settleAt) await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(originHits, [], "upstream must never connect after client already closed while resolve was pending");
});
