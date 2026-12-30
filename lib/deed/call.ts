/**
 * What a tool call does, for any tool: "Read summary.ts", "Search the web
 * for …", "Start agent reviewer". Pi's own tools, those of this package and
 * Antigravity's have phrases; another tool is named, with the one argument
 * that says most. Only arguments known to be harmless are shown.
 */
import { ownName } from "../tool-phrase.ts";
import { addressOf, brief, nameOf, placeOf, type Deed } from "./deed.ts";
import { scriptDeeds } from "./script.ts";
import { shellDeeds } from "./shell.ts";

type Args = Readonly<Record<string, unknown>>;
/** A call whose arguments are read one by one. */
interface Reading {
	/** The argument as text, once it is whole; undefined when the call has none. */
	text(...keys: string[]): string | undefined;
	/** The argument as far as it is there. */
	partial(key: string): { readonly text: string; readonly open: boolean } | undefined;
	readonly list: (key: string) => readonly string[];
	has(key: string): boolean;
	/** More arguments may still come. */
	readonly open: boolean;
}
type Reader = (call: Reading) => readonly Deed[];

const NONE: readonly Deed[] = [];
const TITLE_MAX = 60;
const one = (verb: string, thing?: string, where?: string): readonly Deed[] => [{ verb, ...(thing ? { things: [thing] } : {}), ...(where ? { where } : {}) }];
/** A call whose arguments say nothing. */
const bare = (verb: string, thing?: string): readonly Deed[] => one(verb, thing).map((deed) => ({ ...deed, bare: true as const }));
/** What it says with the argument, and without one once none can come. */
const about = (verb: string, without: string, keys: readonly string[], show: (text: string) => string = brief): Reader => (call) => {
	const text = call.text(...keys);
	return text ? one(verb, show(text)) : call.open ? NONE : bare(without);
};
const title = (text: string): string => brief(text, TITLE_MAX);

const search = (verb: string, without: string): Reader => (call) => {
	const pattern = call.text("pattern");
	const path = call.text("path");
	return pattern ? one(verb, brief(pattern), path && path !== "." ? `in ${placeOf(path)}` : undefined) : call.open ? NONE : bare(without);
};
const shell: Reader = (call) => {
	const command = call.partial("command");
	return command ? shellDeeds(command.text, { open: command.open }) : call.open ? NONE : bare("run a command");
};
const script: Reader = (call) => {
	const code = call.partial("code") ?? call.partial("script");
	const deeds = code ? scriptDeeds(code.text, (name, args) => callDeeds(name, args), code.open) : NONE;
	return deeds.length > 0 || call.open ? deeds : bare("run a script");
};
const web = about("search the web for", "search the web", ["query"], title);
/** Antigravity's search is one of the web when its title says so. */
export const isWebSearch = (title: unknown): boolean => typeof title === "string" && /\bweb\b/i.test(title);
const agySearch: Reader = (call) => (isWebSearch(call.text("title")) ? web(call) : about("search for", "search", ["query"])(call));
const fetch: Reader = (call) => {
	const url = call.text("url");
	const urls = url ? [url] : call.list("urls");
	return urls.length > 0 ? [{ verb: "fetch", things: urls.map(addressOf) }] : call.open ? NONE : bare("fetch a page");
};
const messageOne = about("message", "send a message", ["to"]);
const message: Reader = (call) => {
	const names = call.list("to");
	return names.length > 0 ? [{ verb: "message", things: names.map((name) => brief(name)) }] : messageOne(call);
};
const intercom: Reader = (call) => (call.text("action") === "send" && call.text("to") ? message(call) : call.open ? NONE : one("use", "intercom"));
const job: Reader = (call) => {
	const id = call.text("id"), op = call.text("op", "action");
	if (call.open) return NONE;
	return id ? one(op === "kill" || op === "stop" ? "stop job" : "check job", brief(id)) : one("check background jobs");
};
const PLAN = /^Update plan[^:]*:\s*(.+)$/s;
/** Antigravity's other tools say what they are in `tool`, and a plan's next step in the title. */
const agyTool: Reader = (call) => {
	const plan = PLAN.exec(call.text("title") ?? "")?.[1];
	return plan ? one("update the plan:", title(plan)) : about("use", "use a tool", ["tool"])(call);
};

/** The names a file's path goes by, here and in Antigravity. */
const PATH = ["path", "Path", "file_path"];
const PUBLISH = about("publish", "publish a page", ["title", "path"], title);
const ASK = about("ask", "ask a question", ["title"], title);
const publish: Reader = (call) => (call.has("fields") ? ASK : PUBLISH)(call);
const postbox: Reader = (call) => (call.text("search") ? about("search Postbox for", "search Postbox", ["search"]) : about("read", "read Postbox", ["what"], placeOf))(call);
const READERS: Readonly<Record<string, Reader>> = {
	bash: shell, shell, codemode: script,
	read: about("read", "read a file", PATH, nameOf), edit: about("edit", "edit a file", PATH, nameOf), write: about("write", "write a file", PATH, nameOf),
	ls: about("list", "list this folder", ["path"], placeOf), grep: search("search for", "search the files"), find: search("find", "find files"),
	web_search: web, kagi_search: web, gov_search: web, search: agySearch, fetch_content: fetch, pull_link: fetch,
	subagent: about("start agent", "start an agent", ["name", "agentRole"]), message, postbox_send: message, postbox_ask: message, agent_send: message, agent_request: message, intercom,
	shell_job_start: about("start job", "start a background job", ["title"], title), shell_job: job,
	artifact_publish: PUBLISH, artifact_new: PUBLISH, postbox_publish: PUBLISH, publish, postbox_read: postbox, artifact_ask: ASK, artifact_check: about("check", "check a page", ["target"], placeOf),
	artifact_find: about("search artifacts for", "search the artifacts", ["query"]), session_log: about("search past sessions for", "search past sessions", ["search"]), clock: () => one("check the time"), tool: agyTool,
};
/** Arguments another tool's name may be shown with, most telling first. */
const TELLING = ["query", "url", "title", "path", "name", "to", "action"];

const AGY = /^agy_/;

function other(name: string, call: Reading): readonly Deed[] {
	if (call.open) return NONE;
	const key = TELLING.find((telling) => call.text(telling));
	const text = key && call.text(key);
	return !name ? bare("use a tool") : text ? one("use", `${brief(name)}: ${key === "url" ? addressOf(text) : key === "path" ? nameOf(text) : brief(text)}`) : bare("use", brief(name));
}

const argsOf = (args: unknown): Args => (args !== null && typeof args === "object" && !Array.isArray(args) ? args as Args : {});

/** What the call does; `open`: its arguments are still written, so the last one may not be whole. */
export function callDeeds(name: string | undefined, args: unknown, { open = false }: { readonly open?: boolean } = {}): readonly Deed[] {
	const given = argsOf(args);
	const last = open ? Object.keys(given).at(-1) : undefined;
	const textOf = (key: string): string | undefined => {
		const value = given[key];
		return typeof value === "string" && value.trim() ? value : undefined;
	};
	const reading: Reading = {
		text: (...keys) => keys.filter((key) => key !== last).map(textOf).find((text) => text !== undefined),
		partial: (key) => { const text = textOf(key); return text === undefined ? undefined : { text, open: key === last }; },
		list: (key) => { const value = given[key]; return key !== last && Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item !== "") : []; },
		has: (key) => given[key] !== undefined && given[key] !== null,
		open,
	};
	const own = ownName(name ?? "");
	const known = own.replace(AGY, "");
	const reader = Object.hasOwn(READERS, known) && (known !== "tool" && known !== "search" || AGY.test(own)) ? READERS[known] : undefined;
	return reader ? reader(reading) : other(own, reading);
}
