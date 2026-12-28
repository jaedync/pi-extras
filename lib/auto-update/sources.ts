/**
 * Which settings.json `packages` entries auto-update manages, and how a set
 * rewrites them. Managed: `npm:<name>` without a version, and git sources
 * without a ref, plus entries that already name a store folder. Pinned
 * entries and other local paths stay as the user wrote them.
 *
 * Git source parsing follows Pi's own (pi-coding-agent utils/git.js
 * splitRef), so an entry counts as pinned here exactly when Pi pins it.
 */
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ManagedEntry, UpdateSet } from "./state.ts";

export type Origin =
	| { readonly kind: "npm"; readonly source: string; readonly name: string; readonly key: string; readonly label: string }
	| { readonly kind: "git"; readonly source: string; readonly url: string; readonly key: string; readonly label: string };

export type Classified =
	| { readonly kind: "managed"; readonly origin: Origin }
	| { readonly kind: "store"; readonly key: string }
	| { readonly kind: "pinned" }
	| { readonly kind: "local" };

const CONTROL_OR_SPACE = /[\s\x00-\x1f\x7f]/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const NPM_NAME = /^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/i;
const NPM_SPEC = /^((?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*)(?:@([^\s\x00-\x1f\x7f]+))?$/i;
const NPM_VERSION = /^[0-9A-Za-z][0-9A-Za-z._+-]*$/;
const SAFE_HOST = /^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?)$/;
const GIT_REF_FORBIDDEN = /[~^:?*[\\\s\x00-\x1f\x7f]|@\{|\.\./;

export function isSafeNpmName(name: string): boolean {
	return NPM_NAME.test(name);
}

export function isSafeNpmVersion(version: string): boolean {
	return NPM_VERSION.test(version) && !version.includes("..");
}

function safeDecodeUriComponent(text: string): string | undefined {
	if (/%(?![0-9a-fA-F]{2})/.test(text)) return undefined;
	return text.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

export function isSafeGitUrl(url: string): boolean {
	if (!url || url.startsWith("-") || CONTROL_OR_SPACE.test(url)) return false;
	const scp = url.match(/^git@([^:/]+):(.+)$/);
	if (scp) {
		const host = scp[1] ?? "";
		const repoPath = scp[2] ?? "";
		return SAFE_HOST.test(host) && repoPath.length > 0 && !repoPath.startsWith("-") && !repoPath.includes("::");
	}
	if (!/^(https?|ssh|git):\/\//i.test(url)) return false;
	const parsed = URL.parse(url);
	if (!parsed) return false;
	const protocol = parsed.protocol.toLowerCase();
	if (protocol !== "http:" && protocol !== "https:" && protocol !== "ssh:" && protocol !== "git:") return false;
	if (protocol === "ssh:" && parsed.username) {
		if (parsed.username.startsWith("-")) return false;
		const decoded = safeDecodeUriComponent(parsed.username);
		if (decoded === undefined || decoded.startsWith("-") || CONTROL_OR_SPACE.test(decoded)) return false;
	}
	if (!parsed.hostname || parsed.hostname.startsWith("-") || !SAFE_HOST.test(parsed.hostname)) return false;
	const pathname = parsed.pathname.replace(/^\/+/, "");
	return pathname.length > 0 && !pathname.startsWith("-");
}

export function isSafeGitRef(ref: string): boolean {
	return ref.length > 0 && !ref.startsWith("-") && !ref.endsWith(".") && !ref.endsWith("/") && !GIT_REF_FORBIDDEN.test(ref);
}

/** A store key part: lowercase letters, digits, dots and dashes only. */
function slug(text: string): string {
	return text.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^[-.]+|-+$/g, "").replace(/-{2,}/g, "-");
}

/**
 * `<kind>-<slug>-<hash>`: the slug is for people, the hash of the exact
 * identity keeps two sources apart when their slugs match (`@scope/foo` and
 * `scope-foo`, or `a/b-c` and `a-b/c`).
 */
function storeKeyFor(kind: "npm" | "git", identity: string): string {
	const hash = createHash("sha256").update(`${kind}:${identity}`).digest("hex").slice(0, 8);
	return `${kind}-${slug(identity)}-${hash}`;
}

/** The repository and the ref after `@`, as Pi splits them. */
function splitRef(url: string): { repo: string; ref?: string } {
	const scp = url.match(/^git@([^:]+):(.+)$/);
	const at = (path: string, rebuild: (repoPath: string) => string) => {
		const index = path.indexOf("@");
		if (index < 0) return { repo: url };
		const repoPath = path.slice(0, index);
		const ref = path.slice(index + 1);
		return repoPath && ref ? { repo: rebuild(repoPath), ref } : { repo: url };
	};
	if (scp) return at(scp[2] ?? "", (repoPath) => `git@${scp[1]}:${repoPath}`);
	if (url.includes("://")) {
		try {
			const parsed = new URL(url);
			return at(parsed.pathname.replace(/^\/+/, ""), (repoPath) => {
				parsed.pathname = `/${repoPath}`;
				return parsed.toString().replace(/\/$/, "");
			});
		} catch {
			return { repo: url };
		}
	}
	const slash = url.indexOf("/");
	if (slash < 0) return { repo: url };
	return at(url.slice(slash + 1), (repoPath) => `${url.slice(0, slash)}/${repoPath}`);
}

/** Host and path of a git repository, for its key. Credentials never reach the key. */
function hostPath(repo: string): { host: string; path: string } | undefined {
	const scp = repo.match(/^git@([^:]+):(.+)$/);
	if (scp) return { host: scp[1] ?? "", path: scp[2] ?? "" };
	try {
		const parsed = new URL(repo.includes("://") ? repo : `https://${repo}`);
		return { host: parsed.hostname, path: parsed.pathname.replace(/^\/+/, "") };
	} catch {
		return undefined;
	}
}

function classifyGit(source: string): Classified {
	const prefixed = source.startsWith("git:");
	const url = prefixed ? source.slice(4).trim() : source;
	if (!url || url.startsWith("-") || CONTROL_OR_SPACE.test(url)) return { kind: "local" };
	if (url.includes("#")) return { kind: "pinned" };
	const split = splitRef(url);
	if (split.ref) return { kind: "pinned" };
	if (split.repo.includes("::")) return { kind: "local" };
	const isUrl = /^(https?|ssh|git):\/\//i.test(split.repo) || split.repo.startsWith("git@");
	if (!isUrl && /^[a-z][a-z0-9+.-]*:/i.test(split.repo)) return { kind: "local" };
	const where = hostPath(split.repo);
	const path = where?.path.replace(/\.git$/, "").replace(/\/+$/, "");
	const segments = path ? path.split("/") : [];
	if (!where?.host || !path || !SAFE_HOST.test(where.host) || segments.length < 2 || segments.some((seg) => !seg || seg === "." || seg === "..")) {
		return { kind: "local" };
	}
	const cloneUrl = isUrl ? split.repo : `https://${split.repo}`;
	if (!isSafeGitUrl(cloneUrl)) return { kind: "local" };
	return { kind: "managed", origin: { kind: "git", source, url: cloneUrl, key: storeKeyFor("git", `${where.host}/${path}`), label: segments.at(-1) ?? path } };
}

/** The key and release id of a store path `<root>/packages/<key>/<id>/...`, or undefined. */
export function storeRelease(path: string, storeRoot: string): { readonly key: string; readonly id: string } | undefined {
	if (!isAbsolute(path)) return undefined;
	const rel = relative(resolve(storeRoot, "packages"), resolve(path));
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
	const [key, id] = rel.split(sep);
	return key && id ? { key, id } : undefined;
}

function storeKey(path: string, storeRoot: string): string | undefined {
	return storeRelease(path, storeRoot)?.key;
}

export function classify(source: string, storeRoot: string): Classified {
	const trimmed = source.trim();
	if (CONTROL_CHARS.test(trimmed)) return { kind: "local" };
	if (trimmed.startsWith("npm:")) {
		const match = trimmed.slice(4).trim().match(NPM_SPEC);
		if (!match?.[1]) return { kind: "local" };
		if (match[2]) return { kind: "pinned" };
		return { kind: "managed", origin: { kind: "npm", source: trimmed, name: match[1], key: storeKeyFor("npm", match[1]), label: match[1] } };
	}
	if (trimmed.startsWith("git:") || /^(https?|ssh|git):\/\//i.test(trimmed)) return classifyGit(trimmed);
	const key = storeKey(trimmed, storeRoot);
	return key ? { kind: "store", key } : { kind: "local" };
}

/** The source of a settings entry: the string, or an object's `source`. */
export function entrySource(entry: unknown): string | undefined {
	if (typeof entry === "string") return entry;
	if (entry && typeof entry === "object" && typeof (entry as { source?: unknown }).source === "string") return (entry as { source: string }).source;
	return undefined;
}

/** The entry with another source; an object keeps its filters. */
export function withSource(entry: unknown, source: string): unknown {
	return typeof entry === "string" ? source : { ...(entry as Record<string, unknown>), source };
}

/** The store key of a managed or stored entry, or undefined for every other entry. */
export function entryKey(entry: unknown, storeRoot: string): string | undefined {
	const source = entrySource(entry);
	if (source === undefined) return undefined;
	const classified = classify(source, storeRoot);
	if (classified.kind === "managed") return classified.origin.key;
	if (classified.kind === "store") return classified.key;
	return undefined;
}

/** `packages` with every managed entry naming its release in `set`. Other entries are unchanged. */
export function applySet(packages: readonly unknown[], set: UpdateSet, storeRoot: string): unknown[] {
	return packages.map((entry) => {
		const key = entryKey(entry, storeRoot);
		const release = key === undefined ? undefined : set.packages[key];
		return release ? withSource(entry, release.entry) : entry;
	});
}

/** `packages` with every store entry back to what the user had before `enable`. */
export function restoreOriginals(packages: readonly unknown[], managed: Readonly<Record<string, ManagedEntry>>, storeRoot: string): unknown[] {
	return packages.map((entry) => {
		const source = entrySource(entry);
		const classified = source === undefined ? undefined : classify(source, storeRoot);
		if (classified?.kind !== "store") return entry;
		const original = managed[classified.key];
		if (!original) return entry;
		// Filters the user changed since keep their new value; only the source goes back.
		const originalSource = entrySource(original.original) ?? original.origin;
		return withSource(entry, originalSource);
	});
}
