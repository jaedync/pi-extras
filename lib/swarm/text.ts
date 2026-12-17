/**
 * Model and script text made safe to draw: no terminal escapes and no
 * control characters (review round 2, M-d), so text that a script or a
 * worker wrote can't move the cursor, recolor, link or write the clipboard
 * in the plan, the band or the /swarm view.
 */

const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\-_])/g;
// Also bidi controls, which can show a line in another order, and invisible marks; joiners stay for emoji and scripts (review M4 round 2, L2).
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/** The most phase titles a run keeps, and their length: the plan, the view and the report list them. */
export const MAX_PHASES = 50, MAX_PHASE_CHARS = 80;

/** Text with no escapes and no control characters but line breaks; tabs become two spaces. */
export const plainText = (text: string): string => text.replace(/\t/g, "  ").replace(ESCAPES, "").replace(CONTROLS, "");

/** Plain text on one line: what a script names at run time (a label, a phase title, a log line). */
export const oneLine = (text: string): string => plainText(text).replace(/\s+/g, " ").trim();
