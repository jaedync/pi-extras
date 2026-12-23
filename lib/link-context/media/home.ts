/** Where Link Context keeps its media tools and the text of long pages; a file of its own, so others can name the folder without the installer. */
import { homedir } from "node:os";
import { join } from "node:path";

export function mediaHome(env: Readonly<Record<string, string | undefined>> = process.env, home = homedir()): string {
	return env.PI_LINK_CONTEXT_HOME || join(env.XDG_CACHE_HOME || join(home, ".cache"), "pi-extras", "link-context");
}
