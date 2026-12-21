/** How the Pi that runs reads the path of a file tool. */
import { VERSION } from "@earendil-works/pi-coding-agent";

/** From 1.11 Pi's file tools keep a leading `@` and Unicode spaces, and its edit tool finds a file under another spelling. */
export const KEEPS_SPELLING = ((): boolean => {
	const [major = 0, minor = 0] = VERSION.split(".").map(Number);
	return major > 1 || (major === 1 && minor >= 11);
})();
