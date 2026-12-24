/**
 * Whatever happens to the session files between and during refreshes, the
 * index that was brought up step by step equals one built from nothing.
 */
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import test from "node:test";
import { excludedFolders } from "../lib/session-log/config.ts";
import { refresh, type Source, survey } from "../lib/session-log/refresh.ts";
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

const FOLDERS = ["--work-app--", "--private--", "subagents/s0", "subagents/s1", "subagents/s2", "subagents/s1-kid1"];

function world(random: (below: number) => number) {
	const place = sessionPlace();
	// `home/private` is a link to `vol/private`, whose disk can be away.
	const home = join(place.dir, "home"), vol = join(place.dir, "vol"), settings = join(place.dir, "pi-extras.json");
	mkdirSync(join(vol, "private", "tree"), { recursive: true });
	mkdirSync(home);
	symlinkSync(join(vol, "private"), join(home, "private"));
	const PRIVATE = [join(home, "private/tree"), join(vol, "private"), join(vol, "private/x")];
	const EXCLUDE = [[], ["~/private"], ["~/private"], [join(vol, "private")], [join(place.root, "--private--")], ["~/private/tree", "/work/other"]];
	const setExclude = (exclude: readonly string[]): void => writeFileSync(settings, JSON.stringify({ sessionLog: { exclude } }));
	setExclude([]);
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
	const create = (body: string, origin?: string, folder = pick(FOLDERS) ?? ""): void => {
		const file = join(place.root, folder, `2026_s${random(4)}${folder.startsWith("sub") ? `-kid${random(4)}` : ""}.jsonl`);
		mkdirSync(dirname(file), { recursive: true });
		const id = file.replace(/^.*_|\.jsonl$/g, "");
		writeFileSync(file, (random(8) === 0 ? "" : header(id, random(20), { cwd: folder === "--private--" || random(6) === 0 ? pick(PRIVATE) : "/work/app", ...(origin ? { parentSession: origin } : {}) })) + body);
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
		() => onFile((file) => create(lines(file).slice(1, 2 + random(6)).join("") + several(), file)),
		() => onFile((file) => create(lines(file).slice(1, 2 + random(6)).join("") + several(), file)),
		// Written again with a line left out, in place or as another file.
		() => onFile((file) => { const kept = lines(file); kept.splice(random(kept.length), 1); writeFileSync(file, kept.join("")); }),
		() => onFile((file) => { writeFileSync(`${file}.new`, lines(file).reverse().join("")); renameSync(`${file}.new`, file); }),
		() => rmSync(join(place.root, pick(FOLDERS) ?? ""), { recursive: true, force: true }),
		// A main session goes, and its subagents and forks stay.
		() => { const file = pick(files().filter((path) => !path.startsWith("sub"))); if (file) rmSync(join(place.root, file)); },
		() => { if (existsSync(vol)) renameSync(vol, `${vol}.away`); else renameSync(`${vol}.away`, vol); },
	];
	const source = (): Source => ({ root: place.root, exclude: excludedFolders(settings, home) });
	const isPrivate = (project: string): boolean => PRIVATE.includes(project);
	return { place, source, isPrivate, change: () => pick(actions)?.(), changeExclude: () => setExclude(pick(EXCLUDE) ?? []) };
}

for (let seed = 1; seed <= RUNS; seed++) {
	test(`seed ${seed}: step by step equals from nothing`, (t) => {
		const random = randomFrom(seed);
		const { place, source, isPrivate, change, changeExclude } = world(random);
		const db = openIndex(join(place.dir, "steps.db"));
		t.after(() => { closeIndex(db); place.done(); });
		const stopped = new Error("stopped");
		/** What may never answer: sessions that are gone, and those that ran in an excluded folder. */
		const checkOut = (now: Source, where: string): void => {
			for (const { file, project } of db.prepare("SELECT file, project FROM sessions").all()) {
				assert.ok(existsSync(String(file)), `${where}: a session that is gone`);
				if (now.exclude.some((folder) => folder.endsWith("vol/private"))) assert.ok(!isPrivate(String(project)), `${where}: a private session`);
			}
		};
		for (let step = 0; step < STEPS; step++) {
			const where = `seed ${seed}, step ${step}`;
			change();
			if (random(6) === 0) changeExclude();
			// The files change while a refresh reads them, and a refresh can be stopped after any commit.
			if (random(3) === 0) {
				const stopAt = random(4);
				let commits = 0;
				try {
					refresh(db, source(), { commitEvery: 1, commitMessages: 1 + random(4), commitPages: 1, onCommit: () => { change(); if (commits++ === stopAt) throw stopped; } });
				} catch (error) {
					if (error !== stopped) throw error;
				}
			}
			if (random(2) === 0) continue;
			const now = source();
			// A call with too much to read still takes out what must go, before the index may answer.
			if (random(2) === 0 && !refresh(db, now, { quick: { bytes: random(2_000), messages: 10_000 }, commitMessages: 2 })) {
				if (survey(db, now).out.length === 0) checkOut(now, where);
			}
			refresh(db, now, { commitMessages: 1 + random(5) });
			checkOut(now, where);
			const fresh = openIndex(join(place.dir, `fresh-${step}.db`));
			try {
				refresh(fresh, now);
				assert.deepEqual(contents(db), contents(fresh), where);
				assert.equal(survey(db, now).stale, false, `${where}: nothing is left to do`);
			} finally {
				fresh.close();
			}
		}
	});
}
