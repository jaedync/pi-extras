/**
 * The sandbox level a host gives the script's process, as the card names it,
 * and the fail-closed rule: no run where neither namespaces nor Node 25 or
 * later keep the network from that process (M2).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { reducedSandboxRefusal, sandboxLevel } from "../lib/swarm/sandbox-level.ts";

const full = { setpriv: "/usr/bin/setpriv", sh: "/bin/sh", env: "/usr/bin/env", unshare: "/usr/bin/unshare", systemdRun: "/usr/bin/systemd-run", runtimeDir: "/run/user/1000" };

test("a Linux host with namespaces and a user systemd gets the whole sandbox", () => {
	const level = sandboxLevel(full, "linux", "26.13.1", 256);
	assert.equal(level.text, "process + namespaces + cgroup");
	assert.equal(level.network, true);
	assert.deepEqual(level.gaps, []);
	assert.equal(level.detail, "Node 26 permission model with no network; user, network and process namespaces; cgroup of 512 MB and 64 tasks");
});

test("each missing part is named, and the network stays closed by either guard", () => {
	const noCgroup = sandboxLevel({ ...full, systemdRun: undefined }, "linux", "26.0.0", 256);
	assert.equal(noCgroup.text, "process + namespaces");
	assert.equal(noCgroup.network, true);
	assert.match(noCgroup.gaps.join("\n"), /no cgroup: memory outside the script's heap has no limit/);
	const oldNode = sandboxLevel(full, "linux", "24.4.0", 256);
	assert.equal(oldNode.network, true, "the network namespace closes the network on Node 24");
	assert.match(oldNode.detail, /^Node 24 permission model; user, network/);
	const mac = sandboxLevel({ sh: "/bin/sh", env: "/usr/bin/env" }, "darwin", "26.1.0", 256);
	assert.equal(mac.text, "process");
	assert.equal(mac.network, true);
	assert.match(mac.gaps.join("\n"), /no namespaces/);
});

test("a host with neither namespaces nor Node 25 leaves the network open, and the run is refused unless config allows it", () => {
	const level = sandboxLevel({ sh: "/bin/sh" }, "darwin", "24.4.0", 256);
	assert.equal(level.network, false);
	assert.match(level.gaps.join("\n"), /Node 24's permission model does not cover the network/);
	const refusal = reducedSandboxRefusal(level, false);
	assert.match(refusal ?? "", /neither namespaces nor Node 25 or later/);
	assert.match(refusal ?? "", /swarm\.allowReducedSandbox/);
	assert.equal(reducedSandboxRefusal(level, true), undefined);
	assert.equal(reducedSandboxRefusal(sandboxLevel(full, "linux", "26.0.0", 256), false), undefined);
});
