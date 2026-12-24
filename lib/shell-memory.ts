import { readSection } from "./extras-config.ts";
import { workGroup, type WorkGroup } from "./work-memory.ts";

/** The memory group that the settings give this session's shell work, for a tool that starts or reloads now. */
export const shellMemory = (): WorkGroup | undefined => workGroup(readSection("shellMemory"));
