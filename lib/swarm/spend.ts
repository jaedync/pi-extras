/**
 * What a swarm run used, in the footer's words: list dollars and tokens. The
 * Go allowance has units of its own (allowance.ts), which say nothing to a
 * person, so a run's share of it shows as a percent of one 5-hour window.
 */
import { formatMoney } from "../status-plus-logic.ts";
import { formatTokens } from "../status-plus-render.ts";

interface Used { readonly usage?: { readonly input: number; readonly output: number; readonly cacheRead?: number; readonly cacheWrite?: number; readonly cost: number } }

/** Go units a run used, the units it may use, and the units of one 5-hour window. */
export interface GoShare { readonly units: number; readonly cap?: number | undefined; readonly window?: number | undefined }

/** From this share of its cap on, a run's line says so. */
const NEAR_CAP = 0.8;

function total(agents: readonly Used[]): { readonly cost: number; readonly tokens: number } {
	const used = agents.flatMap(({ usage }) => (usage ? [usage] : []));
	return {
		cost: used.reduce((sum, usage) => sum + usage.cost, 0),
		tokens: used.reduce((sum, usage) => sum + usage.input + usage.output + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0), 0),
	};
}

/** `$0.33 · 7.2M tok`, over all the run's agents; nothing before their first reply. */
export function spendText(agents: readonly Used[]): string | undefined {
	const { cost, tokens } = total(agents);
	return tokens > 0 || cost > 0 ? `$${formatMoney(cost)} · ${formatTokens(tokens)} tok` : undefined;
}

interface Billed extends Used { readonly provider: string; readonly shares?: ReadonlyArray<{ readonly provider: string; readonly usage: { readonly cost: number } }> | undefined }

/** `$0.92, 3.2M tokens (anthropic $0.76, opencode-go $0.16)`: by the provider that billed it, as the footer counts, so the two can be compared. */
export function costText(agents: readonly Billed[], money: (cost: number) => string): string {
	const costs = new Map<string, number>();
	for (const agent of agents) {
		const parts = agent.shares?.length ? agent.shares : [agent];
		for (const { provider, usage } of parts) if (usage && usage.cost > 0) costs.set(provider, (costs.get(provider) ?? 0) + usage.cost);
	}
	const { cost, tokens } = total(agents);
	const split = costs.size > 1 ? ` (${[...costs].sort((a, b) => b[1] - a[1]).map(([provider, own]) => `${provider} ${money(own)}`).join(", ")})` : "";
	return `${money(cost)}, ${formatTokens(tokens)} tokens${split}`;
}

export const percent = (share: number): string => `${share >= 0.1 || share === 0 ? Math.round(share * 100) : (share * 100).toFixed(1)}%`;

/** `Go: 1.7% of a 5-hour window, stops at 25%`; nothing for a run with no Go agent. */
export function goShareText({ units, cap, window }: GoShare): string | undefined {
	if (!window || units <= 0) return undefined;
	return `Go: ${percent(units / window)} of a 5-hour window${cap === undefined ? "" : `, stops at ${percent(cap / window)}`}`;
}

/** `85% of its Go cap`, once a run is near the end of it. */
export function nearCapText({ units, cap }: GoShare): string | undefined {
	return cap !== undefined && cap > 0 && units >= cap * NEAR_CAP ? `${Math.floor((units / cap) * 100)}% of its Go cap` : undefined;
}
