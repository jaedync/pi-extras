/**
 * wv lift: the brand tokens come from the page mechanically. These tests feed
 * assignRoles the raw facts that the page collector returns, so the rules
 * that pick the ground, the inks, the accent, the fonts and the springs are
 * pinned without a browser.
 */
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { assignRoles, easeKind, parseColor, scrubMarkup, stripTransitions, toHex } from "../skills/walkthrough-video/scripts/film/tokens.mjs";
import { collectPageFacts } from "../skills/walkthrough-video/scripts/film/lift-page.mjs";
import * as liftMod from "../skills/walkthrough-video/scripts/film/lift.mjs";

const { brandCss, crashRetrySize, fontFile, fontFormat } = liftMod;

test("colours normalise to lower-case hex, with alpha only when it is not 1", () => {
	assert.deepEqual(parseColor("rgb(46, 35, 32)"), { r: 46, g: 35, b: 32, a: 1 });
	assert.deepEqual(parseColor("rgba(212,133,106,0.25)"), { r: 212, g: 133, b: 106, a: 0.25 });
	assert.deepEqual(parseColor("#FFF"), { r: 255, g: 255, b: 255, a: 1 });
	assert.deepEqual(parseColor("#d4856a80").a, 128 / 255);
	assert.equal(parseColor("transparent").a, 0);
	assert.equal(parseColor("var(--x)"), null);
	assert.equal(toHex("rgb(250, 245, 242)"), "#faf5f2");
	assert.equal(toHex("rgba(212, 133, 106, 0.25)"), "#d4856a40");
	assert.equal(toHex("#FFFFFF"), "#ffffff");
});

test("a curve that overshoots is a spring; the rest are eases", () => {
	assert.equal(easeKind("cubic-bezier(0.34, 1.56, 0.64, 1)"), "spring");
	assert.equal(easeKind("cubic-bezier(0.4, 0, 0.2, 1)"), "ease");
	assert.equal(easeKind("cubic-bezier(0.6, -0.28, 0.74, 0.05)"), "anticipate");
	assert.equal(easeKind("linear"), "linear");
});

test("transitions are removed from a lifted stylesheet, animations stay", () => {
	const css = ".a { color: red; transition: opacity 0.2s ease; }\n.b { transition-duration: 1s; animation: pop 1s; }";
	const out = stripTransitions(css);
	assert.doesNotMatch(out, /transition/);
	assert.match(out, /color: red/);
	assert.match(out, /animation: pop 1s/);
});

const RAW = {
	url: "http://example.test/",
	viewport: { width: 1920, height: 1080 },
	vars: [
		{ name: "--bg", value: "#faf5f2", computed: "#faf5f2" },
		{ name: "--surface", value: "#ffffff", computed: "#ffffff" },
		{ name: "--header-bg", value: "#2e2320", computed: "#2e2320" },
		{ name: "--header-text", value: "#f0e8e2", computed: "#f0e8e2" },
		{ name: "--accent", value: "#d4856a", computed: "#d4856a" },
		{ name: "--accent-glow", value: "rgba(212,133,106,0.25)", computed: "rgba(212,133,106,0.25)" },
		{ name: "--sidebar-w", value: "280px", computed: "280px" },
	],
	grounds: [
		{ color: "rgb(46, 35, 32)", share: 0.93, selector: "div.landing", image: "radial-gradient(...)" },
		{ color: "rgb(255, 255, 255)", share: 0.05, selector: "div.card" },
	],
	texts: [
		{ color: "rgb(240, 232, 226)", family: "Karla", weight: 800, size: 64, chars: 7, ground: "rgb(46, 35, 32)", variation: "normal", selector: "h1.logo" },
		{ color: "rgb(201, 188, 174)", family: "Instrument Sans", weight: 600, size: 18, chars: 40, ground: "rgb(46, 35, 32)", variation: "normal", selector: "p.sub" },
		{ color: "rgb(179, 162, 148)", family: "Instrument Sans", weight: 400, size: 14, chars: 30, ground: "rgb(46, 35, 32)", variation: "normal", selector: "p.url" },
		{ color: "rgb(58, 46, 40)", family: "Recursive", weight: 800, size: 40, chars: 2, ground: "rgb(255, 255, 255)", variation: "\"CASL\" 0.5", selector: "div.card-value" },
	],
	fontFaces: [{ family: "Karla", src: "http://example.test/fonts/karla.woff2", weight: "400 800", style: "normal" }],
	easings: [
		{ value: "cubic-bezier(0.34, 1.56, 0.64, 1)", selector: ".card", prop: "transition" },
		{ value: "cubic-bezier(0.34, 1.56, 0.64, 1)", selector: ".pop", prop: "animation" },
		{ value: "cubic-bezier(0.4, 0, 0.2, 1)", selector: ".fade", prop: "transition" },
		{ value: "ease", selector: ".x", prop: "transition" },
	],
	keyframes: [{ name: "heroCardDeal", css: "@keyframes heroCardDeal { }" }],
	literals: [{ selector: ".tagline", prop: "color", value: "#b3a294" }],
};

test("roles: the ground is the largest painted colour, the ink the main text on it", () => {
	const t = assignRoles(RAW);
	assert.equal(t.ground.color, "#2e2320");
	assert.equal(t.ground.var, "--header-bg");
	assert.equal(t.ground.selector, "div.landing");
	assert.equal(t.ink.color, "#f0e8e2");
	assert.equal(t.ink.var, "--header-text");
	assert.deepEqual(t.inkSecondary.map((i) => i.color), ["#c9bcae", "#b3a294"]);
});

test("roles: surfaces, accent, palette and fonts", () => {
	const t = assignRoles(RAW);
	assert.deepEqual(t.surfaces.map((s) => [s.var, s.color]), [["--bg", "#faf5f2"], ["--surface", "#ffffff"]]);
	assert.equal(t.accent.color, "#d4856a");
	assert.equal(t.accent.var, "--accent");
	assert.equal(t.palette["--accent-glow"], "#d4856a40");
	assert.equal(t.palette["--sidebar-w"], undefined, "only colours go in the palette");
	const karla = t.fonts.find((f) => f.family === "Karla");
	assert.equal(karla.role, "display");
	assert.equal(karla.weight, 800);
	const rec = t.fonts.find((f) => f.family === "Recursive");
	assert.equal(rec.weight, 800);
	assert.equal(rec.variation, '"CASL" 0.5');
	assert.equal(t.fonts.find((f) => f.family === "Instrument Sans").weight, 600);
});

test("roles: the motion language lists springs first, with their use counts", () => {
	const t = assignRoles(RAW);
	assert.deepEqual(t.motion.springs, [{ value: "cubic-bezier(0.34, 1.56, 0.64, 1)", uses: 2, selectors: [".card", ".pop"] }]);
	assert.equal(t.motion.eases[0].value, "cubic-bezier(0.4, 0, 0.2, 1)");
	assert.deepEqual(t.motion.keyframes, ["heroCardDeal"]);
});

test("inks by ground: each ground lists its text colours, heaviest first", async () => {
	const { inksByGround } = await import("../skills/walkthrough-video/scripts/film/tokens.mjs");
	const table = inksByGround(RAW.texts, { "#f0e8e2": "--header-text" });
	assert.deepEqual(Object.keys(table), ["#2e2320", "#ffffff"]);
	assert.deepEqual(table["#2e2320"].map((i) => i.color), ["#f0e8e2", "#c9bcae", "#b3a294"]);
	assert.equal(table["#2e2320"][0].var, "--header-text");
	assert.equal(table["#ffffff"][0].color, "#3a2e28");
});

test("lifted markup names the app at app.example, never at its local address", () => {
	const html = '<a href="http://127.0.0.1:47811/ukb4t">127.0.0.1:47811/ukb4t</a><span>localhost:3000</span><i>http://192.168.1.4:8080/x</i><b>pointer.jaedyn.me</b>';
	const { html: out, replaced } = scrubMarkup(html, "http://127.0.0.1:47811/");
	assert.equal(out, '<a href="https://app.example/ukb4t">app.example/ukb4t</a><span>app.example</span><i>https://app.example/x</i><b>pointer.jaedyn.me</b>');
	assert.equal(replaced, 4);
	assert.equal(scrubMarkup("<p>hi</p>", "https://app.test/").replaced, 0);
});

test("a lift whose page crashed (a WebGL page under memory pressure) is tried once more at 1280x720", () => {
	assert.deepEqual(crashRetrySize(new Error("page.screenshot: Target crashed"), { width: 1920, height: 1080 }), { width: 1280, height: 720 });
	assert.equal(crashRetrySize(new Error("net::ERR_CONNECTION_REFUSED"), { width: 1920, height: 1080 }), null);
	assert.equal(crashRetrySize(new Error("Target crashed"), { width: 1280, height: 720 }), null);
});

test("a lifted font file keeps its name, takes a query string off, and never overwrites its twin", () => {
	assert.equal(fontFile("https://app.test/fonts/inter.woff2?v=3"), "inter.woff2");
	assert.equal(fontFile("https://app.test/fonts/a/b/Inter-Bold.otf"), "Inter-Bold.otf");
	const taken = new Set(["inter.woff2"]);
	assert.equal(fontFile("https://cdn.test/other/inter.woff2", taken), "inter-2.woff2");
	assert.equal(fontFile("https://cdn.test/other/inter.woff2", new Set(["inter.woff2", "inter-2.woff2"])), "inter-3.woff2");
	assert.equal(fontFile("https://app.test/fonts/%20"), "font");
});

test("a font face names its real format, and an apostrophe in a family stays in the CSS string", () => {
	assert.equal(fontFormat("inter.woff2"), "woff2");
	assert.equal(fontFormat("inter.woff"), "woff");
	assert.equal(fontFormat("Inter.ttf"), "truetype");
	assert.equal(fontFormat("Inter.otf"), "opentype");
	assert.equal(fontFormat("inter.bin"), null);
	const tokens = { palette: {}, ground: null, ink: null, inkSecondary: [], accent: null, motion: { springs: [] }, fonts: [] };
	const css = brandCss(tokens, [
		{ family: "Inter", file: "Inter.ttf", weight: 400, style: "normal" },
		{ family: "Bob's Font", file: "bob.woff2", weight: 700, style: "normal" },
		{ family: "Odd", file: "odd.bin", weight: 400, style: "normal" },
	]);
	assert.match(css, /url\('fonts\/Inter\.ttf'\) format\('truetype'\)/);
	assert.match(css, /font-family: 'Bob\\'s Font'/);
	assert.match(css, /url\('fonts\/odd\.bin'\);/, "an unknown extension gets no format hint");
	assert.doesNotMatch(css, /format\('woff2'\);\n  font-weight: 400;\n  font-style: normal;\n}\n@font-face \{\n  font-family: 'Odd'/);
});

test("a private address is replaced only as a whole address, and only inside its own range", () => {
	const scrub = (html) => scrubMarkup(html, "https://app.test/").html;
	assert.equal(scrub("<p>10.0.0.7</p>"), "<p>app.example</p>");
	assert.equal(scrub("<p>192.168.15.4:8080</p>"), "<p>app.example</p>");
	assert.equal(scrub("<p>http://172.20.3.4/x</p>"), "<p>https://app.example/x</p>");
	// Not private: 110.1.2.3 is not 10.x, and 172.32 is outside 172.16 to 172.31.
	assert.equal(scrub("<p>110.1.2.3</p>"), "<p>110.1.2.3</p>");
	assert.equal(scrub("<p>172.32.0.1</p>"), "<p>172.32.0.1</p>");
	// An octet above 255 is not an address.
	assert.equal(scrub("<p>10.999.0.1</p>"), "<p>10.999.0.1</p>");
	assert.equal(scrub("<p>x10.0.0.1y</p>"), "<p>x10.0.0.1y</p>");
});

test("collectPageFacts rejects unsafe @font-face URLs and caps collected font faces at 32", () => {
	class CSSKeyframesRule {}
	class CSSStyleRule {}
	class CSSFontFaceRule {
		constructor(family, src) {
			this.style = {
				getPropertyValue: (prop) => {
					if (prop === "font-family") return family;
					if (prop === "src") return src;
					if (prop === "font-weight") return "400";
					if (prop === "font-style") return "normal";
					return "";
				},
			};
		}
	}
	const rules = [
		new CSSFontFaceRule("FileFont", "url('file:///etc/passwd')"),
		new CSSFontFaceRule("DataFont", "url('data:font/woff2;base64,AAAA')"),
		new CSSFontFaceRule("FtpFont", "url('ftp://cdn.example/f.woff2')"),
		new CSSFontFaceRule("CredFont", "url('https://user:pass@cdn.example/f.woff2')"),
		new CSSFontFaceRule("OkFont", "url('https://cdn.example/ok.woff2')"),
		...Array.from({ length: 35 }, (_, i) => new CSSFontFaceRule(`Extra${i}`, `url('https://cdn.example/f${i}.woff2')`)),
	];
	const sandbox = {
		innerWidth: 100,
		innerHeight: 100,
		URL,
		NodeFilter: { SHOW_TEXT: 4 },
		CSSKeyframesRule,
		CSSFontFaceRule,
		CSSStyleRule,
		location: { href: "https://app.example/start" },
		getComputedStyle: () => ({
			backgroundColor: "rgb(255, 255, 255)",
			backgroundImage: "none",
			getPropertyValue: () => "",
		}),
		document: {
			title: "Synthetic",
			documentElement: {},
			body: {},
			elementFromPoint: () => null,
			createTreeWalker: () => ({ nextNode: () => null }),
			styleSheets: [{ href: "https://app.example/app.css", cssRules: rules }],
		},
	};
	const facts = vm.runInNewContext(`(${collectPageFacts.toString()})()`, sandbox);
	assert.equal(facts.fontFaces.length, 32);
	assert.equal(facts.fontFaces[0].src, null, "file: URL must be rejected");
	assert.equal(facts.fontFaces[1].src, null, "data: URL must be rejected");
	assert.equal(facts.fontFaces[2].src, null, "ftp: URL must be rejected");
	assert.equal(facts.fontFaces[3].src, null, "credential-bearing URL must be rejected");
	assert.equal(facts.fontFaces[4].src, "https://cdn.example/ok.woff2");
});

test("validateFontUrl and fetchValidatedFont block SSRF, unsafe schemes, private DNS, bad redirects, and oversize bodies", async () => {
	const { isPrivateHost, validateFontUrl, fetchValidatedFont } = liftMod;
	assert.equal(typeof isPrivateHost, "function");
	assert.equal(typeof validateFontUrl, "function");
	assert.equal(typeof fetchValidatedFont, "function");

	const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
	const blockedUrls = [
		"file:///etc/passwd",
		"data:font/woff2;base64,AAAA",
		"ftp://cdn.example/f.woff2",
		"https://user:pass@cdn.example/f.woff2",
		"http://127.0.0.1/f.woff2",
		"http://169.254.169.254/latest/meta-data/",
		"http://[::1]/f.woff2",
		"http://[::ffff:127.0.0.1]/f.woff2",
		"http://100.64.0.1/f.woff2",
		"http://localhost/f.woff2",
		"http://service.internal/f.woff2",
	];
	let calls = 0;
	const requestContext = {
		get: async () => {
			calls += 1;
			return { status: () => 200, ok: () => true, headers: () => ({}), body: async () => Buffer.from("font") };
		},
	};
	for (const bad of blockedUrls) {
		const checked = await validateFontUrl(bad, { lookup: publicLookup });
		assert.equal(checked.ok, false, `validateFontUrl must reject ${bad}`);
		const fetched = await fetchValidatedFont(requestContext, bad, { lookup: publicLookup });
		assert.equal(fetched.ok, false, `fetchValidatedFont must reject ${bad}`);
	}
	assert.equal(calls, 0, "requestContext.get must never run for blocked URLs");

	// Public hostnames whose DNS returns private IPv4 or IPv6 are blocked before connecting.
	for (const privIp of ["127.0.0.1", "169.254.169.254", "10.0.0.1", "::1", "::ffff:127.0.0.1", "fe80::1", "fc00::1"]) {
		const res = await fetchValidatedFont(requestContext, "https://rebind.example/font.woff2", {
			lookup: async () => [{ address: privIp }],
		});
		assert.equal(res.ok, false, `DNS answer ${privIp} must be blocked`);
	}
	assert.equal(calls, 0, "requestContext.get must never run when DNS returns a private IP");

	// Redirect from public host to metadata/loopback is blocked with maxRedirects: 0.
	for (const target of ["http://169.254.169.254/latest/meta-data/", "http://127.0.0.1/secret.woff2"]) {
		const seenOpts = [];
		let disposed = 0;
		const redirCtx = {
			get: async (u, opts) => {
				seenOpts.push({ u, opts });
				return {
					status: () => 302,
					ok: () => false,
					headers: () => ({ location: target }),
					body: async () => Buffer.alloc(0),
					dispose: async () => { disposed += 1; },
				};
			},
		};
		const res = await fetchValidatedFont(redirCtx, "https://cdn.example/f.woff2", { lookup: publicLookup });
		assert.equal(res.ok, false, `redirect to ${target} must be blocked`);
		assert.equal(seenOpts.length, 1, "must not connect to private redirect target");
		assert.equal(seenOpts[0].opts.maxRedirects, 0);
		assert.equal(disposed, 1);
	}

	// Redirect chain exceeding 3 hops is blocked.
	let hops = 0;
	const loopCtx = {
		get: async (u) => {
			hops += 1;
			return {
				status: () => 302,
				ok: () => false,
				headers: () => ({ location: `https://cdn.example/hop-${hops}.woff2` }),
				body: async () => Buffer.alloc(0),
				dispose: async () => {},
			};
		},
	};
	const tooMany = await fetchValidatedFont(loopCtx, "https://cdn.example/hop-0.woff2", { lookup: publicLookup });
	assert.equal(tooMany.ok, false);
	assert.equal(hops, 4);

	// Oversized content-length header is rejected before reading body.
	let bodyReads = 0;
	const bigHeaderCtx = {
		get: async () => ({
			status: () => 200,
			ok: () => true,
			headers: () => ({ "content-length": "99999999" }),
			body: async () => { bodyReads += 1; return Buffer.alloc(10); },
			dispose: async () => {},
		}),
	};
	const bigHeader = await fetchValidatedFont(bigHeaderCtx, "https://cdn.example/big.woff2", { lookup: publicLookup, maxBytes: 1024 });
	assert.equal(bigHeader.ok, false);
	assert.equal(bodyReads, 0);

	// Oversized response body (> maxBytes) is rejected.
	const bigBodyCtx = {
		get: async () => ({
			status: () => 200,
			ok: () => true,
			headers: () => ({}),
			body: async () => Buffer.alloc(2048),
			dispose: async () => {},
		}),
	};
	const bigBody = await fetchValidatedFont(bigBodyCtx, "https://cdn.example/big-body.woff2", { lookup: publicLookup, maxBytes: 1024 });
	assert.equal(bigBody.ok, false);

	// Request timeout / transport error rejects cleanly.
	const timeoutCtx = {
		get: async () => { throw new Error("Request timed out"); },
	};
	const timedOut = await fetchValidatedFont(timeoutCtx, "https://cdn.example/slow.woff2", { lookup: publicLookup, timeoutMs: 250 });
	assert.equal(timedOut.ok, false);
	assert.match(timedOut.reason, /timed out/i);

	// Local dev server allowedLocalOrigin allows same-origin fonts only.
	const localOrigin = "http://127.0.0.1:47811";
	let localHits = 0;
	const localCtx = {
		get: async (u) => {
			localHits += 1;
			if (u.endsWith("/redir-private")) {
				return {
					status: () => 302,
					ok: () => false,
					headers: () => ({ location: "http://127.0.0.1:9999/secret" }),
					body: async () => Buffer.alloc(0),
					dispose: async () => {},
				};
			}
			return {
				status: () => 200,
				ok: () => true,
				headers: () => ({ "content-length": "4" }),
				body: async () => Buffer.from("woff"),
				dispose: async () => {},
			};
		},
	};
	const sameOrigin = await fetchValidatedFont(localCtx, "http://127.0.0.1:47811/fonts/a.woff2", { allowedLocalOrigin: localOrigin });
	assert.equal(sameOrigin.ok, true);
	assert.equal(sameOrigin.body.toString(), "woff");
	assert.equal(localHits, 1);

	const otherPort = await fetchValidatedFont(localCtx, "http://127.0.0.1:9999/fonts/a.woff2", { allowedLocalOrigin: localOrigin });
	assert.equal(otherPort.ok, false);
	const metadata = await fetchValidatedFont(localCtx, "http://169.254.169.254/a.woff2", { allowedLocalOrigin: localOrigin });
	assert.equal(metadata.ok, false);
	assert.equal(localHits, 1, "cross-port and metadata targets must never be fetched");

	const redirOffOrigin = await fetchValidatedFont(localCtx, "http://127.0.0.1:47811/redir-private", { allowedLocalOrigin: localOrigin });
	assert.equal(redirOffOrigin.ok, false);
	assert.equal(localHits, 2, "redirect off allowedLocalOrigin must stop before second hop");

	// Public host classification, public redirect success, DNS failure, and HTTP error paths.
	assert.equal(isPrivateHost("fonts.gstatic.com"), false);
	assert.equal(isPrivateHost("93.184.216.34"), false);
	assert.equal(isPrivateHost("2606:2800:220:1:248:1893:25c8:1946"), false);
	for (const priv of ["", "metadata", "a.local", "a.localhost", "a.home.arpa", "0.0.0.0", "172.16.0.1", "192.168.1.1", "224.0.0.1", "::", "::1", "2002:7f00:1::1", "2001::1", "2001:2::1", "2001:10::1", "2001:20::1", "2001:db8::1", "3fff::1", "fe80::1%eth0"]) {
		assert.equal(isPrivateHost(priv), true, `isPrivateHost must block ${priv}`);
	}

	const dnsFail = await validateFontUrl("https://cdn.example/f.woff2", {
		lookup: async () => { throw new Error("ENOTFOUND"); },
	});
	assert.equal(dnsFail.ok, false);
	const dnsEmpty = await validateFontUrl("https://cdn.example/f.woff2", {
		lookup: async () => [],
	});
	assert.equal(dnsEmpty.ok, false);

	const pubRedirCtx = {
		get: async (u) => {
			if (u.endsWith("/old.woff2")) {
				return {
					status: () => 301,
					ok: () => false,
					headers: () => ({ location: "/new.woff2" }),
					body: async () => Buffer.alloc(0),
					dispose: async () => {},
				};
			}
			return {
				status: () => 200,
				ok: () => true,
				headers: () => ({ "content-length": "5" }),
				body: async () => Buffer.from("woff2"),
				dispose: async () => {},
			};
		},
	};
	const pubRedir = await fetchValidatedFont(pubRedirCtx, "https://cdn.example/old.woff2", { lookup: publicLookup });
	assert.equal(pubRedir.ok, true);
	assert.equal(pubRedir.url, "https://cdn.example/new.woff2");
	assert.equal(pubRedir.body.toString(), "woff2");

	const notFoundCtx = {
		get: async () => ({ status: () => 404, ok: () => false, headers: () => ({}), body: async () => Buffer.alloc(0), dispose: async () => {} }),
	};
	const notFound = await fetchValidatedFont(notFoundCtx, "https://cdn.example/missing.woff2", { lookup: publicLookup });
	assert.equal(notFound.ok, false);
	assert.match(notFound.reason, /HTTP 404/);
});
