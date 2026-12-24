import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { hiddenReason } from "../lib/subagents/hidden.ts";
import { childView } from "../lib/subagents/child-view.ts";
import { placeOf } from "../lib/subagents/reach.ts";
import type { AgentRecord } from "../lib/subagents/types.ts";
import { swarmWorkerInstructions } from "../lib/swarm/preamble.ts";
import { parseSwarmConfig } from "../lib/swarm/config.ts";
import * as sdk from "@earendil-works/pi-coding-agent";
import type { Machine, MachineWorker } from "../lib/swarm-vm/machine.ts";
import { vmPlace } from "../lib/swarm-vm/place.ts";
import { machineTag, openVm, type Needs, removeLeft, SwarmMachines, unfit, vmHome } from "../lib/swarm-vm/machines.ts";

const CONFIG = { gondolin: "/g", image: "/i" };
const needs = (work = ["/r"]): Needs => ({ work, cwd: work[0]!, live: [], hides: () => false });
const machine = (log: string[], fails = ""): Machine => ({
	async worker(name) {
		if (name === fails) throw new Error("no room");
		log.push(name);
		return { home: `/w/${name}`, run: async () => { throw new Error("not here"); }, bash: async () => { throw new Error("not here"); } };
	},
	async close() { await new Promise((resolve) => setImmediate(resolve)); log.push("closed"); },
});

test("a run's workers share one VM, a worker that starts again gets its own place, and the end closes it", async () => {
	const log: string[] = [];
	let opens = 0;
	const machines = new SwarmMachines(async () => { opens++; return machine(log); });
	assert.equal(await machines.worker("run", "a", needs()), undefined, "no VM for a run that did not ask for one");
	machines.begin("run", CONFIG, assert.fail);
	const [a, b, again] = await Promise.all([machines.worker("run", "a", needs()), machines.worker("run", "b", needs()), machines.worker("run", "a", needs())]);
	assert.deepEqual([a?.home, b?.home, again === a, opens], ["/w/w1", "/w/w2", true, 1]);
	assert.equal(await machines.worker("run", "c", needs(["/other"])), undefined, "the VM shows only the folders it began with");
	void machines.end("run");
	await machines.endAll();
	assert.deepEqual(log, ["w1", "w2", "closed"]);
	assert.equal(await machines.worker("run", "a", needs()), undefined, "an ended run opens no new VM");
});

test("without a VM the workers keep the host's sandbox, and the user hears it once", async () => {
	const said: string[] = [];
	const machines = new SwarmMachines(async () => { throw new Error("no /dev/kvm"); });
	machines.begin("run", CONFIG, (message) => said.push(message));
	assert.deepEqual(await Promise.all(["a", "b", "c"].map((name) => machines.worker("run", name, needs()))), [undefined, undefined, undefined]);
	assert.equal(said.length, 1);
	assert.match(said[0]!, /no VM.*no \/dev\/kvm/);
	await machines.endAll();
	const one = new SwarmMachines(async () => machine([], "w1"));
	one.begin("run", CONFIG, (message) => said.push(message));
	assert.equal(await one.worker("run", "a", needs()), undefined);
	assert.match(said[1]!, /could not start in the VM.*no room/);
});

test("a run that ends while its VM starts does not wait for it, and says nothing", async () => {
	const said: string[] = [];
	const machines = new SwarmMachines((_config, _needs, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
	machines.begin("run", CONFIG, (message) => said.push(message));
	const worker = machines.worker("run", "a", needs());
	await machines.endAll();
	assert.equal(await worker, undefined);
	assert.deepEqual(said, []);
});

test("a start that fails while the snapshot is made leaves no copy", async (t) => {
	const base = mkdtempSync(join(tmpdir(), "vm-failed-"));
	const cache = process.env.XDG_CACHE_HOME;
	process.env.XDG_CACHE_HOME = base;
	t.after(() => {
		if (cache === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = cache;
		rmSync(base, { recursive: true, force: true });
	});
	const said: string[] = [];
	const machines = new SwarmMachines();
	machines.begin("run", { gondolin: join(base, "nothing"), image: base }, (message) => said.push(message));
	assert.equal(await machines.worker("run", "a", needs([join(import.meta.dirname, "..")])), undefined);
	assert.match(said.join(), /this run has no VM/);
	assert.deepEqual(readdirSync(vmHome()), []);
});

test("a VM shows whole repositories that lie apart", (t) => {
	const base = mkdtempSync(join(tmpdir(), "vm-unfit-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	for (const name of ["a/.git", "a/b/.git", "c/.git", "loose"]) mkdirSync(join(base, name), { recursive: true });
	assert.equal(unfit([join(base, "a"), join(base, "c")]), undefined);
	assert.match(unfit([join(base, "loose")])!, /not the top of a git repository/);
	assert.match(unfit([join(base, "a"), join(base, "a/b")])!, /lies in another folder/);
});

test("a repository that is also a skill's folder is read in the VM, any other skill on the host", async (t) => {
	// Not in /tmp, which is the VM's own.
	const base = mkdtempSync("/var/tmp/vm-skill-"), home = process.env.HOME;
	process.env.HOME = base;
	t.after(() => {
		if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
		rmSync(base, { recursive: true, force: true });
	});
	const [repo, skill] = [join(base, "repo"), join(base, "skill")];
	for (const folder of [repo, skill]) { mkdirSync(folder); writeFileSync(join(folder, "SKILL.md"), "on the host"); }
	writeFileSync(join(repo, ".env"), "on the host");
	const worker = { home: "/w/w1", bash: () => assert.fail(), run: async () => ({ exitCode: 1, stdout: "", stderr: "" }) } as unknown as MachineWorker;
	const { tools, holds } = vmPlace(sdk, worker, { cwd: repo, work: [repo], onHost: (path) => [repo, skill].some((folder) => resolve(repo, path.replace(/^~/, homedir())).startsWith(folder)) });
	const [read] = tools(new Set(["read"]));
	const use = (path: string) => read!.execute("id", { path }, undefined, undefined, { cwd: repo } as never);
	for (const path of [".env", join(repo, "SKILL.md")]) await assert.rejects(use(path), path);
	for (const path of [join(skill, "SKILL.md"), `~/${relative(homedir(), skill)}/SKILL.md`]) {
		assert.match(JSON.stringify((await use(path)).content), /on the host/, path);
		assert.equal(holds(path), false, "the guard looks at it");
	}
	assert.deepEqual(["~/notes", "/w/w1/x", "/tmp/x", "src/a.ts"].map(holds), [true, true, true, false]);
	// On the host the guard keeps what is private in the skill's folder from a VM's worker too.
	writeFileSync(join(skill, ".env"), "PRIVATE");
	const record = { name: "w", parent: "main", readOnly: true, readOnlyShell: true, swarm: "s", swarmWeb: true } as unknown as AgentRecord;
	const view = childView({ cwd: repo, logins: () => ({ dirs: [], files: [] }), get: () => undefined });
	const hidden = view.hidden(record, { skills: () => [placeOf(skill)], outside: () => undefined });
	assert.ok(hidden);
	const refused = (path: string) => hiddenReason({ ...hidden, apart: holds }, "read", { path }, repo) !== undefined;
	for (const folder of [skill, `~/${relative(homedir(), skill)}`]) assert.deepEqual([`${folder}/SKILL.md`, `${folder}/.env`].map(refused), [false, true], folder);
});

test("only what a dead Pi of this machine left is removed", async (t) => {
	const base = mkdtempSync(join(tmpdir(), "vm-left-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const make = (name: string): string => { mkdirSync(join(base, name)); return name; };
	const GONE = 2 ** 22 + 5;
	const other = machineTag() === "0000" ? "1111" : "0000";
	const kept = [make(`${process.pid}-1-${machineTag()}`), make(`${GONE}-2-${other}`), make(`${GONE}-3`), make("notes")];
	const left = make(`${GONE}-1-${machineTag()}`);
	const reused = make(`${process.pid}-9-${machineTag()}`);
	utimesSync(join(base, reused), 1, 1);
	assert.equal(await openVm(base), join(base, kept[0]!));
	await removeLeft(base);
	assert.equal(existsSync(join(base, left)), false);
	assert.equal(existsSync(join(base, reused)), false, "a folder from before this machine started: its number is another program's now");
	for (const name of kept) assert.equal(existsSync(join(base, name)), true, name);
	await removeLeft(join(base, "missing"));
});

test("swarm.vm is off until both folders are given", () => {
	assert.equal(parseSwarmConfig({}).vm, undefined);
	const config = parseSwarmConfig({ vm: { gondolin: "~/g", image: "/i", memoryMb: 8192 } });
	assert.deepEqual(config.vm, { gondolin: join(homedir(), "g"), image: "/i", memoryMb: 8192 });
	for (const vm of [{ gondolin: "/g" }, { gondolin: "g", image: "/i" }]) {
		const bad = parseSwarmConfig({ vm });
		assert.equal(bad.vm, undefined);
		assert.match(bad.warnings.join(), /swarm\.vm must be true, or have both/);
	}
	const small = parseSwarmConfig({ vm: { gondolin: "/g", image: "/i", memoryMb: 1 } });
	assert.deepEqual([small.vm, small.warnings.length], [{ gondolin: "/g", image: "/i" }, 1]);
});

test("the read guard lets a read tool use the VM's own folders, and no other tool", () => {
	const hidden = { dirs: [], files: [], readable: () => true, secrets: () => ({ dirs: ["/h/.ssh"], files: [] }), only: { work: [], claimed: [], git: { files: [], env: {} } as never, now: () => [] } };
	const apart = { ...hidden, apart: (path: string) => path.startsWith("/w/") };
	assert.match(hiddenReason(hidden, "read", { path: "/w/w1/notes" }, "/")!, /outside/);
	assert.equal(hiddenReason(apart, "read", { path: "/w/w1/notes" }, "/"), undefined);
	assert.match(hiddenReason(apart, "read", { path: "/h/.ssh/id" }, "/")!, /hidden/);
	assert.match(hiddenReason(apart, "fetch_content", { url: "/w/w1/film.mp4" }, "/")!, /outside/);
});

test("a worker in a VM is told of its home folder, in place of the read-only sandbox", () => {
	const text = swarmWorkerInstructions({ readOnly: true, readOnlyShell: true, reads: ["~/app"], vmHome: "/w/w3" });
	assert.match(text, /\/w\/w3 \(~\), is yours to write/);
	assert.doesNotMatch(text, /Do not try to change files/);
});
