import { readFileSync } from "node:fs";

export function errorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error ? String(error.code) : undefined;
}

/** A process or file that is gone, or a process that is not ours: the normal end of a race with an exit. */
export const GONE = new Set(["ENOENT", "ESRCH", "EPERM", "ENODEV"]);

/** A file's text, or undefined when it is gone; other failures throw. */
export function readIfThere(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (GONE.has(errorCode(error) ?? "")) return undefined;
		throw error;
	}
}
