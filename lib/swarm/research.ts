/**
 * /swarm-research <question> (M3): the bundled research script, offered on
 * its card like any other swarm, with the question as its args.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { offerFromCommand } from "./commands.ts";
import type { OfferContext, OfferDeps } from "./offer.ts";
import { RESEARCH_AGENTS, RESEARCH_SCRIPT } from "./research-script.ts";
import { parseScript } from "./script.ts";

export function registerResearch(pi: ExtensionAPI, deps: OfferDeps): void {
	pi.registerCommand("swarm-research", {
		description: "Research one question on the web with a swarm: several angles on flash workers, each claim cross-checked by votes, a cited report (/swarm-research <question>)",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const question = args.trim();
			if (!question) return ctx.ui.notify("Usage: /swarm-research <question>. A swarm searches the web from several angles, cross-checks each claim, and sends main a cited report.", "info");
			const parsed = parseScript(RESEARCH_SCRIPT);
			if (!parsed.ok) return ctx.ui.notify(`The bundled research script can't run: ${parsed.error}`, "warning");
			return offerFromCommand(deps, { script: parsed.script, args: { question }, agents: RESEARCH_AGENTS, agentsFrom: { text: "what the script can start", atMost: true }, origin: "bundled /swarm-research" }, ctx as OfferContext & Pick<ExtensionCommandContext, "ui">);
		},
	});
}
