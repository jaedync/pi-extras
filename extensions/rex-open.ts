/**
 * Rex Open. In a Rex pane, `/open` opens a link from this session on the device
 * that shows the pane, such as the phone, with `rex open` (lib/rex-open.ts).
 * `/open` lists the newest links; `/open 2` opens the second; `/open URL` opens
 * that link. Nothing opens without the command: a page on the phone takes the
 * owner's screen. Outside a Rex pane the command does not exist.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { inRexPane, linksInBranch, recentLinks, rexOpenArgs, runRex } from "../lib/rex-open.ts";

export interface RexOpenOptions {
	readonly env?: NodeJS.ProcessEnv;
	/** Runs rex with these arguments; the default has no shell. */
	readonly run?: (args: readonly string[]) => Promise<void>;
}

export default function rexOpen(pi: ExtensionAPI, options: RexOpenOptions = {}): void {
	if (!inRexPane(options.env ?? process.env)) return;
	const run = options.run ?? runRex;
	const open = async (ctx: ExtensionCommandContext, link: string) => {
		const args = rexOpenArgs(link);
		if (!args) return ctx.ui.notify(`Rex opens only http and https links: ${link}`, "warning");
		try {
			await run(args);
			ctx.ui.notify(`Opened on your Rex device: ${args[1]}`, "info");
		} catch (error) {
			ctx.ui.notify(`Rex could not open the link (${error instanceof Error ? error.message : String(error)}): ${args[1]}`, "warning");
		}
	};
	pi.registerCommand("open", {
		description: "Open a link from this session on the device that shows this Rex pane",
		handler: async (raw, ctx) => {
			const arg = raw.trim();
			if (arg && !/^\d+$/.test(arg)) return open(ctx, arg);
			const links = recentLinks(linksInBranch(ctx.sessionManager.getBranch()));
			if (!links.length) return ctx.ui.notify("This session has no links to open.", "info");
			if (arg) {
				const link = links[Number(arg) - 1];
				return link ? open(ctx, link) : ctx.ui.notify(`No link ${arg}: this session has ${links.length}.`, "warning");
			}
			const chosen = await ctx.ui.select("Open on your Rex device", links);
			if (chosen) await open(ctx, chosen);
		},
	});
}
