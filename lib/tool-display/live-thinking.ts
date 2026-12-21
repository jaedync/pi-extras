/**
 * Where a reply's live thinking shows. Tool Display draws finished thinking
 * in the transcript; the thinking a reply streams now draws either in the
 * transcript or under it, by the phase spinner: as a tail of its newest
 * lines, or as one line under a closed fold group. Both sides decide with
 * this rule, from the settings Tool Display publishes, so the live thinking
 * never shows in two places.
 */

/** In the transcript, under it (the phase spinner's tail, or one line of it), or nowhere. */
export type LivePlace = "inline" | "tail" | "line" | "none";

export interface LiveFacts {
	/** Fold mode draws the reply. */
	readonly folded: boolean;
	/** Its fold group is open. */
	readonly open: boolean;
	/** The thinking style: tail, collapsed or full. */
	readonly mode: unknown;
	/** Pi's hide-thinking setting is false (ctrl+t shows thinking in full inline everywhere). */
	readonly thinkingVisible?: boolean;
	/** Legacy toggle flag for callers that do not pass `thinkingVisible`. */
	readonly toggled?: boolean;
	/** The reply is drawn outside Pi's transcript (the subagent inspector), where no spinner draws a tail. */
	readonly aside?: boolean;
}

/**
 * When `thinkingVisible` is true (`hideThinkingBlock === false`), live thinking
 * draws inline in full everywhere and never in the phase spinner's tail.
 * When `thinkingVisible` is false (compact thinking): an open fold group shows
 * its calm 3-line tail inline, a closed fold group has one line of it under
 * its own, and unfolded mode uses the spinner's tail; `mode === "collapsed"`
 * leaves both of the spinner's out.
 */
export function livePlace(facts: LiveFacts): LivePlace {
	if (facts.aside) return "inline";
	if (facts.thinkingVisible === true) return "inline";
	if (facts.thinkingVisible === false) {
		if (facts.folded && facts.open) return "inline";
		if (facts.folded) return facts.mode !== "collapsed" ? "line" : "none";
		return facts.mode !== "collapsed" ? "tail" : "none";
	}
	const toggled = facts.toggled === true;
	if (facts.folded) return facts.open ? "inline" : toggled ? "tail" : "none";
	return facts.mode !== "collapsed" || toggled ? "tail" : "none";
}

/** What Tool Display publishes for the phase spinner (DISPLAY_SETTINGS_EVENT) that bears on live thinking. */
export interface LiveSettings {
	/** Tool Display draws thinking blocks; else Pi does, live ones too. */
	readonly hidesLiveThinking?: unknown;
	/** Fold mode draws the transcript. */
	readonly folds?: unknown;
	/** The thinking style: tail, collapsed or full. */
	readonly thinking?: unknown;
	/** Authoritative thinking visibility (`!hideThinkingBlock`). */
	readonly thinkingVisible?: unknown;
	/** Legacy toggle flag kept optional for older callers. */
	readonly thinkingToggled?: unknown;
	/** The fold group of the reply that streams now is open. */
	readonly liveOpen?: unknown;
}

/** What the phase spinner draws of the live thinking under the transcript, if anything. */
export function liveTailPlace(settings: LiveSettings): "tail" | "line" | undefined {
	if (settings.hidesLiveThinking !== true) return undefined;
	const folded = settings.folds === true;
	const place = livePlace({
		folded,
		open: folded && settings.liveOpen === true,
		mode: settings.thinking,
		...(typeof settings.thinkingVisible === "boolean"
			? { thinkingVisible: settings.thinkingVisible }
			: { toggled: settings.thinkingToggled === true }),
	});
	return place === "tail" || place === "line" ? place : undefined;
}
