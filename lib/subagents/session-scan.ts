/** Parse-only scanning preserves empty files and shares stable transcript identities with inspectors. */
import { readFileSync, statSync } from "node:fs";
import type { FileEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { registerIdleCleanup } from "../idle-gc.ts";

const CACHE_LIMIT = 64;
export const SCAN_CACHE_MAX_BYTES = 8 * 1024 * 1024;
export const SCAN_CACHE_TTL_MS = 5 * 60_000;

type Parser = (text: string) => FileEntry[];
interface Snapshot { stamp: string; bytes: number; at: number; branch: SessionEntry[]; messages: readonly unknown[] }
export interface SessionScannerOptions { maxBytes?: number; ttlMs?: number; now?: () => number }

export function createSessionScanner(parse: Parser, migrate: (entries: FileEntry[]) => void, options: SessionScannerOptions = {}) {
	const maxBytes = options.maxBytes ?? SCAN_CACHE_MAX_BYTES;
	const ttlMs = options.ttlMs ?? SCAN_CACHE_TTL_MS;
	const now = options.now ?? Date.now;
	const cache = new Map<string, Snapshot>();
	let cacheBytes = 0;

	const drop = (file: string): void => {
		const existing = cache.get(file);
		if (!existing) return;
		cacheBytes -= existing.bytes;
		cache.delete(file);
	};

	const pruneExpired = (at: number): void => {
		for (const [file, entry] of cache) {
			if (at - entry.at >= ttlMs) drop(file);
		}
	};

	const snapshot = (file: string): Snapshot => {
		const at = now();
		pruneExpired(at);
		const stat = statSync(file);
		const stamp = `${stat.mtimeMs}:${stat.size}`;
		const cached = cache.get(file);
		if (cached?.stamp === stamp) {
			cache.delete(file);
			cache.set(file, cached);
			return cached;
		}
		const entries = parse(readFileSync(file, "utf8"));
		const header = entries[0];
		if (!header || header.type !== "session" || typeof header.id !== "string" || typeof header.cwd !== "string") throw new Error(`Not a Pi session: ${file}`);
		migrate(entries);
		const byId = new Map(entries.slice(1).map((entry) => [entry.id, entry as SessionEntry]));
		const branch: SessionEntry[] = [];
		const seen = new Set<string>();
		let current = entries.at(-1) as SessionEntry | undefined;
		while (current && current.type !== "session" as string) {
			if (typeof current.id !== "string" || seen.has(current.id)) throw new Error(`Invalid Pi session branch: ${file}`);
			seen.add(current.id);
			branch.push(current);
			current = current.parentId ? byId.get(current.parentId) : undefined;
		}
		branch.reverse();
		const bytes = Math.max(0, stat.size);
		const result: Snapshot = { stamp, bytes, at, branch, messages: branch.filter((entry) => entry.type === "message").map((entry) => (entry as { message: unknown }).message) };
		drop(file);
		if (bytes <= maxBytes) {
			cache.set(file, result);
			cacheBytes += bytes;
			while (cache.size > CACHE_LIMIT || cacheBytes > maxBytes) {
				const oldest = cache.keys().next().value;
				if (oldest === undefined) break;
				drop(oldest);
			}
		}
		return result;
	};

	const scanner = { branch: (file: string) => snapshot(file).branch, messages: (file: string) => snapshot(file).messages };
	const ref = new WeakRef(scanner);
	const unregister = registerIdleCleanup(() => {
		if (!ref.deref()) { unregister(); return; }
		pruneExpired(now());
	});
	return scanner;
}
