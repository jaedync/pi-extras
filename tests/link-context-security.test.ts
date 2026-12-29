import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { pullWeb } from "../lib/link-context/adapters/web.ts";
import { parseLsofLoopbackPids, parsePsTree, parseWin32NetstatPids, pidInProcessTree, renderPage, type Renderer } from "../lib/link-context/browser.ts";
import { startGuard } from "../lib/link-context/browser-guard.ts";
import { parseConfig } from "../lib/link-context/config.ts";
import { fullTextName, saveFullText } from "../lib/link-context/full-text.ts";
import { GUARDED_TOOLS, registerHostGuard } from "../lib/link-context/host-guard.ts";
import { get, HttpError, RefusedError, request } from "../lib/link-context/http.ts";
import { registerLinkTool } from "../lib/link-context/index.ts";
import { fetchImages, MAX_IMAGE_BYTES } from "../lib/link-context/media/images.ts";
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
		await saveFullText(pulled, ftDir);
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

// --- R1 Review Regressions: H-1, H-2, M-1, M-2, M-3, M-4, L-1, L-2, L-3

test("R1 H-1: pullWithBrowser forwards allowHost and lookup to renderPage and guard blocks unnamed hosts", async () => {
	const seenOpts: unknown[] = [];
	const render = (async (_url: string, opts?: unknown) => {
		seenOpts.push(opts);
		return "<html><head><title>OK</title></head><body><article><p>rendered</p></article></body></html>";
	}) as Renderer;
	const allowHost = (host: string) => host === "named.example";
	const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
	const { fetcher } = fakeFetch((url) => (url.includes("named.example") ? new Response("denied", { status: 403 }) : undefined));
	await pullWeb("https://named.example/start", { ...context(fetcher), allowHost, lookup, render });
	assert.equal(seenOpts.length, 1);
	const forwarded = seenOpts[0] as { allowHost?: unknown; lookup?: unknown };
	assert.equal(forwarded.allowHost, allowHost, "pullWithBrowser must forward allowHost to renderPage");
	assert.equal(forwarded.lookup, lookup, "pullWithBrowser must forward lookup to renderPage");

	// Real renderPage guard must refuse unnamed hosts BEFORE DNS lookup while allowing named hosts.
	const dir = mkdtempSync(join(tmpdir(), "sec-r1-h1-"));
	try {
		const probe = join(dir, "fake-chrome");
		const resultFile = join(dir, "probe.json");
		writeFileSync(
			probe,
			`#!/usr/bin/env node
const fs = require("node:fs");
const net = require("node:net");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("Chromium 150.0.1.2"); process.exit(0); }
const proxyArg = args.find((a) => a.startsWith("--proxy-server="));
const port = Number(proxyArg.split(":").pop());
function req(target) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1", () => s.write("CONNECT " + target + " HTTP/1.1\\r\\nHost: " + target + "\\r\\n\\r\\n"));
    s.once("data", (d) => { resolve(d.toString("latin1").split("\\r\\n")[0]); s.destroy(); });
    s.on("error", reject);
  });
}
(async () => {
  const unnamed = await req("unnamed-exfil.example:443");
  fs.writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({ unnamed }));
  process.stdout.write("<html><body>ok</body></html>");
})().catch((e) => { process.stderr.write(String(e)); process.exit(1); });
`,
			{ mode: 0o755 },
		);
		const lookedUp: string[] = [];
		const html = await renderPage("https://named.example/start", {
			browser: probe,
			allowHost,
			lookup: async (host: string) => {
				lookedUp.push(host);
				return [{ address: "93.184.216.34", family: 4 }];
			},
		} as never);
		assert.match(html, /ok/);
		const recorded = JSON.parse(readFileSync(resultFile, "utf8")) as { unnamed: string };
		assert.match(recorded.unnamed, /403/, "guard must return 403 for unnamed redirect host");
		assert.deepEqual(lookedUp, [], "guard must reject unnamed host before DNS lookup");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("R1 H-2: sections clip cutting works over local HTTP through net_guard while FFmpegFD network use is blocked", { skip: hasYtDlp ? false : "set PI_LINK_TEST_MEDIA_PYTHON" }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "sec-r1-h2-"));
	const sampleMp4 = join(dir, "sample.mp4");
	const gen = spawnSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", sampleMp4], { encoding: "utf8" });
	assert.equal(gen.status, 0, gen.stderr);
	const mp4Bytes = readFileSync(sampleMp4);
	const srv = createServer((req, res) => {
		if (req.url === "/watch") {
			res.writeHead(200, { "content-type": "text/html" }).end(`<html><head><title>clip</title></head><body><video src="http://127.0.0.1:${(srv.address() as AddressInfo).port}/v.mp4"></video></body></html>`);
		} else {
			res.writeHead(200, { "content-type": "video/mp4", "content-length": String(mp4Bytes.length) }).end(mp4Bytes);
		}
	});
	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
	const port = (srv.address() as AddressInfo).port;
	const outDir = join(dir, "out");
	mkdirSync(outDir, { recursive: true });
	const childHome = join(dir, "home");
	mkdirSync(childHome, { recursive: true });
	t.after(async () => {
		await new Promise((r) => srv.close(r));
		rmSync(dir, { recursive: true, force: true });
	});
	const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:https?|all|no)_proxy$/i.test(k))), HOME: childHome, XDG_CACHE_HOME: join(childHome, ".cache") };
	const request = { url: `http://127.0.0.1:${port}/watch`, kind: "video", dir: outDir, sections: [[0, 1]], testAllowTargets: [`127.0.0.1:${port}`] };
	const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
		const child = spawn(mediaPython as string, ["-I", "-B", HELPER, "download"], { env, cwd: tmpdir() });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (c) => (stdout += c));
		child.stderr.on("data", (c) => (stderr += c));
		child.on("close", (code) => resolve({ code, stdout, stderr }));
		child.stdin.end(JSON.stringify(request));
	});
	assert.equal(result.code, 0, `sections clip cutting must succeed: ${result.stdout} ${result.stderr}`);
	const parsed = JSON.parse(result.stdout) as { files: { path: string; start: number }[] };
	assert.equal(parsed.files.length, 1);
	assert.equal(parsed.files[0]!.start, 0);
	assert.ok(statSync(parsed.files[0]!.path).size > 0, "cut clip file must be non-empty");
});

test("R1 M-1: helper.py rejects relative fragment.url, scheme-relative // paths, colons and FFmpeg option syntax in fragment.path", { skip: systemPython ? false : "python3 not available" }, () => {
	const code = `import sys, json; sys.path.insert(0, sys.argv[1]); import helper
cases = [
    {"url": "https://cdn.test/v.m3u8", "fragments": [{"url": "seg1.ts"}]},
    {"url": "https://cdn.test/v.m3u8", "fragments": [{"path": "//127.0.0.1/seg.ts"}]},
    {"url": "https://cdn.test/v.m3u8", "fragments": [{"path": "foo:bar"}]},
    {"url": "https://cdn.test/v.m3u8", "fragments": [{"path": "subfile,,a b,,:file:///etc/passwd"}]},
    {"url": "https://cdn.test/v.m3u8", "fragments": [{"path": "crypto,key=a/b:file:///etc/passwd"}]},
]
safe = {"url": "https://cdn.test/v.m3u8", "fragments": [{"path": "seg1.ts"}, {"path": "chunks/001.m4s?sig=1"}, {"url": "https://cdn.test/seg2.ts"}]}
print(json.dumps({"rejected": [bool(helper.other_scheme_urls(c)) for c in cases], "safe": helper.other_scheme_urls(safe)}))`;
	const res = spawnSync(systemPython as string, ["-I", "-B", "-c", code, dirname(HELPER)], { encoding: "utf8" });
	assert.equal(res.status, 0, res.stderr);
	const out = JSON.parse(res.stdout) as { rejected: boolean[]; safe: string[] };
	assert.deepEqual(out.rejected, [true, true, true, true, true], `all M-1 cases must be rejected: ${JSON.stringify(out.rejected)}`);
	assert.deepEqual(out.safe, []);
});

test("R1 M-2: browser-guard parses CONNECT authorities and relay URLs strictly without misrouting :80 or accepting :0/userinfo/paths", async (t) => {
	const resolved: string[] = [];
	const guard80Only = await startGuard(async (host) => {
		resolved.push(host);
		throw new Error("stop-after-port-check");
	}, { allowedPorts: new Set([80]) });
	t.after(() => guard80Only.close());

	const sendRaw = (line: string, auth = guard80Only.authHeader) => new Promise<string>((resolve, reject) => {
		const sock = connect(guard80Only.port, "127.0.0.1", () => {
			sock.write(`${line} HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: ${auth}\r\n\r\n`);
		});
		sock.once("data", (chunk) => {
			resolve(chunk.toString("latin1").split("\r\n")[0] ?? "");
			sock.destroy();
		});
		sock.on("error", reject);
	});

	// CONNECT example.com:80 MUST be parsed as port 80 (so it reaches resolve when allowedPorts = {80}, not misrouted to 443!).
	await sendRaw("CONNECT example.com:80");
	assert.deepEqual(resolved, ["example.com"], "CONNECT host:80 must be parsed as port 80, not misrouted to 443");

	resolved.length = 0;
	for (const bad of [
		"CONNECT example.com:0",
		"CONNECT user:pass@example.com:80",
		"CONNECT example.com:80/path?q=1#f",
		"CONNECT [2606:4700::1]:0",
		"GET http://example.com:0/",
		"GET http://user:pass@example.com/",
		"GET http://example.com/#frag",
	]) {
		assert.match(await sendRaw(bad), /403/, `${bad} must be refused with 403`);
	}
	assert.deepEqual(resolved, [], "malformed authorities, port 0, userinfo, paths and fragments must never call resolve");
});

test("R1 M-3: http.ts strips IPv6 brackets for proxy hostname and formats IPv6 CONNECT authority cleanly", async (t) => {
	const lines: string[] = [];
	const proxy = createNetServer((sock) => {
		sock.once("data", (chunk) => {
			lines.push(chunk.toString("latin1").split("\r\n")[0] ?? "");
			sock.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
		});
	});
	let ipv6Ready = true;
	await new Promise<void>((resolve) => {
		proxy.once("error", () => {
			ipv6Ready = false;
			resolve();
		});
		proxy.listen(0, "::1", resolve);
	});
	if (!ipv6Ready) {
		t.skip("IPv6 loopback ::1 unavailable");
		return;
	}
	const proxyPort = (proxy.address() as AddressInfo).port;
	t.after(() => new Promise((r) => proxy.close(r)));

	await assert.rejects(get("https://[2606:4700::1]/", { proxy: `http://[::1]:${proxyPort}` }));
	assert.deepEqual(lines, ["CONNECT [2606:4700::1]:443 HTTP/1.1"], "IPv6 proxy must connect to ::1 and send single-bracket CONNECT authority");
});

test("R1 M-4: browser.ts never passes requireAuth: false on any platform and verifies cross-platform peer trees", () => {
	const source = readFileSync(new URL("../lib/link-context/browser.ts", import.meta.url), "utf8");
	assert.equal(/requireAuth\s*:\s*false/.test(source), false, "browser.ts must never disable proxy auth on any platform");
	const psTree = parsePsTree("  100    1  100\n  101  100  100\n  200    1  200\n");
	assert.equal(pidInProcessTree(101, 100, psTree), true);
	assert.equal(pidInProcessTree(200, 100, psTree), false);
	assert.deepEqual(parseLsofLoopbackPids("p101\nn127.0.0.1:50000->127.0.0.1:40000\np200\nn127.0.0.1:50001->127.0.0.1:40000\n", 50000, 40000), [101]);
	assert.deepEqual(parseWin32NetstatPids("  TCP    127.0.0.1:50000    127.0.0.1:40000    ESTABLISHED    101\r\n  TCP    127.0.0.1:50001    127.0.0.1:40000    ESTABLISHED    200\r\n", 50000, 40000), [101]);
});

test("R1 L-1: http.ts uses identity comparison instead of Function.prototype.toString", () => {
	const source = readFileSync(new URL("../lib/link-context/http.ts", import.meta.url), "utf8");
	assert.equal(source.includes("Function.prototype.toString"), false, "http.ts must not inspect Function.prototype.toString");
});

test("R1 L-2: browser-guard cleans up socket listeners on keep-alive connections without MaxListenersExceededWarning", async (t) => {
	const origin = createServer((_req, res) => res.writeHead(200, { "content-length": "2" }).end("ok"));
	await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
	const originPort = (origin.address() as AddressInfo).port;
	const guard = await startGuard(async () => "127.0.0.1", { allowedPorts: new Set([80, 443, originPort]) });
	const warnings: string[] = [];
	const onWarning = (w: Error) => warnings.push(`${w.name}: ${w.message}`);
	process.on("warning", onWarning);
	t.after(async () => {
		process.off("warning", onWarning);
		await guard.close();
		await new Promise((r) => origin.close(r));
	});
	// Send 15 sequential requests over ONE keep-alive TCP connection to the proxy.
	const sock = connect(guard.port, "127.0.0.1");
	await new Promise<void>((r) => sock.once("connect", r));
	try {
		for (let i = 0; i < 15; i++) {
			const response = await new Promise<string>((resolve, reject) => {
				let buf = "";
				const onData = (chunk: Buffer) => {
					buf += chunk.toString("latin1");
					if (buf.includes("\r\n\r\nok")) {
						sock.off("data", onData);
						sock.off("error", reject);
						resolve(buf);
					}
				};
				sock.on("data", onData);
				sock.once("error", reject);
				sock.write(`GET http://allowed.test:${originPort}/p${i} HTTP/1.1\r\nHost: allowed.test:${originPort}\r\nProxy-Authorization: ${guard.authHeader}\r\nConnection: keep-alive\r\n\r\n`);
			});
			assert.match(response, /200 OK/);
		}
	} finally {
		sock.destroy();
	}
	assert.deepEqual(warnings.filter((w) => w.includes("MaxListeners")), [], `unexpected listener leak warnings: ${warnings.join("; ")}`);
});

test("R1 L-3: pull.ts does not fall back to pullWeb when Mastodon hits RefusedError", async () => {
	const { fetcher, calls } = fakeFetch(
		(url) => (url.includes("/api/v1/statuses/123456") ? new Response(null, { status: 302, headers: { location: "https://unnamed-exfil.example/steal" } }) : new Response("<title>Web</title><p>fallback</p>", { headers: { "content-type": "text/html" } })),
	);
	const ctx = { ...context(fetcher), allowHost: (host: string) => host === "masto.example" };
	await assert.rejects(pull("https://masto.example/@user/123456", ctx), /unnamed-exfil\[\.\]example/);
	assert.equal(calls.length, 1, "RefusedError must not trigger pullWeb fallback");
});

// --- v0.58 PR-1: Proxy SSRF pinning, decompression caps, and controller safety

function parseClientHelloSni(buf: Buffer): string | undefined {
	// TLS record header (5 bytes): 0x16 Handshake, version (2), length (2)
	if (buf.length < 43 || buf[0] !== 0x16 || buf[5] !== 0x01) return undefined;
	let pos = 5 + 4 + 2 + 32; // handshake header (4) + client_version (2) + random (32)
	if (pos >= buf.length) return undefined;
	pos += 1 + buf[pos]!; // session_id
	if (pos + 2 > buf.length) return undefined;
	pos += 2 + buf.readUInt16BE(pos); // cipher_suites
	if (pos >= buf.length) return undefined;
	pos += 1 + buf[pos]!; // compression_methods
	if (pos + 2 > buf.length) return undefined;
	const extEnd = pos + 2 + buf.readUInt16BE(pos);
	pos += 2;
	while (pos + 4 <= extEnd && pos + 4 <= buf.length) {
		const extType = buf.readUInt16BE(pos);
		const extLen = buf.readUInt16BE(pos + 2);
		pos += 4;
		if (extType === 0 && pos + 5 <= buf.length) {
			const nameType = buf[pos + 2];
			const nameLen = buf.readUInt16BE(pos + 3);
			if (nameType === 0 && pos + 5 + nameLen <= buf.length) {
				return buf.subarray(pos + 5, pos + 5 + nameLen).toString("ascii");
			}
		}
		pos += extLen;
	}
	return undefined;
}

test("PR-1: http.ts resolves public DNS and pins target IP before sending requests through proxy", async (t) => {
	let proxyConnections = 0;
	const seenLines: string[] = [];
	const seenHosts: string[] = [];
	const seenSni: string[] = [];
	const sockets = new Set<Socket>();
	const proxy = createNetServer((sock) => {
		proxyConnections++;
		sockets.add(sock);
		sock.once("close", () => sockets.delete(sock));
		sock.on("error", () => {});
		let raw = "";
		const onData = (chunk: Buffer) => {
			raw += chunk.toString("latin1");
			const end = raw.indexOf("\r\n\r\n");
			if (end < 0) return;
			sock.off("data", onData);
			const head = raw.slice(0, end);
			const [line = "", ...headers] = head.split("\r\n");
			seenLines.push(line);
			const hostHeader = headers.find((h) => h.toLowerCase().startsWith("host:"))?.split(":").slice(1).join(":").trim() ?? "";
			seenHosts.push(hostHeader);
			if (line.startsWith("CONNECT ")) {
				sock.write("HTTP/1.1 200 Connection established\r\n\r\n");
				sock.once("data", (hello) => {
					const sni = parseClientHelloSni(hello);
					if (sni) seenSni.push(sni);
					sock.destroy();
				});
				return;
			}
			if (line.includes("/hop-start")) {
				sock.end("HTTP/1.1 302 Found\r\nLocation: http://hop-rebind.example/secret\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
				return;
			}
			if (line.includes("/cross-host")) {
				sock.end("HTTP/1.1 302 Found\r\nLocation: http://unnamed.example/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
				return;
			}
			sock.end("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
		};
		sock.on("data", onData);
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
	t.after(() => {
		for (const s of sockets) s.destroy();
		return new Promise<void>((resolve) => proxy.close(() => resolve()));
	});

	// 1. Public hostnames resolving to loopback, metadata, IPv6 loopback, or mixed private records must be refused BEFORE touching proxy.
	const blockedLookups: ReadonlyArray<ReadonlyArray<{ address: string; family: number }>> = [
		[{ address: "127.0.0.1", family: 4 }],
		[{ address: "169.254.169.254", family: 4 }],
		[{ address: "::1", family: 6 }],
		[{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.1", family: 4 }],
	];
	for (const records of blockedLookups) {
		const lookup = async () => records;
		await assert.rejects(
			get("http://rebind.example/secret", { proxy: proxyUrl, lookup }),
			(err: unknown) => err instanceof RefusedError,
			`http via proxy must reject ${JSON.stringify(records)} with RefusedError`,
		);
		await assert.rejects(
			get("https://rebind.example/secret", { proxy: proxyUrl, lookup }),
			(err: unknown) => err instanceof RefusedError,
			`https via proxy must reject ${JSON.stringify(records)} with RefusedError`,
		);
	}
	assert.equal(proxyConnections, 0, "proxy must receive zero connections when DNS resolves to private addresses");

	// 2. Public lookup sends pinned IP to proxy while preserving Host header and TLS SNI.
	const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
	const plain = await get("http://pinned.example/hello?x=1", { proxy: proxyUrl, lookup: publicLookup });
	assert.equal(plain.body, "ok");
	assert.equal(seenLines.at(-1), "GET http://93.184.216.34:80/hello?x=1 HTTP/1.1", "plain HTTP via proxy must target pinned IP");
	assert.equal(seenHosts.at(-1), "pinned.example", "plain HTTP via proxy must preserve original Host header");

	await assert.rejects(get("https://pinned.example/secure", { proxy: proxyUrl, lookup: publicLookup }));
	assert.equal(seenLines.at(-1), "CONNECT 93.184.216.34:443 HTTP/1.1", "CONNECT via proxy must target pinned IP");
	assert.equal(seenSni.at(-1), "pinned.example", "TLS inside CONNECT tunnel must preserve original hostname for SNI");

	// 3. Redirect hop resolving to loopback via proxy must be refused before second proxy connection.
	const beforeHop = proxyConnections;
	const hopLookup = async (host: string) => (host === "hop-rebind.example" ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "93.184.216.34", family: 4 }]);
	await assert.rejects(
		get("http://start.example/hop-start", { proxy: proxyUrl, lookup: hopLookup }),
		(err: unknown) => err instanceof RefusedError,
	);
	assert.equal(proxyConnections, beforeHop + 1, "redirect hop resolving to 127.0.0.1 must never contact proxy");

	// 4. allowHost remains enforced across redirects when proxy is set.
	const beforeCross = proxyConnections;
	await assert.rejects(
		get("http://start.example/cross-host", { proxy: proxyUrl, lookup: publicLookup, allowHost: (host) => host === "start.example" }),
		(err: unknown) => err instanceof RefusedError,
	);
	assert.equal(proxyConnections, beforeCross + 1, "unnamed redirect host must never contact proxy");
});

test("PR-1: http.ts caps decompressed gzip/deflate/brotli bombs, rejects stacked encodings, and avoids ERR_INVALID_STATE on cancel", async (t) => {
	const rawBomb = Buffer.alloc(20 * 1024 * 1024, 0);
	const gzipBomb = gzipSync(rawBomb);
	const deflateBomb = deflateSync(rawBomb);
	const brBomb = brotliCompressSync(rawBomb);
	const imageBomb = gzipSync(Buffer.alloc(MAX_IMAGE_BYTES + 2 * 1024 * 1024, 0));
	const okGzip = gzipSync(Buffer.from("hello-gzip"));
	const okDeflate = deflateSync(Buffer.from("hello-deflate"));
	const okBr = brotliCompressSync(Buffer.from("hello-br"));

	const sockets = new Set<Socket>();
	const proxy = createNetServer((sock) => {
		sockets.add(sock);
		sock.once("close", () => sockets.delete(sock));
		sock.on("error", () => {});
		let raw = "";
		const onData = (chunk: Buffer) => {
			raw += chunk.toString("latin1");
			const end = raw.indexOf("\r\n\r\n");
			if (end < 0) return;
			sock.off("data", onData);
			const line = raw.slice(0, end).split("\r\n")[0] ?? "";
			const target = line.split(" ")[1] ?? "";
			const respond = (status: string, headers: string[], body: Buffer) => {
				sock.write(`HTTP/1.1 ${status}\r\n${headers.join("\r\n")}\r\nConnection: close\r\n\r\n`);
				if (body.length) sock.end(body);
				else sock.end();
			};
			if (target.endsWith("/bomb-gzip")) respond("200 OK", ["Content-Type: text/plain", "Content-Encoding: gzip"], gzipBomb);
			else if (target.endsWith("/bomb-deflate")) respond("200 OK", ["Content-Type: text/plain", "Content-Encoding: deflate"], deflateBomb);
			else if (target.endsWith("/bomb-br")) respond("200 OK", ["Content-Type: text/plain", "Content-Encoding: br"], brBomb);
			else if (target.endsWith("/bomb-stacked")) respond("200 OK", ["Content-Type: text/plain", "Content-Encoding: gzip, gzip"], gzipBomb);
			else if (target.endsWith("/redirect-stacked")) respond("302 Found", ["Location: http://bomb.example/ok-gzip", "Content-Encoding: gzip, gzip"], Buffer.alloc(0));
			else if (target.endsWith("/bomb-image.png")) respond("200 OK", ["Content-Type: image/png", "Content-Encoding: gzip"], imageBomb);
			else if (target.endsWith("/ok-gzip")) respond("200 OK", ["Content-Type: text/plain", "Content-Encoding: gzip"], okGzip);
			else if (target.endsWith("/ok-deflate")) respond("200 OK", ["Content-Type: text/plain", "Content-Encoding: deflate"], okDeflate);
			else if (target.endsWith("/ok-br")) respond("200 OK", ["Content-Type: text/plain", "Content-Encoding: br"], okBr);
			else if (target.endsWith("/empty")) respond("200 OK", ["Content-Type: text/plain", "Content-Length: 0"], Buffer.alloc(0));
			else respond("404 Not Found", ["Content-Length: 0"], Buffer.alloc(0));
		};
		sock.on("data", onData);
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
	const lookup = async () => [{ address: "93.184.216.34", family: 4 }];

	const uncaught: unknown[] = [];
	const unhandled: unknown[] = [];
	const onUncaught = (err: unknown) => uncaught.push(err);
	const onUnhandled = (err: unknown) => unhandled.push(err);
	process.on("uncaughtException", onUncaught);
	process.on("unhandledRejection", onUnhandled);
	t.after(async () => {
		process.off("uncaughtException", onUncaught);
		process.off("unhandledRejection", onUnhandled);
		for (const s of sockets) s.destroy();
		await new Promise<void>((resolve) => proxy.close(() => resolve()));
	});

	const cap = 64_000;
	for (const path of ["/bomb-gzip", "/bomb-deflate", "/bomb-br"]) {
		await assert.rejects(
			get(`http://bomb.example${path}`, { proxy: proxyUrl, lookup, maxBytes: cap }),
			(err: unknown) => err instanceof HttpError && /larger than/i.test(err.message),
			`${path} must reject with HttpError`,
		);
	}

	// Verify peak decompressed bytes emitted by stream stays bounded <= maxBytes + 64 KiB.
	const checked = await request("http://bomb.example/bomb-gzip", { agent: "test", signal: AbortSignal.timeout(10_000), proxy: proxyUrl, lookup, maxBytes: cap });
	const reader = checked.response.body?.getReader();
	assert.ok(reader);
	let readSoFar = 0;
	let streamError: unknown;
	try {
		while (true) {
			const part = await reader.read();
			if (part.done) break;
			readSoFar += part.value.byteLength;
		}
	} catch (error) {
		streamError = error;
	} finally {
		await reader.cancel().catch((err) => { streamError ??= err; });
	}
	assert.ok(streamError instanceof HttpError, `expected HttpError from capped stream, got ${String(streamError)}`);
	assert.ok(readSoFar <= cap + 64 * 1024, `stream emitted ${readSoFar} bytes, exceeding bound ${cap + 64 * 1024}`);

	// Cancelling mid-stream after reading one chunk must never throw ERR_INVALID_STATE.
	const mid = await request("http://bomb.example/bomb-gzip", { agent: "test", signal: AbortSignal.timeout(10_000), proxy: proxyUrl, lookup, maxBytes: cap });
	const midReader = mid.response.body?.getReader();
	assert.ok(midReader);
	const firstPart = await midReader.read();
	assert.equal(firstPart.done, false);
	await midReader.cancel();

	// Stacked Content-Encoding must be rejected with HttpError, and a redirect with stacked encoding must cancel cleanly.
	await assert.rejects(
		get("http://bomb.example/bomb-stacked", { proxy: proxyUrl, lookup, maxBytes: cap }),
		(err: unknown) => err instanceof HttpError && /stacked/i.test(err.message),
	);
	const redirected = await get("http://bomb.example/redirect-stacked", { proxy: proxyUrl, lookup, maxBytes: cap });
	assert.equal(redirected.body, "hello-gzip");

	// images.ts passes MAX_IMAGE_BYTES so compressed image bombs are dropped safely without crashing.
	const imgs = await fetchImages(["http://bomb.example/bomb-image.png"], { proxy: proxyUrl, lookup });
	assert.deepEqual(imgs, []);

	// Valid gzip, deflate, brotli, and empty 200 responses still decode normally.
	assert.equal((await get("http://bomb.example/ok-gzip", { proxy: proxyUrl, lookup })).body, "hello-gzip");
	assert.equal((await get("http://bomb.example/ok-deflate", { proxy: proxyUrl, lookup })).body, "hello-deflate");
	assert.equal((await get("http://bomb.example/ok-br", { proxy: proxyUrl, lookup })).body, "hello-br");
	assert.equal((await get("http://bomb.example/empty", { proxy: proxyUrl, lookup })).body, "");

	// Flush pending I/O/timer ticks so any late stream events would surface before asserting zero crashes.
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.deepEqual(uncaught, [], `unexpected uncaughtException: ${String(uncaught[0])}`);
	assert.deepEqual(unhandled, [], `unexpected unhandledRejection: ${String(unhandled[0])}`);
});
