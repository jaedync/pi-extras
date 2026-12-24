/**
 * Downloads one large file whose checksum is known. A connection that breaks
 * or goes quiet goes on where it was, also in a later session.
 */
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream, type WriteStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { setTimeout } from "node:timers/promises";
import { errorCode } from "../subagents/worktree.ts";

export interface Download {
	readonly url: string;
	/** Where the file grows; it stays there when the download ends early. */
	readonly to: string;
	readonly sha256: string;
	readonly bytes: number;
	readonly signal: AbortSignal;
	readonly onBytes?: (have: number) => void;
	readonly fetcher?: typeof fetch;
	readonly quietMs?: number;
	/** The pause after the first try that brought nothing new; each later one is twice as long. */
	readonly pauseMs?: number;
}

/** Tries in a row that bring nothing new. */
const MAX_EMPTY_TRIES = 4;
const QUIET_MS = 60_000;
const PAUSE_MS = 1_000;

/** An answer that another try would only repeat. */
class Refused extends Error {}

const sizeOf = async (path: string): Promise<number> => {
	try { return (await stat(path)).size; } catch (error) {
		if (errorCode(error) === "ENOENT") return 0;
		throw error;
	}
};

export async function download(job: Download): Promise<void> {
	const { to, bytes, sha256, signal, url, pauseMs = PAUSE_MS } = job;
	if (await sizeOf(to) > bytes) await rm(to);
	let have = await sizeOf(to);
	// A server can send the file from its start each time, so only a new most counts as progress.
	for (let most = have, empty = 0; have !== bytes;) {
		let why: unknown = new Error("its answer ended too early");
		try { await more(job, have); } catch (error) {
			signal.throwIfAborted();
			if (error instanceof Refused) throw error;
			why = error;
		}
		have = await sizeOf(to);
		empty = have > most ? 0 : empty + 1;
		most = Math.max(most, have);
		if (empty >= MAX_EMPTY_TRIES) throw new Error(`The download of ${url} does not go on: ${reason(why)}`, { cause: why });
		if (empty > 0) await setTimeout(pauseMs * 2 ** (empty - 1), undefined, { signal }).catch(() => signal.throwIfAborted());
	}
	const hash = createHash("sha256");
	await pipeline(createReadStream(to), hash, { signal });
	if (hash.digest("hex") === sha256) return;
	await rm(to);
	throw new Error(`The file from ${url} is not the one that this version of pi-extras expects, so it was deleted. Try again; if it happens twice, report it.`);
}

/** fetch hides the reason in `cause`. */
const reason = (error: unknown): string => {
	const inner = error instanceof Error && error.cause instanceof Error ? error.cause : error;
	return inner instanceof Error ? inner.message : String(inner);
};

/** One connection: the bytes from `have` on, or from the start when the server gives only the whole. */
async function more({ url, to, bytes, signal, onBytes, fetcher = fetch, quietMs = QUIET_MS }: Download, have: number): Promise<void> {
	const quiet = new AbortController();
	const timer = globalThis.setTimeout(() => quiet.abort(new Error(`nothing came for ${Math.round(quietMs / 1000)} seconds`)), quietMs);
	const both = AbortSignal.any([signal, quiet.signal]);
	let out: WriteStream | undefined;
	try {
		const answer = await fetcher(url, { signal: both, headers: have > 0 ? { Range: `bytes=${have}-` } : {} });
		const goesOn = answer.status === 206 && answer.headers.get("content-range")?.startsWith(`bytes ${have}-`) === true;
		if (!answer.body || !(goesOn || answer.status === 200)) {
			await answer.body?.cancel();
			const why = `${url} answered ${answer.status}`;
			throw answer.status >= 500 || answer.status === 429 ? new Error(why) : new Refused(`${why}.`);
		}
		const length = Number(answer.headers.get("content-length") ?? Number.NaN);
		if (!goesOn && !answer.headers.has("content-encoding") && length >= 0 && length !== bytes) {
			await answer.body.cancel();
			throw new Refused(`${url} answered with ${length} bytes, not the ${bytes} of the file. A login page or a proxy may have answered in its place.`);
		}
		let at = goesOn ? have : 0;
		const count = new Transform({
			transform(chunk: Buffer, _encoding, done) {
				timer.refresh();
				at += chunk.length;
				if (at > bytes) return done(new Refused(`${url} is larger than the ${bytes} bytes that this version of pi-extras expects.`));
				onBytes?.(at);
				done(null, chunk);
			},
		});
		out = createWriteStream(to, { flags: goesOn ? "a" : "w" });
		await pipeline(Readable.fromWeb(answer.body as ReadableStream<Uint8Array>), count, out, { signal: both });
	} catch (error) {
		throw quiet.signal.aborted && !signal.aborted ? quiet.signal.reason : error;
	} finally {
		clearTimeout(timer);
		// A write that is still under way would change the size that the next try starts from.
		if (out && !out.closed) await once(out, "close");
	}
}
