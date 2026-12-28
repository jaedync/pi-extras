import { mixColors, truncateToWidth, visibleWidth, type Color } from "@earendil-works/pi-tui";
import { formatElapsed, phaseAfterFirstTokenWait } from "./phase-status.ts";
import { callPhrase, toolLabel } from "./tool-phrase.ts";
import { minutesAndUp } from "./duration.ts";
import { cellsOf, joinRuns, stepped } from "./band/cells.ts";
import { lightIsStill, motionTime } from "./band/clock.ts";
import { blend } from "./band/color.ts";
import { lightAt } from "./fold/shimmer.ts";
import { BEAT_MS, END_GLYPH, MODE_SPINNERS, SPINNER_SLOT_WIDTH, WAVE_TOKENS_PER_SECOND, piWave, slotGlyph, type GlyphAnimation } from "./band/glyph.ts";

export { blend };
export const SEP = ", ";
export const CHARS_PER_TOKEN = 4;
const RATE_SMOOTH_MS = 500;
const STALL_MS = 10_000;
// Some providers send a call's start, then hold its arguments until the model has written them all.
// Silence then means a long call, not a stall, so it waits as long as a first token may.
const HELD_CALL_STALL_MS = 120_000;
export interface Verb { readonly present: string; readonly past: string }
export const DEFAULT_VERBS: readonly Verb[] = [
 "Proofing|Proofed", "Kneading|Kneaded", "Crimping|Crimped", "Docking|Docked", "Blind-baking|Blind-baked",
 "Glazing|Glazed", "Venting|Vented", "Fluting|Fluted", "Sifting|Sifted", "Zesting|Zested",
 "Caramelizing|Caramelized", "Lattice-weaving|Lattice-woven", "Par-baking|Par-baked", "Slicing|Sliced",
 "Approximating|Approximated", "Iterating|Iterated", "Converging|Converged", "Integrating|Integrated",
 "Circumscribing|Circumscribed", "Inscribing|Inscribed", "Squaring the circle|Squared the circle",
 "Summing the series|Summed the series", "Computing digits|Computed digits", "Irrationalizing|Irrationalized",
 "Transcending|Transcended", "Revolving|Revolved", "Orbiting|Orbited", "Spiraling|Spiraled", "Radiating|Radiated", "Rounding|Rounded",
].map(pair => { const [present,past] = pair.split("|"); return {present:present!,past:past!}; });
const valid = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= 100 && !/[\x00-\x1f\x7f-\x9f]/.test(value);
export function parseVerbs(value: unknown): readonly Verb[] {
 if (value === "playful") return DEFAULT_VERBS;
 if (!Array.isArray(value)) return [];
 const verbs = value.slice(0,100).flatMap(item => {
  const pair = typeof item === "string" ? item.split("|") : [item?.present,item?.past];
  return pair.length === 2 && valid(pair[0]) && valid(pair[1]) ? [{present:pair[0].trim(),past:pair[1].trim()}] : [];
 });
 return verbs;
}
export const pickVerb = (verbs: readonly Verb[], random = Math.random): Verb => verbs[Math.min(verbs.length-1,Math.max(0,Math.floor(random()*verbs.length)))] ?? DEFAULT_VERBS[0]!;
export type RunPhase = "prep" | "api" | "first_token" | "think" | "text" | "tool" | "run";
export interface RunLine {
 readonly verb?: Verb; readonly phase: RunPhase; readonly elapsedMs: number; readonly phaseMs: number;
 readonly tokens: number; readonly clockMs: number; readonly reduced: boolean; readonly tools?: readonly string[];
 readonly pendingTool?: string; readonly pendingArgs?: unknown; readonly thoughtMs?: number; readonly sinceThoughtMs?: number; readonly idleTokenMs?: number;
 readonly waveMs?: number; readonly tokensPerSecond?: number; readonly waitingOnPeers?: boolean;
 /** A tool call has started, but none of its arguments came yet. */
 readonly heldCall?: boolean;
 /** What the running calls do, in the present: `reading a.ts`. */
 readonly doing?: string;
 /** The row under a folded line says what the call does, so this line has only the state's word, the same as that line's. */
 readonly told?: boolean;
 /** A folded line in the transcript shows what happens now, moving: no spinner or slot here, and the word holds still. */
 readonly yields?: boolean;
}
export const seconds = (ms: number): string => `${Math.max(0,Math.floor(ms/1000))}s`;
export function thinkingLabel(ms: number): string {
 return ms >= 45000 ? "deep in thought" : ms >= 30000 ? "thinking some more" : ms >= 20000 ? "thinking more" : ms >= 10000 ? "still thinking" : "thinking";
}
/** `writing`, `running` or `waiting`: all there is to say of a call that another line describes. */
const callState = (model: RunLine): string => model.phase==="tool" ? "writing" : model.waitingOnPeers ? "waiting" : "running";
const callWords = (model: RunLine): string => model.told ? callState(model)
 : model.phase==="tool" ? callPhrase(model.pendingTool,model.pendingArgs)
 : model.doing ?? (model.tools && model.tools.length>1 ? `running ${model.tools.length} tools` : `running ${toolLabel(model.tools?.[0])}`);
export function phaseTitle(model: RunLine): string {
 if(model.verb)return model.verb.present;
 const titles={prep:"Preparing",api:"Sending request",first_token:"Waiting for the model",think:thinkingLabel(model.phaseMs).replace("thinking some more","thinking more"),text:"Writing reply",tool:callWords(model),run:callWords(model)};
 const title=titles[model.phase];return title[0]!.toUpperCase()+title.slice(1);
}
function phaseParts(model: RunLine): string[] {
 const detail = model.phase === "api" ? "sending request" : model.phase === "first_token" ? "waiting for first token"
  : model.phase === "tool" || model.phase === "run" ? callWords(model) : undefined;
 const thought = model.phase === "think" ? thinkingLabel(model.phaseMs) : undefined;
 return [detail, thought].filter((part): part is string => !!part);
}
/** Columns a second-long beat of light moves: out with a request a frame at a time, back with an answer at a calm half beat. */
const SEND_STEP_MS = BEAT_MS/8, ANSWER_STEP_MS = BEAT_MS/2;
export function sweepAt(length: number, ms: number, sending: boolean): number {
 const steps = length+6, step = ((Math.floor(ms/(sending ? SEND_STEP_MS : ANSWER_STEP_MS)) % steps)+steps) % steps;
 return sending ? step-3 : length+3-step;
}
/** The sweep's light on a letter: three letters wide and soft at both sides, as the folded line's band is. */
const SWEEP_REACH = 2, SWEEP_STEPS = 4;
const sweepLight = (letter: number, sweep: number): number => stepped(lightAt(letter,sweep+1,SWEEP_REACH+.5),SWEEP_STEPS);
/** A running step's word breathes once in four beats, in steps too small to see. */
const PULSE_STEPS = 12;
const pulseAt = (ms: number): number => stepped((Math.sin(ms/(4*BEAT_MS)*2*Math.PI)+1)/2,PULSE_STEPS);
/** The source estimate advances in bounded 50ms steps rather than jumping with each chunk. */
export function smoothTokens(shown: number, target: number, elapsedMs: number): number {
 let next = shown;
 for(let i=0;i<Math.min(400,Math.floor(Math.max(0,elapsedMs)/50));i++) {
  const gap = target-next;
  if(gap<=0) return target;
  next=Math.min(target,next+(gap<18 ? 1 : gap<50 ? Math.max(2,Math.ceil(gap*.15)) : 13));
 }
 return next;
}
export interface LineTheme {
 fg(key: "accent" | "dim" | "toolOutput" | "warning" | "error", text: string): string;
 colors?: Readonly<Record<string,Color>>;
 style?(text: string, options: {fg?: Color; bold?: boolean}): string;
}
/** How sure it is that the request has stalled, from 0 to 1: the line turns red with it. */
function stallShare(model: RunLine): number {
 if(["run","prep","think"].includes(model.phase)) return 0;
 const stallAfter = model.heldCall ? HELD_CALL_STALL_MS : STALL_MS;
 return Math.max(0,Math.min(1,((model.idleTokenMs ?? 0)-stallAfter)/10000));
}
/** Color changes over seconds, so its steps are this fine. */
const ALERT_STEPS = 32;
function runPainter(model: RunLine, theme: LineTheme): (text: string, highlight?: number) => string {
 const warning = model.phase === "think" ? stepped((model.phaseMs-10000)/10000,ALERT_STEPS) : 0;
 const stalled = stepped(stallShare(model),ALERT_STEPS);
 const intensity = Math.max(warning,stalled);
 const key = stalled > 0 ? "error" : warning > 0 ? "warning" : "accent";
 const accent=theme.colors?.accent, target=theme.colors?.[key], text=theme.colors?.text;
 // One mix for the whole line; a lit letter adds one more, and blend keeps both for the next frame.
 const color = accent && target ? (model.reduced ? (intensity>=1 ? target : accent) : blend(accent,target,intensity)) : undefined;
 return (part,highlight=0) => {
  if(theme.style && color) {
   const lighter = highlight && !model.reduced && text ? blend(color,text,.45*highlight) : color;
   return theme.style(part,{fg:lighter,bold:warning>=1});
  }
  return theme.fg(model.reduced && intensity<1 ? "accent" : key,part);
 };
}
/** The motion for what the line says. A wait for the first word changes its motion as it grows long, and so does any stall. */
export function runAnimation(model: RunLine): GlyphAnimation {
 if(model.phase==="run") return MODE_SPINNERS[model.waitingOnPeers ? "peer" : "run"];
 if(stallShare(model)>=1) return MODE_SPINNERS.stalled;
 if(model.phase!=="first_token") return MODE_SPINNERS[model.phase];
 const {tone}=phaseAfterFirstTokenWait(model.phaseMs);
 return MODE_SPINNERS[tone==="error" ? "stalled" : tone==="warning" ? "slow_api" : "first_token"];
}
function runHead(model: RunLine, theme: LineTheme, compact=false): string {
 const label=phaseTitle(compact && ["tool","run"].includes(model.phase) ? {...model,told:true} : model);
 const paint=runPainter(model,theme), word=cellsOf(label);
 const at=motionTime(model.clockMs), still=model.reduced || model.yields || lightIsStill();
 const sweep=still || model.phase==="run" ? 0 : sweepAt(word.length,at,model.phase==="api"), pulse=pulseAt(at);
 const lightOn=still ? () => 0 : model.phase==="run" ? () => pulse : (letter: number) => sweepLight(letter,sweep);
 // Letters in one light are one run, and the dots after the word are never lit.
 let title="",run="",lit=0;
 word.forEach(({text},letter)=>{
  const light=lightOn(letter);
  if(light!==lit && run){title+=paint(run,lit);run="";}
  lit=light;run+=text;
 });
 title+=lit===0 ? paint(run+"…") : paint(run,lit)+paint("…");
 // Yielding, the spinner goes with the space it takes: no frozen frame, and no blank slot.
 if(model.yields) return title;
 const glyph=slotGlyph(runAnimation(model),at,{reduced:model.reduced,rateElapsedMs:model.waveMs ?? 0},SPINNER_SLOT_WIDTH);
 return `${paint(glyph)} ${title}`;
}
/** toLocaleString looks its format up on every call, which cost a sixth of the line. */
const count = new Intl.NumberFormat("en-US");
/** A frame asks for its line at three lengths; what they share is drawn once. */
interface Drawn { readonly theme: LineTheme; readonly heads: Map<boolean,string>; clock?: string }
const drawnLines = new WeakMap<RunLine,Drawn>();
function drawnFor(model: RunLine, theme: LineTheme): Drawn {
 const kept=drawnLines.get(model);
 if(kept?.theme===theme) return kept;
 const drawn: Drawn={theme,heads:new Map()};
 drawnLines.set(model,drawn);
 return drawn;
}
/** The step clock shares the word's alert tone; the divider keeps total time separately. */
export function renderRunStatus(model:RunLine,theme:LineTheme,withTokens=true,compact=false):string {
 const drawn=drawnFor(model,theme);
 let head=drawn.heads.get(compact);
 if(head===undefined){head=runHead(model,theme,compact);drawn.heads.set(compact,head);}
 drawn.clock??=runPainter(model,theme)(formatElapsed(model.phaseMs));
 const tokens=Math.round(model.tokens);
 const direction=model.phase==="api"?"↑":withTokens && model.tokens>0 && ["think","text","tool"].includes(model.phase)?`↓ ${count.format(tokens)} ${tokens===1?"token":"tokens"}`:undefined;
 const detail=model.verb && !compact?phaseParts(model):[];
 return joinRuns(head+(detail.length?theme.fg("dim"," "+detail.join(SEP)):"")+" "+drawn.clock+(direction?theme.fg("dim"," "+direction):""));
}
export interface StreamRate { readonly at: number; readonly chars: number; readonly rate: number; readonly waveMs: number }
/** The wave's speed for a token rate: most of the way at a usual rate, and never past the loop's own tempo, where it would seem to turn back. */
const flow = (tokensPerSecond: number): number => 1-Math.exp(-2*Math.max(0,tokensPerSecond)/WAVE_TOKENS_PER_SECOND);
/** After a freeze the wave goes on by a beat at most, so it never lands on the far side of its loop. */
export function streamRate(previous: StreamRate, at: number, chars: number): StreamRate {
 const elapsed=Math.max(0,at-previous.at);
 if(!elapsed)return previous;
 const target=Math.max(0,chars-previous.chars)/CHARS_PER_TOKEN*1000/elapsed;
 const rate=previous.rate+(target-previous.rate)*(1-Math.exp(-elapsed/RATE_SMOOTH_MS));
 return {at,chars,rate,waveMs:previous.waveMs+Math.min(elapsed,BEAT_MS)*flow((previous.rate+rate)/2)};
}
export function renderPiWave(elapsedMs: number, theme: LineTheme, width = SPINNER_SLOT_WIDTH): string {
 const frame=piWave(elapsedMs);
 if(frame.ended)return "";
 const cells=frame.cells.map(cell=>{
  const base=theme.colors?.background ?? theme.colors?.dim,accent=theme.colors?.accent,text=theme.colors?.text;
  if(theme.style&&base&&accent){
   const fade=mixColors(base,accent,cell.level);
   return theme.style(cell.glyph,{fg:text?mixColors(fade,text,.55*cell.crest):fade});
  }
  return theme.fg(cell.level<.5?"dim":"accent",cell.glyph);
 }).join("");
 const left=Math.max(0,Math.floor((SPINNER_SLOT_WIDTH-3)/2));
 return truncateToWidth(" ".repeat(left)+cells+" ".repeat(Math.max(0,SPINNER_SLOT_WIDTH-3-left)),width,"");
}
export interface EndLine {
 readonly past?: string; readonly elapsedMs: number; readonly doneAt: string; readonly stopped?: boolean;
 /** The prompt's average output tokens per second, when a request completed. */
 readonly tps?: number;
}
export const END_ENTRY = "pi-extras.run-end";
export function parseEndLine(value: unknown): EndLine | undefined {
 if(!value || typeof value!=="object")return undefined;
 const model=value as EndLine;
 if(!((model.past===undefined || valid(model.past)) && valid(model.doneAt) && Number.isFinite(model.elapsedMs) && model.elapsedMs>=0 && (model.stopped===undefined || typeof model.stopped==="boolean"))) return undefined;
 // An end line saved before TPS existed, or with a bad rate, still shows the rest.
 const tps=typeof model.tps==="number" && Number.isFinite(model.tps) && model.tps>0 ? model.tps : undefined;
 return {...(model.past!==undefined?{past:model.past}:{}),elapsedMs:model.elapsedMs,doneAt:model.doneAt,...(model.stopped?{stopped:true}:{}),...(tps!==undefined?{tps}:{})};
}
/** Whole seconds under a minute, then minutes and up (`2m04s`), as the fold lines read. */
const runTime = (ms: number): string => ms < 60_000 ? seconds(ms) : minutesAndUp(Math.floor(ms/1000));
export function renderEndLine(model: EndLine,width:number,theme:LineTheme): string {
 const head=model.stopped ? `Stopped after ${runTime(model.elapsedMs)}` : `${model.past ?? "Worked"} for ${runTime(model.elapsedMs)}`;
 // The average goes last, so a narrow row drops it before the time it was done.
 const parts=[head,...(model.stopped?[]:[`done ${model.doneAt}`]),...(model.tps?[`avg TPS ${model.tps.toFixed(1)}`]:[])];
 const room=Math.max(0,width-visibleWidth(END_GLYPH)-1);
 // Under two columns of room only the glyph shows: a lone "…" or space says nothing.
 if(room<2) return truncateToWidth(theme.fg("accent",END_GLYPH),Math.max(0,width),"");
 // Whole parts only: a number cut short ("avg TPS 816.") reads as a wrong number.
 let shown=parts.length;
 while(shown>1 && visibleWidth(parts.slice(0,shown).join(SEP))>room) shown--;
 const text=truncateToWidth(parts.slice(0,shown).join(SEP),room,"…");
 return truncateToWidth(theme.fg("accent",END_GLYPH)+" "+theme.fg("dim",text),Math.max(0,width),"");
}
