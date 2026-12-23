/**
 * Exact hosts with the official documentation of languages, protocols, browsers
 * and databases, where only their owners can put a page. A model knows them by
 * heart, and a request there tells no stranger anything, so the host guard
 * (host-guard.ts) lets them pass (ignoring a leading `www.`). Subdomains do not
 * inherit passage, and a site with pages by anyone, such as a code or package
 * host, does not belong here.
 */
export const DOCUMENTATION_SITES: readonly string[] = [
	// Web and network standards.
	"developer.mozilla.org", "w3.org", "whatwg.org", "html.spec.whatwg.org", "dom.spec.whatwg.org", "fetch.spec.whatwg.org", "url.spec.whatwg.org", "streams.spec.whatwg.org", "ietf.org", "datatracker.ietf.org", "rfc-editor.org", "ecma-international.org", "tc39.es", "unicode.org", "iana.org", "modelcontextprotocol.io", "spec.modelcontextprotocol.io", "json-schema.org", "openapis.org", "spec.openapis.org",
	// Browsers and platforms.
	"webkit.org", "developer.apple.com", "developer.chrome.com", "web.dev", "caniuse.com", "learn.microsoft.com", "developer.android.com", "kernel.org", "docs.kernel.org", "man7.org", "specifications.freedesktop.org",
	// Languages and their tools.
	"docs.python.org", "peps.python.org", "nodejs.org", "typescriptlang.org", "doc.rust-lang.org", "go.dev", "docs.oracle.com", "docs.swift.org", "kotlinlang.org", "cppreference.com", "en.cppreference.com", "ruby-lang.org", "docs.ruby-lang.org", "php.net",
	// Databases, servers and security.
	"sqlite.org", "postgresql.org", "dev.mysql.com", "redis.io", "nginx.org", "httpd.apache.org", "caddyserver.com", "docs.docker.com", "kubernetes.io", "openssl.org", "docs.openssl.org", "rustsec.org", "nvd.nist.gov", "cve.org",
];
