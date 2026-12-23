/**
 * Sites with the official documentation of languages, protocols, browsers and
 * databases, where only their owners can put a page. A model knows them by
 * heart, and a request there tells no stranger anything, so the host guard
 * (host-guard.ts) lets them pass. A site with pages by anyone, such as a code
 * or package host, does not belong here.
 */
export const DOCUMENTATION_SITES: readonly string[] = [
	// Web and network standards.
	"developer.mozilla.org", "w3.org", "whatwg.org", "ietf.org", "rfc-editor.org", "ecma-international.org", "tc39.es", "unicode.org", "iana.org", "modelcontextprotocol.io", "json-schema.org", "openapis.org",
	// Browsers and platforms.
	"webkit.org", "developer.apple.com", "developer.chrome.com", "web.dev", "caniuse.com", "learn.microsoft.com", "developer.android.com", "kernel.org", "man7.org", "freedesktop.org",
	// Languages and their tools.
	"docs.python.org", "peps.python.org", "nodejs.org", "typescriptlang.org", "doc.rust-lang.org", "go.dev", "docs.oracle.com", "docs.swift.org", "kotlinlang.org", "cppreference.com", "ruby-lang.org", "php.net",
	// Databases, servers and security.
	"sqlite.org", "postgresql.org", "dev.mysql.com", "redis.io", "nginx.org", "httpd.apache.org", "caddyserver.com", "docs.docker.com", "kubernetes.io", "openssl.org", "rustsec.org", "nvd.nist.gov", "cve.org",
];
