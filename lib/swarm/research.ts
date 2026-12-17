/**
 * /swarm-research <question> (M3): a bundled swarm script, offered on its
 * card like any other.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { offerFromCommand } from "./commands.ts";
import type { OfferContext, OfferDeps } from "./offer.ts";

export function registerResearch(pi: ExtensionAPI, deps: OfferDeps): void {
	pi.registerCommand("swarm-research", {
		description: "Research one question on the web with a swarm: several angles, each claim cross-checked by votes, a cited report",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			void deps;
			void offerFromCommand;
			ctx.ui.notify(`not yet: ${args}`, "info");
			return undefined as unknown as ReturnType<typeof Promise.resolve<void>> extends never ? never : void;
		},
	});
}
export type { OfferContext };
