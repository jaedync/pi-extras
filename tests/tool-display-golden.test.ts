/**
 * Golden snapshots of Tool Display's codemode rows and thinking blocks, live
 * and done, at 80 and 120 columns, through the real quiet theme and
 * highlighter. Each file holds the NO_COLOR text at both widths and, at 120,
 * the theme slot of every colored word. The scenes are the lab's
 * (scripts/tool-display-lab/scenes.ts), so captures and tests show the same rows.
 *
 *   UPDATE_GOLDEN=1 node --test tests/tool-display-golden.test.ts
 */
import test from "node:test";
import { SCENES, sceneStates, swarmStates, thinkingStates } from "../scripts/tool-display-lab/scenes.ts";
import { theme } from "../scripts/tool-display-lab/env.ts";
import { capped, golden, noColor, slotTagged } from "./support/golden.ts";

const SLOTS = ["text", "toolOutput", "muted", "dim", "border", "accent", "error", "warning", "success", "mdHeading", "toolTitle", "thinkingText",
	"syntaxComment", "syntaxKeyword", "syntaxFunction", "syntaxVariable", "syntaxString", "syntaxNumber", "syntaxType", "syntaxOperator", "syntaxPunctuation"];
const LIMIT = 40;

interface Shot { readonly state: string; readonly width: number; readonly lines: readonly string[] }

function file(shots: readonly Shot[]): string {
	const out: string[] = [];
	for (const state of [...new Set(shots.map((shot) => shot.state))]) {
		for (const shot of shots.filter((candidate) => candidate.state === state)) {
			out.push(`## ${state} at ${shot.width} columns, NO_COLOR`, ...capped(noColor(shot.lines), LIMIT), "");
			if (shot.width === 120) out.push(`## ${state} at 120 columns, theme slots`, ...capped(slotTagged(shot.lines, theme, SLOTS), LIMIT), "");
		}
	}
	return out.join("\n");
}

for (const scene of SCENES) {
	test(`codemode scene ${scene.name} matches its golden file`, () => golden(`tool-display/${scene.name}`, file(sceneStates(scene))));
}

test("thinking blocks match their golden files", () => {
	const shots = thinkingStates();
	for (const scene of [...new Set(shots.map((shot) => shot.scene))]) golden(`tool-display/${scene}`, file(shots.filter((shot) => shot.scene === scene)));
});

test("swarm rows match their golden files", () => {
	const shots = swarmStates();
	for (const scene of [...new Set(shots.map((shot) => shot.scene))]) golden(`tool-display/${scene}`, file(shots.filter((shot) => shot.scene === scene)));
});
