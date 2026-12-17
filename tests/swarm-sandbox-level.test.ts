/**
 * The sandbox level a host gives the script's process, as the card names it,
 * and the fail-closed rule: no run below Node 25.3, whose permission model is
 * the only guard that keeps the network and local sockets from that process (M2).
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
	assert.equal(level.detail, "Node 26.13 permission model with no network; user, network and process namespaces; cgroup of 512 MB and 64 tasks");
});

test("each missing part is named; only Node 25.3's permission model closes the network", () => {
	const noCgroup = sandboxLevel({ ...full, systemdRun: undefined }, "linux", "26.0.0", 256);
	assert.equal(noCgroup.text, "process + namespaces");
	assert.equal(noCgroup.network, true);
	assert.match(noCgroup.gaps.join("\n"), /no cgroup: memory outside the script's heap has no limit/);
	// A network namespace closes IP and abstract sockets, not Unix sockets with a path such as the user bus (review M2 round 1, H1).
	const oldNode = sandboxLevel(full, "linux", "24.4.0", 256);
	assert.equal(oldNode.network, false, "on Node 24 the user bus is still reachable through the namespaces");
	assert.match(oldNode.detail, /^Node 24\.4 permission model; user, network/);
	assert.match(oldNode.gaps.join("\n"), /Node 24\.4's permission model does not cover the network or local sockets/);
	assert.match(reducedSandboxRefusal(oldNode, false) ?? "", /Node 25\.3 or later/);
	// Before 25.3.0, a Unix socket connect passed the network permission (CVE-2026-21636; review M2 round 2).
	for (const [version, closed] of [["25.0.0", false], ["25.2.1", false], ["25.3.0", true], ["25.10.0", true], ["26.0.0", true], ["26.13.1", true]] as const) {
		assert.equal(sandboxLevel(full, "linux", version, 256).network, closed, version);
	}
	assert.match(sandboxLevel(full, "linux", "25.2.1", 256).gaps.join("\n"), /Node 25\.2's permission model does not cover the network or local sockets/);
	const mac = sandboxLevel({ sh: "/bin/sh", env: "/usr/bin/env" }, "darwin", "26.1.0", 256);
	assert.equal(mac.text, "process");
	assert.equal(mac.network, true);
	assert.match(mac.gaps.join("\n"), /no namespaces/);
});

test("a missing setpriv, sh or env is named on the card, not passed over in silence (review M2 round 1, L4)", () => {
	const bare = sandboxLevel({ unshare: "/usr/bin/unshare", systemdRun: "/usr/bin/systemd-run", runtimeDir: "/run/user/1000" }, "linux", "26.13.1", 256);
	const gaps = bare.gaps.join("\n");
	assert.match(gaps, /no setpriv: the script's process may outlive Pi when Pi is killed/);
	assert.match(gaps, /no \/bin\/sh: a script that runs out of memory may write a core file/);
	assert.match(gaps, /no env: the script's process keeps Pi's runtime folder in its environment/);
	assert.equal(bare.network, true, "these do not open the network");
	const mac = sandboxLevel({ sh: "/bin/sh", env: "/usr/bin/env" }, "darwin", "26.1.0", 256);
	assert.doesNotMatch(mac.gaps.join("\n"), /setpriv/, "setpriv is Linux only");
});

test("a host below Node 25.3 leaves the network open, and the run is refused unless config allows it", () => {
	const level = sandboxLevel({ sh: "/bin/sh" }, "darwin", "24.4.0", 256);
	assert.equal(level.network, false);
	assert.match(level.gaps.join("\n"), /Node 24\.4's permission model does not cover the network/);
	const refusal = reducedSandboxRefusal(level, false);
	assert.match(refusal ?? "", /runs Node 24/);
	assert.match(refusal ?? "", /Node 25\.3 or later/);
	assert.match(refusal ?? "", /swarm\.allowReducedSandbox/);
	assert.equal(reducedSandboxRefusal(level, true), undefined);
	assert.equal(reducedSandboxRefusal(sandboxLevel(full, "linux", "26.0.0", 256), false), undefined);
});
