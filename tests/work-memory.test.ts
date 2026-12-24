/**
 * The memory limit of the agent's shell work (lib/work-memory.ts), on a copy of
 * the cgroup and /proc files in a temp folder: what it reads, what the limit is,
 * how it is written, and when a start gets the note. The rules that hold for any
 * host and any order of events are in work-memory-limit.test.ts.
 */
import assert from "node:assert/strict";
import { pbkdf2 } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { promisify } from "node:util";
import { groupDir, groupLimit, type Host, setLimit, type WorkGroup, workGroup, WORK_SLICE, WorkScope } from "../lib/work-memory.ts";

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
	/** The top folder: the kernel's own root has no memory files, the root of a container has. */
	root?: Held;
	ram?: { total: number; available: number };
	/** Free swap in zram, and on a disk. */
	zram?: number;
	disk?: number;
	/** The file cache of ZFS. */
	arc?: { size: number; min: number };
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
	if (shape.root) cgroup(join(root, "cgroup"), shape.root);
	const ram = shape.ram ?? { total: 40 * GB, available: 38 * GB };
	mkdirSync(join(root, "proc", "pressure"), { recursive: true });
	writeFileSync(join(root, "proc", "meminfo"), `MemTotal: ${ram.total / 1024} kB\nMemFree: 1 kB\nMemAvailable: ${ram.available / 1024} kB\n`);
	writeFileSync(join(root, "proc", "swaps"), `Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n/dev/zram0                              partition\t${(shape.zram ?? 0) / 1024 + 1000}\t\t1000\t\t100\n/dev/sda2                               partition\t${(shape.disk ?? 0) / 1024}\t\t0\t\t-2\n`);
	if (shape.arc) {
		mkdirSync(join(root, "proc", "spl", "kstat", "zfs"), { recursive: true });
		writeFileSync(join(root, "proc", "spl", "kstat", "zfs", "arcstats"),
			`9 1 0x01 147 39984 5000 6000\nname                            type data\nhits                            4    77\nc_min                           4    ${shape.arc.min}\nsize                            4    ${shape.arc.size}\n`);
	}
	writeFileSync(join(root, "proc", "pressure", "memory"),
		`some avg10=${(shape.pressure ?? 0).toFixed(2)} avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n`);
	return { host: { cgroup: join(root, "cgroup"), proc: join(root, "proc") }, dir };
}

const GROUP = { slice: WORK_SLICE, reserve: 3 * GB };
/** The room over files that no kill frees, on a host with 4 GB or more. */
const ROOM = 256 * MB;
const start = (shape: Shape, group: { slice: string; reserve?: number } = GROUP) => {
	const made = host(shape);
	return groupLimit(made.dir, group, made.host);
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
		const { limit } = start({ user: { max: 30 * GB, anon: 28 * GB }, work: { max: 17 * GB, anon: 8 * GB } });
		assert.equal(limit, 8 * GB + ROOM);
	});

	test("counts file cache that must first go to disk as held", () => {
		const { limit } = start({ user: { max: 30 * GB, anon: 28 * GB, file: 2 * GB }, work: { max: 17 * GB, anon: 3 * GB, file: 2 * GB, dirty: 2 * GB } });
		assert.ok(limit >= 5 * GB, `${limit / GB} GB`);
	});

	test("gives the room over tmpfs files, of a live job or an ended call: no kill frees them", () => {
		// The files hold all of the last limit, and that is all that the work may take.
		const full = { user: { max: 30 * GB, shmem: 15 * GB, anon: 12 * GB }, work: { max: 12 * GB, shmem: 12 * GB } };
		assert.equal(start(full).limit, 12 * GB + ROOM);
	});

	test("gives that room once: calls that each leave files do not raise the limit through the reserve", () => {
		// Others hold 15 of 30 GB, so the work may take 12.
		// systemd takes the limit away when no call runs, and the next call must not start from none.
		for (const cleared of [false, true]) {
			let max = 12 * GB;
			let files = max;
			for (let call = 0; call < 20; call++) {
				max = start({ user: { max: 30 * GB, anon: 15 * GB, shmem: files }, work: { ...(cleared ? {} : { max }), shmem: files } }).limit;
				assert.ok(max >= files + 4 * MB, "a shell with an rm still starts");
				files = Math.min(max, files + 100 * MB);
			}
			assert.ok(max <= 12 * GB + ROOM + 20 * 4 * MB, `${max / GB} GB`);
		}
	});

	test("is not above what the machine has left, also over files", () => {
		const { limit } = start({ user: { max: 30 * GB, shmem: 29.9 * GB }, work: { max: 12 * GB, shmem: 12 * GB } });
		assert.ok(limit <= 12.1 * GB + 1, `${limit / GB} GB`);
	});

	test("leaves a shell room to start where the rest of the host holds all", () => {
		assert.equal(start({ user: { max: 30 * GB, anon: 30 * GB } }).limit, 4 * MB);
	});

	test("reads the limit of a container, which is on the root of its cgroups", () => {
		assert.equal(start({ root: { max: 10 * GB, anon: 2 * GB }, user: { anon: 2 * GB } }).limit, 5 * GB);
	});

	test("counts the file cache of ZFS above its minimum as free", () => {
		const ram = { total: 64 * GB, available: 2 * GB };
		assert.equal(start({ user: {}, ram, arc: { size: 40 * GB, min: 2 * GB } }).limit, 37 * GB);
	});
});

describe("swap", () => {
	const ram = { total: 40 * GB, available: 18 * GB };

	test("on a disk does not count: at its limit, the work swaps its own pages", () => {
		assert.equal(start({ user: {}, ram, disk: 8 * GB }).limit, 15 * GB);
	});

	test("in zram takes RAM itself, so half of the free part comes off the RAM, at most the reserve, and not off a memory.max", () => {
		assert.equal(start({ user: {}, ram, zram: 4 * GB }).limit, 13 * GB);
		assert.equal(start({ user: {}, ram, zram: 32 * GB }).limit, 12 * GB);
		assert.equal(start({ user: { max: 30 * GB, anon: 20 * GB }, ram, zram: 32 * GB }).limit, 7 * GB);
	});

	test("in zram leaves the work its 1 GB", () => {
		assert.equal(start({ user: {}, ram: { total: 16 * GB, available: 4 * GB }, zram: 8 * GB }).limit, GB);
	});
});

describe("on a small machine", () => {
	const TENTH = (total: number): WorkGroup => ({ slice: WORK_SLICE, reserve: total / 10 });
	const vps = (total: number, available: number, group = TENTH(total)) => start({ user: {}, ram: { total, available } }, group).limit;

	test("there is a limit from 16 GB on, or where the user set a reserve", () => {
		const auto = { slice: WORK_SLICE };
		assert.equal(vps(8 * GB, 5 * GB, auto), Infinity);
		assert.equal(start({ user: { max: 8 * GB } }, auto).limit, Infinity);
		// What a machine with 16 GB shows, also one with 2 GB for its graphics.
		assert.equal(vps(15.25 * GB, 10 * GB, auto), Math.floor(10 * GB - 1.525 * GB));
		assert.equal(vps(13.5 * GB, 10 * GB, auto), Math.floor(10 * GB - 1.35 * GB));
		assert.equal(vps(8 * GB, 5 * GB), Math.floor(4.2 * GB));
	});

	test("work that fits in the free memory runs", () => {
		assert.equal(vps(GB, 500 * MB), Math.floor(500 * MB - GB / 10));
		assert.equal(start({ user: { max: 512 * MB, anon: 250 * MB }, ram: { total: 64 * GB, available: 50 * GB } }, TENTH(512 * MB)).limit, Math.floor(262 * MB - 51.2 * MB));
	});

	test("the work gets a quarter of the machine, at most 1 GB, also out of the reserve", () => {
		assert.equal(vps(2 * GB, 600 * MB), 512 * MB);
		assert.equal(vps(16 * GB, 2 * GB), GB);
		assert.equal(vps(8 * GB, 800 * MB), 800 * MB, "but not more than there is");
	});
});

describe("writing the limit", () => {
	const shape: Shape = { user: { max: 30 * GB, anon: 10 * GB }, work: { max: 2 * GB, anon: 1 * GB, file: 5 * GB } };
	const set = async (work: Held) => {
		const made = host({ ...shape, work });
		setLimit(made.dir, GROUP, made.host);
		const now = readFileSync(join(made.dir, "memory.max"), "utf8").trim();
		// The kernel may take file cache back for a limit below what the slice holds, so that write is not on Pi's thread.
		for (let waited = 0; waited < 2000 && readFileSync(join(made.dir, "memory.max"), "utf8") === `${work.max ?? "max"}\n`; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
		return { now, later: readFileSync(join(made.dir, "memory.max"), "utf8").trim() };
	};

	test("raises it, lowers it, and sets it where there is none", async () => {
		// 30 - 3 - 10, and the 1 GB that the work itself holds of the 10.
		assert.equal((await set({ max: 2 * GB, anon: GB })).now, String(18 * GB));
		assert.equal((await set({ max: 20 * GB, anon: GB })).now, String(18 * GB));
		assert.equal((await set({ anon: GB })).now, String(18 * GB));
		assert.equal((await set({ max: 26 * GB, anon: GB, file: 20 * GB })).later, String(18 * GB));
	});

	for (const [name, copy] of [["", ""], [" in another copy of the module", "?copy"]] as const) test(`drops a lower limit that comes late, when a newer step ran${name}`, async () => {
		const newer = (await import(`../lib/work-memory.ts${copy}`)) as { setLimit: typeof setLimit };
		const made = host({ user: { max: 30 * GB, anon: 28 * GB }, work: { max: 26 * GB, anon: GB, file: 20 * GB } });
		const max = () => readFileSync(join(made.dir, "memory.max"), "utf8").trim();
		// All threads of the pool are busy, as with slow DNS calls, so the write waits.
		const busy = Promise.all(Array.from({ length: 8 }, () => promisify(pbkdf2)("x", "y", 400_000, 64, "sha512")));
		setLimit(made.dir, GROUP, made.host);
		assert.equal(max(), String(26 * GB), "not on Pi's own thread");
		// The others end, and the job grows.
		cgroup(join(made.dir, "../../.."), { max: 30 * GB, anon: 10 * GB });
		cgroup(made.dir, { max: 26 * GB, anon: 10 * GB });
		newer.setLimit(made.dir, GROUP, made.host);
		assert.equal(max(), String(27 * GB));
		await busy;
		for (let i = 0; i < 4; i++) {
			await promisify(pbkdf2)("x", "y", 1, 64, "sha512");
			assert.equal(max(), String(27 * GB));
		}
	});

	test("writes nothing before the first start, when there is no slice, and still tells that memory is short", () => {
		const made = host({ user: { max: 30 * GB, anon: 29.5 * GB } });
		assert.match(setLimit(made.dir, GROUP, made.host)?.note() ?? "", /^\[Memory is short/);
		assert.equal(existsSync(made.dir), false);
	});
});

describe("a call in the group", () => {
	test("goes on when the kernel's files cannot be read, as when Pi has no file descriptor left", () => {
		const made = host({ user: { max: 30 * GB }, work: { max: 2 * GB } });
		const dir = join(made.dir, "pi-bash-1-0.scope");
		// Reading a folder fails, and not as for a file that is gone.
		mkdirSync(join(dir, "memory.events"), { recursive: true });
		for (const name of ["memory.events", "memory.events.local"]) mkdirSync(join(made.dir, name));
		rmSync(join(made.dir, "memory.max"));
		mkdirSync(join(made.dir, "memory.max"));
		const scope = new WorkScope(dir, GROUP);
		scope.start();
		assert.equal(scope.look(true), false);
		assert.equal(setLimit(made.dir, GROUP, made.host), undefined);
		assert.equal(scope.end("call"), undefined);
	});
});

describe("the note of a start", () => {
	const note = (shape: Shape) => start(shape).note();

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
	test("is a tenth of the host's limit, at most 4 GB", () => {
		assert.equal(start({ user: { max: 30 * GB, anon: 7 * GB } }, { slice: WORK_SLICE }).limit, 20 * GB);
		assert.equal(start({ user: {}, ram: { total: 256 * GB, available: 100 * GB } }, { slice: WORK_SLICE }).limit, 96 * GB);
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
