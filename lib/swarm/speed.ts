/**
 * The two parts of a swarm line whose size goes up and down, its live agents
 * and its tokens a second, in words that keep their place: each takes the
 * most room it has had in this run, so nothing after it moves when a number
 * gets shorter, or when the run writes nothing for a while.
 */
export interface Widths { readonly rate: number; readonly live: number }

/** Of a run whose lines have shown neither yet. */
export const NO_WIDTHS: Widths = { rate: 0, live: 0 };

export const rateText = (rate: number): string => (rate >= 1_000 ? `${(rate / 1_000).toFixed(1)}k` : String(Math.round(rate)));

/** The room that both take now, or took before if that was more. */
export function widened(widths: Widths, rate: number, live: number): Widths {
	return { rate: rate > 0 ? Math.max(widths.rate, rateText(rate).length) : widths.rate, live: live > 0 ? Math.max(widths.live, String(live).length) : widths.live };
}

/** ` 9 live`; nothing for a run that has ended, or that has started no agent. */
export function liveText(live: number, ended: boolean, widths: Widths): string | undefined {
	return live > 0 || (!ended && widths.live > 0) ? `${String(live).padStart(widths.live)} live` : undefined;
}

/** ` 950 tok/s`; nothing for a run that has ended, or that has written nothing. */
export function speedText(rate: number, live: number, ended: boolean, widths: Widths): string | undefined {
	return (live > 0 && rate > 0) || (!ended && widths.rate > 0) ? `${rateText(rate).padStart(widths.rate)} tok/s` : undefined;
}

/** ` 9/12`: the finished agents in the room that the total takes. */
export const doneText = (done: number, total: number, of = "/"): string => `${String(done).padStart(String(total).length)}${of}${total}`;
