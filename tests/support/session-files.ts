/** Synthetic Pi sessions in a scratch folder, as Pi writes them: JSON lines, a header first. */
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface SessionPlace {
	readonly dir: string;
	/** The folder of sessions. */
	readonly root: string;
	/** Writes a file under `root`, with its folders; returns its path. */
	write(path: string, text: string): string;
	append(path: string, text: string): void;
	done(): void;
}

export function sessionPlace(): SessionPlace {
	// session_log answers with real paths, and the temp folder of macOS is a link.
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "session-log-")));
	const root = join(dir, "agent", "sessions");
	mkdirSync(root, { recursive: true });
	return {
		dir, root,
		write(path, text) {
			const file = join(root, path);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, text);
			return file;
		},
		append: (path, text) => appendFileSync(join(root, path), text),
		done: () => rmSync(dir, { recursive: true, force: true }),
	};
}

export const at = (second: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const line = (value: unknown): string => `${JSON.stringify(value)}\n`;

export const header = (id: string, second = 0, more: Record<string, unknown> = {}): string => line({ type: "session", version: 3, id, timestamp: at(second), cwd: "/work/app", ...more });
export const said = (id: string, second: number, role: string, content: unknown): string =>
	line({ type: "message", id, parentId: null, timestamp: at(second), message: { role, content, timestamp: 0 } });
export const user = (id: string, second: number, text: string): string => said(id, second, "user", text);
export const assistant = (id: string, second: number, text: string): string =>
	said(id, second, "assistant", [{ type: "thinking", thinking: "secret thought" }, { type: "text", text }, { type: "toolCall", id: "c", name: "bash", arguments: { command: "ls" } }]);
export const toolResult = (id: string, second: number, text: string): string => said(id, second, "toolResult", [{ type: "text", text }]);
export const injected = (id: string, second: number, customType: string, content: unknown, display = true): string =>
	line({ type: "custom_message", id, parentId: null, timestamp: at(second), customType, content, display });
export const named = (id: string, second: number, name: string): string => line({ type: "session_info", id, parentId: null, timestamp: at(second), name });
