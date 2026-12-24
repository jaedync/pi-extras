/**
 * The memory limit of the agent's shell work (lib/work-memory.ts), on a copy of
 * the cgroup and /proc files in a temp folder: what the limit is, that it never
 * goes below what the work holds, and when a start gets the note.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { defaultReserve, groupDir, groupStart, type Host, raiseLimit, workGroup, WORK_SLICE } from "../lib/work-memory.ts";

const GB = 2 ** 30;
const MB = 2 ** 20;
const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** What a cgroup holds, in bytes; `file` is the file cache, which the kernel can take back. */
interface Held { anon?: number; shmem?: number; file?: number; slab?: number; dirty?: number; max?: number }

function cgroup(dir: string, held: Held): void {
	const { anon = 0, shmem = 0, file = 0, slab = 0, dirty = 0, max } = held;
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "cgroup.controllers"), "cpu memory pids\n");
	writeFileSync(join(dir, "memory.max"), `${max ?? "max"}\n`);
	writeFileSync(join(dir, "memory.current"), `${anon + shmem + file + slab}\n`);
	writeFileSync(join(dir, "memory.stat"),
		`anon ${anon}\nfile ${file + shmem}\nshmem ${shmem}\nfile_dirty ${dirty}\nfile_writeback 0\ninactive_file ${file}\nactive_file 0\nslab_reclaimable ${slab}\n`);
}

interface Shape {
	/** The user slice, all in it counted, the work too. */
	user: Held;
	work?: Held;
	/** Live calls and jobs in the work slice. */
	scopes?: Held[];
	ram?: { total: number; available: number };
	pressure?: number;
}

function host(shape: Shape): { host: Host; dir: string } {
	const root = mkdtempSync(join(tmpdir(), "work-memory-"));
	dirs.push(root);
	const app = join(root, "cgroup", "user.slice", "user-1000.slice", "user@1000.service", "app.slice");
	const dir = join(app, WORK_SLICE);
	cgroup(app, {});
	cgroup(join(root, "cgroup", "user.slice", "user-1000.slice"), shape.user);
	if (shape.work) cgroup(dir, shape.work);
	for (const [index, scope] of (shape.scopes ?? []).entries()) cgroup(join(dir, `pi-job-1-${index}.scope`), scope);
	const ram = shape.ram ?? { total: 40 * GB, available: 38 * GB };
	mkdirSync(join(root, "proc", "pressure"), { recursive: true });
	writeFileSync(join(root, "proc", "meminfo"), `MemTotal: ${ram.total / 1024} kB\nMemFree: 1 kB\nMemAvailable: ${ram.available / 1024} kB\n`);
	writeFileSync(join(root, "proc", "pressure", "memory"),
		`some avg10=${(shape.pressure ?? 0).toFixed(2)} avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n`);
	return { host: { cgroup: join(root, "cgroup"), proc: join(root, "proc") }, dir };
}

const GROUP = { slice: WORK_SLICE, reserve: 3 * GB };
const start = (shape: Shape, group: { slice: string; reserve?: number } = GROUP) => {
	const made = host(shape);
	return groupStart(made.dir, group, made.host);
};

describe("the limit of the agent's shell work", () => {
	test("is the lowest memory.max above, less what the rest holds, less the reserve", () => {
		// 10 GB outside: 7 anon and 3 tmpfs. The 12 GB of file cache can be taken back, so it does not count.
		assert.equal(start({ user: { max: 30 * GB, anon: 7 * GB, shmem: 3 * GB, file: 12 * GB } }).limit, 17 * GB);
	});

	test("counts tmpfs once, whoever its pages are charged to", () => {
		const outside = start({ user: { max: 30 * GB, anon: 6 * GB, shmem: 5 * GB }, work: { anon: 2 * GB } });
		const inside = start({ user: { max: 30 * GB, anon: 6 * GB, shmem: 5 * GB }, work: { anon: 2 * GB, shmem: 5 * GB } });
		// What is left for more anon memory is the same: 30 - 3 - 11.
		assert.equal(outside.limit - 2 * GB, 16 * GB);
		assert.equal(inside.limit - 7 * GB, 16 * GB);
	});

	test("follows the RAM where that leaves less than a memory.max, or where there is none", () => {
		assert.equal(start({ user: { max: 30 * GB, anon: 5 * GB }, ram: { total: 16 * GB, available: 9 * GB } }).limit, 6 * GB);
		assert.equal(start({ user: { anon: 5 * GB }, ram: { total: 16 * GB, available: 11 * GB } }).limit, 8 * GB);
	});

	test("does not go below what the work holds, so a start kills no running job", () => {
		// 25 GB outside of 30: the target is 2 GB, and the jobs hold 8.
		const { limit } = start({ user: { max: 30 * GB, anon: 28 * GB }, work: { max: 17 * GB, anon: 8 * GB }, scopes: [{ anon: 8 * GB }] });
		assert.ok(limit >= 8 * GB, `${limit / GB} GB`);
		assert.ok(limit <= 8 * GB + GROUP.reserve / 8, `${limit / GB} GB`);
	});

	test("counts file cache that must first go to disk as held", () => {
		const { limit } = start({ user: { max: 30 * GB, anon: 28 * GB, file: 2 * GB }, work: { max: 17 * GB, anon: 3 * GB, file: 2 * GB, dirty: 2 * GB }, scopes: [{ anon: 3 * GB }] });
		assert.ok(limit >= 5 * GB, `${limit / GB} GB`);
	});

	test("does not rise from start to start while a job grows and nothing is left", () => {
		let max = 9 * GB;
		for (let held = 8 * GB; held <= 9 * GB; held += 256 * MB) {
			max = start({ user: { max: 30 * GB, anon: 29 * GB }, work: { max, anon: held }, scopes: [{ anon: held }] }).limit;
			assert.ok(max <= 9 * GB, `${max / GB} GB`);
		}
	});

	test("leaves room for a small command over tmpfs files that ended calls left", () => {
		// The files hold all of the last limit, and no kill can free them.
		const { limit } = start({ user: { max: 30 * GB, shmem: 28 * GB }, work: { max: 12 * GB, shmem: 12 * GB } });
		assert.equal(limit, 12 * GB + GROUP.reserve / 8);
	});

	test("leaves that room also while memory.stat does not have the files yet", () => {
		const made = host({ user: { max: 30 * GB, shmem: 28 * GB }, work: { max: 12 * GB, shmem: 12 * GB }, scopes: [{ anon: 1 * GB }] });
		// The kernel brings memory.stat up to date only every 2 seconds; memory.current is always right.
		writeFileSync(join(made.dir, "memory.stat"), "anon 0\nshmem 0\ninactive_file 0\nactive_file 0\nslab_reclaimable 0\n");
		// The live job's 1 GB counts under the limit, and the other 11 cannot be freed.
		assert.equal(groupStart(made.dir, { ...GROUP, reserve: 12 * GB }, made.host).limit, 12.5 * GB);
	});

	test("gives that room for files of ended calls only: a live job's files do not raise it", () => {
		const { limit } = start({ user: { max: 30 * GB, shmem: 28 * GB }, work: { max: 12 * GB, shmem: 12 * GB }, scopes: [{ shmem: 12 * GB }] });
		assert.equal(limit, 12 * GB);
	});

	test("leaves room for a small command where the rest of the host holds all", () => {
		assert.equal(start({ user: { max: 30 * GB, anon: 30 * GB } }).limit, GROUP.reserve / 8);
	});
});

describe("raising the limit before a start", () => {
	const { dir } = host({ user: {}, work: { max: 2 * GB } });
	const max = () => readFileSync(join(dir, "memory.max"), "utf8").trim();

	test("raises it, and leaves a lower limit and a slice with none to the scope", () => {
		raiseLimit(dir, 3 * GB);
		assert.equal(max(), String(3 * GB));
		raiseLimit(dir, 1 * GB);
		assert.equal(max(), String(3 * GB));
		writeFileSync(join(dir, "memory.max"), "max\n");
		raiseLimit(dir, 5 * GB);
		assert.equal(max(), "max");
	});

	test("does nothing before the first start, when there is no slice", () => {
		raiseLimit(join(dir, "none.slice"), GB);
		assert.equal(existsSync(join(dir, "none.slice")), false);
	});
});

describe("the note of a start", () => {
	const note = (shape: Shape) => start(shape).note;

	test("none while there is room", () => {
		assert.equal(note({ user: { max: 30 * GB, anon: 20 * GB } }), undefined);
	});

	test("tells what is left when it is little", () => {
		assert.equal(note({ user: { max: 30 * GB, anon: 26.5 * GB }, work: { max: 17 * GB, anon: 4 * GB } }),
			"[Memory is short on this machine: agent jobs can take about 0.5 GB more. Run fewer things in parallel.]");
	});

	test("says so when nothing is left", () => {
		assert.match(note({ user: { max: 30 * GB, anon: 29 * GB }, work: { max: 17 * GB, anon: 4 * GB } }) ?? "", /^\[Memory is short on this machine: agent jobs can take about 0\.\d GB more\./);
	});

	test("tells when programs wait for memory", () => {
		assert.equal(note({ user: { max: 30 * GB, anon: 5 * GB }, pressure: 23.4 }),
			"[Memory is short on this machine: programs waited for it 23% of the last 10 seconds. Run fewer things in parallel.]");
		assert.equal(note({ user: { max: 30 * GB, anon: 5 * GB }, pressure: 3 }), undefined);
	});
});

describe("the reserve", () => {
	test("is a tenth of the host's limit, from 0.5 to 4 GB", () => {
		assert.equal(defaultReserve(30 * GB), 3 * GB);
		assert.equal(defaultReserve(4 * GB), 0.5 * GB);
		assert.equal(defaultReserve(256 * GB), 4 * GB);
		assert.equal(start({ user: { max: 30 * GB, anon: 7 * GB } }, { slice: WORK_SLICE }).limit, 20 * GB);
	});

	test("comes from shellMemory.reserveGB, and 0 turns the limit off", () => {
		assert.deepEqual(workGroup({ reserveGB: 2 }), { slice: WORK_SLICE, reserve: 2 * GB });
		assert.equal(workGroup({ reserveGB: 0 }), undefined);
		for (const wrong of [undefined, -1, "3", Number.NaN, null]) assert.deepEqual(workGroup({ reserveGB: wrong }), { slice: WORK_SLICE });
	});

	test("takes at most half of the host's limit", () => {
		assert.equal(start({ user: { max: 30 * GB, anon: 7 * GB } }, { slice: WORK_SLICE, reserve: 100 * GB }).limit, 8 * GB);
	});
});

describe("where there is a group", () => {
	test("in app.slice, by the slice's name", () => {
		const { host: at, dir } = host({ user: {} });
		const app = join(at.cgroup, "user.slice/user-1000.slice/user@1000.service/app.slice");
		assert.equal(groupDir(app, GROUP), dir);
		assert.equal(groupDir(app, { slice: "app-a-b.slice" }), join(app, "app-a.slice", "app-a-b.slice"));
	});

	test("none where the user manager has no memory controller, or scopes do not start in app.slice", () => {
		const { host: at } = host({ user: {} });
		const app = join(at.cgroup, "user.slice/user-1000.slice/user@1000.service/app.slice");
		writeFileSync(join(app, "cgroup.controllers"), "cpu pids\n");
		assert.equal(groupDir(app, GROUP), undefined);
		assert.equal(groupDir(join(at.cgroup, "user.slice/user-1000.slice"), GROUP), undefined);
	});
});
