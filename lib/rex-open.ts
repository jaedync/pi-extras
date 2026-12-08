/**
 * Links in a Rex pane open on the device that shows the pane (the Mac or the phone)
 * through `rex open URL`. Pi's own opener runs `xdg-open` on the machine Pi runs on:
 * on a headless host it does not exist, Pi ignores the failure, and a click does nothing.
 * Rex sets BROWSER=rex-open for the same reason, but Pi does not read BROWSER.
 */
import { runCommand } from "./auto-update/run.ts";
import { readSection } from "./extras-config.ts";
import { linkOpenerVia, plainHttpUrl, type LinkCopier, type LinkOpenDeps } from "./status-plus-links.ts";

const REX_TIMEOUT_MS = 10_000;
const MAX_LINKS = 10;
// No `[` or `]`: in prose they end a link, as in a markdown link `[url](url)`; only an IPv6 host needs them.
const LINK_IN_TEXT = /https?:\/\/[A-Za-z0-9\-._~:/?#@!$&'()*+,;=%]+/g;
// Sentence punctuation after a link is not part of it; a closing bracket only when no opening one is inside.
const TRAILING = /[.,;:!?'"]+$/;
// Markdown emphasis around a link (**url**, _url_): its closing marks match the marks just before the link.
const EMPHASIS = /[*_]+$/;

export function inRexPane(env: NodeJS.ProcessEnv): boolean {
	return env.TERM_PROGRAM === "rex" && !!env.REX_BLOCK;
}

/** pi-extras.json `statusPlus.openLinksInRex: false` keeps Pi's own click handling in Rex. */
export function readOpenLinksInRex(file?: string): boolean {
	return readSection("statusPlus", file).openLinksInRex !== false;
}

/** `rex open` reads an argument that names an existing file as a file, so only a parsed http(s) URL goes. */
export function rexOpenArgs(url: string): string[] | undefined {
	const href = plainHttpUrl(url);
	return href === undefined ? undefined : ["open", href];
}

/**
 * Runs rex with no shell, in its own process group that a time limit stops whole.
 * The working directory is `/`, where no file has a URL's name.
 */
export async function runRex(args: readonly string[]): Promise<void> {
	const result = await runCommand("rex", args, { cwd: "/", timeoutMs: REX_TIMEOUT_MS });
	if (result.code === 0) return;
	const line = result.stderr.trim().split("\n").pop();
	throw new Error(result.timedOut ? "rex did not answer in 10 seconds" : line || result.error || `rex ended with code ${result.code}`);
}

export function rexLinkOpener(deps: LinkOpenDeps): LinkCopier {
	return linkOpenerVia(deps, "your Rex device", rexOpenArgs);
}

function trimLink(link: string, before: string): string {
	let out = link.replace(TRAILING, "");
	const opening = EMPHASIS.exec(before)?.[0];
	if (opening && out.endsWith(opening)) out = out.slice(0, -opening.length).replace(TRAILING, "");
	while (out.endsWith(")") && (out.match(/\(/g)?.length ?? 0) < (out.match(/\)/g)?.length ?? 0)) out = out.slice(0, -1).replace(TRAILING, "");
	return out;
}

/** The distinct links in `texts` (oldest first), newest first, at most ten, only those rex open accepts. */
export function recentLinks(texts: readonly string[]): string[] {
	const links: string[] = [];
	for (const text of [...texts].reverse()) {
		for (const match of [...text.matchAll(LINK_IN_TEXT)].reverse()) {
			const link = trimLink(match[0], text.slice(0, match.index));
			if (!links.includes(link) && rexOpenArgs(link)) links.push(link);
			if (links.length === MAX_LINKS) return links;
		}
	}
	return links;
}

interface BranchEntry { type?: unknown; message?: { content?: unknown } }

/** The text of each message in the branch, oldest first: replies, typed input, tool results, custom messages. */
export function linksInBranch(branch: readonly unknown[]): string[] {
	const texts: string[] = [];
	for (const entry of branch as BranchEntry[]) {
		if (entry?.type !== "message") continue;
		const content = entry.message?.content;
		if (typeof content === "string") texts.push(content);
		else if (Array.isArray(content)) {
			for (const block of content as { type?: unknown; text?: unknown }[]) if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
		}
	}
	return texts;
}
