/**
 * Whatever happens to the session files between and during refreshes, the
 * index that was brought up step by step equals one built from nothing.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import test from "node:test";
import { refresh, survey } from "../lib/session-log/refresh.ts";
import { closeIndex, openIndex } from "../lib/session-log/store.ts";
import { assistant, header, injected, named, sessionPlace, toolResult, user } from "./support/session-files.ts";

const RUNS = Number(process.env.SESSION_LOG_RUNS ?? 40);
const STEPS = 30;

/** mulberry32: the same numbers for the same seed, so a failure can be run again. */
function randomFrom(seed: number): (below: number) => number {
	let state = seed;
	return (below) => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * below);
	};
}

function contents(db: DatabaseSync) {
	db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES('integrity-check', 1)");
	return {
		messages: db.prepare("SELECT s.file, m.session, m.seq, m.time, m.kind, m.role, m.project, m.text, m.copy FROM messages m JOIN sessions s ON s.session = m.session ORDER BY s.file, m.project, m.seq, m.time, m.text, m.copy").all().map((row) => ({ ...row })),
		sessions: db.prepare("SELECT * FROM sessions ORDER BY file").all().map((row) => ({ ...row })),
		hits: db.prepare("SELECT m.session, m.project, m.seq, m.time FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid WHERE messages_fts MATCH 'word* OR ünï' ORDER BY m.session, m.project, m.seq, m.time").all().map((row) => ({ ...row })),
	};
}

const FOLDERS = ["--work-app--", "--private--", "subagents/s0", "subagents/s1", "subagents/s2"];

function world(random: (below: number) => number) {
	const place = sessionPlace();
	let second = 0, made = 0;
	const files = (): string[] => readdirSync(place.root, { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith(".jsonl")).sort();
	const pick = <T>(all: readonly T[]): T | undefined => all[random(all.length)];
	const entry = (): string => {
		const id = `e${++made}`, now = ++second;
		return [
			() => user(id, now, `word${random(5)} said`), () => assistant(id, now, `answer ünï word${random(5)}`), () => toolResult(id, now, "word output"), () => injected(id, now, "intercom_message", "word from a peer"),
			() => named(id, now, `name ${now}`), () => "not json word\n", () => user(id, now, "x".repeat(random(9_000)) + " word long"), () => user("same", 1, "word again"),
		][random(8)]?.() ?? "";
	};
	const several = (): string => Array.from({ length: 1 + random(4) }, entry).join("");
	/** Half of a line, cut inside a character or not. */
	const part = (): Buffer => { const bytes = Buffer.from(entry()); return bytes.subarray(0, random(bytes.length)); };
	const create = (body: string, folder = pick(FOLDERS) ?? ""): void => {
		const file = join(place.root, folder, `2026_s${random(4)}${folder.startsWith("sub") ? `-kid${random(4)}` : ""}.jsonl`);
		mkdirSync(dirname(file), { recursive: true });
		const id = file.replace(/^.*_|\.jsonl$/g, "");
		writeFileSync(file, (random(8) === 0 ? "" : header(id, random(20), { cwd: folder === "--private--" ? "/private/x" : random(6) === 0 ? "/private/tree" : "/work/app" })) + body);
	};
	const onFile = (work: (file: string) => void): void => { const file = pick(files()); if (file) work(join(place.root, file)); };
	const lines = (file: string): string[] => readFileSync(file, "utf8").split(/(?<=\n)/);
	const actions = [
		() => create(several()),
		() => create(several()),
		() => onFile((file) => appendFileSync(file, several())),
		() => onFile((file) => appendFileSync(file, several())),
		() => onFile((file) => appendFileSync(file, part())),
		() => onFile((file) => appendFileSync(file, "\n")),
		() => onFile((file) => { const size = readFileSync(file).length; truncateSync(file, random(size + 1)); }),
		() => onFile((file) => rmSync(file)),
		// A fork: another header, then the same entries.
		() => onFile((file) => create(lines(file).slice(1, 2 + random(6)).join("") + several())),
		// Written again with a line left out, in place or as another file.
		() => onFile((file) => { const kept = lines(file); kept.splice(random(kept.length), 1); writeFileSync(file, kept.join("")); }),
		() => onFile((file) => { writeFileSync(`${file}.new`, lines(file).reverse().join("")); renameSync(`${file}.new`, file); }),
		() => rmSync(join(place.root, pick(FOLDERS) ?? ""), { recursive: true, force: true }),
	];
	return { place, change: () => pick(actions)?.() };
}

for (let seed = 1; seed <= RUNS; seed++) {
	test(`seed ${seed}: step by step equals from nothing`, (t) => {
		const random = randomFrom(seed);
		const { place, change } = world(random);
		const db = openIndex(join(place.dir, "steps.db"));
		t.after(() => { closeIndex(db); place.done(); });
		let exclude: readonly string[] = [];
		const stopped = new Error("stopped");
		for (let step = 0; step < STEPS; step++) {
			change();
			if (random(12) === 0) exclude = exclude.length > 0 ? [] : ["/private"];
			const source = { root: place.root, exclude };
			// The files change while a refresh reads them, and a refresh can be stopped after any commit.
			if (random(3) === 0) {
				const stopAt = random(4);
				let commits = 0;
				try {
					refresh(db, source, { commitEvery: 1, onCommit: () => { change(); if (commits++ === stopAt) throw stopped; } });
				} catch (error) {
					if (error !== stopped) throw error;
				}
			}
			if (random(2) === 0) continue;
			refresh(db, source);
			const fresh = openIndex(join(place.dir, `fresh-${step}.db`));
			try {
				refresh(fresh, source);
				assert.deepEqual(contents(db), contents(fresh), `seed ${seed}, step ${step}`);
				assert.equal(survey(db, source).stale, false, `seed ${seed}, step ${step}: nothing is left to do`);
			} finally {
				fresh.close();
			}
		}
	});
}
