/**
 * Gondolin copies the guest's kernel modules with cpSync, which follows their
 * `vmlinuz` link to the build machine's own /boot. That is private on many
 * machines, and never the guest's kernel. `cp -a` copies the link itself.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const real = fs.cpSync;
fs.cpSync = (from, to, options) => {
	if (options?.recursive && !options.dereference && !options.filter && !fs.existsSync(to)) execFileSync("cp", ["-a", "--", from, to]);
	else real(from, to, options);
};
