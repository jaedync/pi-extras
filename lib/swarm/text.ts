/**
 * Model and script text made safe to draw: no terminal escapes and no
 * control characters (review round 2, M-d), so text that a script or a
 * worker wrote can't move the cursor, recolor, link or write the clipboard
 * in the plan, the band or the /swarm view.
 */

const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\-_])/g;
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/** Text with no escapes and no control characters but line breaks; tabs become two spaces. */
export const plainText = (text: string): string => text.replace(/\t/g, "  ").replace(ESCAPES, "").replace(CONTROLS, "");

/** Plain text on one line: what a script names at run time (a label, a phase title, a log line). */
export const oneLine = (text: string): string => plainText(text).replace(/\s+/g, " ").trim();
