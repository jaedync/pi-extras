import assert from "node:assert/strict";
import test from "node:test";
import { colorToHex, mixColors, rgbColor, stripTerminalSequences, visibleWidth, type Color } from "@earendil-works/pi-tui";
import { DEFAULT_VERBS, parseVerbs, pickVerb, renderRunStatus, runAnimation, streamRate, renderEndLine, parseEndLine, smoothTokens, sweepAt, thinkingLabel, type RunLine, blend } from "../lib/cc-phase.ts";
import { renderStatusDivider } from "../lib/status-divider.ts";
import { END_GLYPH, HERO_ANIMATION, MODE_SPINNERS, SPINNER_FRAMES, SPINNER_CYCLE_MS, spinnerGlyph } from "../lib/band/glyph.ts";
const theme = { fg: (_key: string, text: string) => text };
const base = { verb: DEFAULT_VERBS[0]!, phase: "text" as const, elapsedMs: 0, phaseMs: 0, tokens: 0, clockMs: 0, reduced: false };
const divider=(model:RunLine,width:number)=>renderStatusDivider({status:renderRunStatus(model,theme),withoutTokens:renderRunStatus(model,theme,false),elapsedMs:model.elapsedMs},width,{border:text=>text,total:text=>text});
test("all mode picks keep the verb at the same terminal column",()=>{
 for(const phase of ["prep","api","first_token","think","text","tool","run"] as const){
  const line=stripTerminalSequences(renderRunStatus({...base,phase,reduced:true},theme));
  assert.equal(visibleWidth(line.slice(0,line.indexOf("Proofing"))),4);
 }
});
test("blocking peer waits alone select Twin, and stream-rate smoothing decays without rewinding",()=>{
 assert.equal(runAnimation({...base,phase:"run",tools:["subagent"],waitingOnPeers:true}),MODE_SPINNERS.peer);
 assert.equal(runAnimation({...base,phase:"run",tools:["subagent"],waitingOnPeers:false}),MODE_SPINNERS.run);
 let rate=streamRate({at:0,chars:0,rate:0,waveMs:0},1000,136);
 assert.ok(rate.rate>0);const initial=rate;
 for(let at=1200;at<=8000;at+=200)rate=streamRate(rate,at,136);
 assert.ok(rate.rate<.001);assert.ok(rate.waveMs>=initial.waveMs);
});
test("verbs validate overrides, keep paired past tenses and pick once", () => {
 assert.equal(DEFAULT_VERBS.length, 30);
 assert.deepEqual(parseVerbs(["Mixing|Mixed", {present: "Baking", past: "Baked"}, "bad", {present: "\x1b[31m", past: "x"}]), [{present:"Mixing",past:"Mixed"},{present:"Baking",past:"Baked"}]);
 assert.deepEqual(parseVerbs([]), []);
 assert.equal(pickVerb(DEFAULT_VERBS, () => 0), DEFAULT_VERBS[0]);
});
test("thinking progression preserves the four duration stages", () => {
 assert.deepEqual([0,10000,20000,30000,45000].map(thinkingLabel), ["thinking","still thinking","thinking more","thinking some more","deep in thought"]);
});
test("glyph timing, sweep direction, token easing and reduced motion", () => {
 assert.equal(spinnerGlyph(0), SPINNER_FRAMES[0]);
 assert.equal(spinnerGlyph(SPINNER_CYCLE_MS), SPINNER_FRAMES[0]);
 assert.equal(spinnerGlyph(500,true), SPINNER_FRAMES[HERO_ANIMATION.still??0]);
 assert.equal(sweepAt(10,0,true), -3);
 assert.equal(sweepAt(10,60,true), -2);
 assert.equal(sweepAt(10,240,false), 12);
 assert.equal(smoothTokens(0,100,50),13);
 assert.equal(smoothTokens(99,100,50),100);
});
test("custom verbs preserve graphemes and model tool names cannot inject terminal controls",()=>{
 const segments:string[]=[];
 renderRunStatus({...base,verb:{present:"👩‍💻🇺🇸",past:"Done"}},{...theme,colors:{accent:rgbColor(1,2,3)},style:(text)=>{segments.push(text);return text;}});
 for(let clockMs=0;clockMs<3000;clockMs+=60)renderRunStatus({...base,clockMs,verb:{present:"👩‍💻🇺🇸",past:"Done"}},{...theme,colors:{accent:rgbColor(1,2,3),text:rgbColor(9,9,9)},style:(text)=>{segments.push(text);return text;}});
 const words=segments.filter(text=>/[^ …⠀-⣿0-9:.]/u.test(text));
 assert.ok(words.length>50&&words.every(text=>["👩‍💻","🇺🇸","👩‍💻🇺🇸"].includes(text.replace("…",""))),"light changes between letters, never inside one");
 for(const phase of ["tool","run"] as const){
  const line=stripTerminalSequences(divider({...base,phase,pendingTool:"\x1b[2Jbad\nname",tools:["\x1b]0;bad\x07shell\nname"]},40));
  assert.ok(!/[\x00-\x1f\x7f]/.test(line));assert.ok(visibleWidth(line)<=40);
 }
});

test("theme colors blend during thinking and stalls, tool words pulse, reduced motion is steady", () => {
 const colors={accent:rgbColor(80,100,180),warning:rgbColor(200,140,30),error:rgbColor(200,40,40),text:rgbColor(240,240,240)};
 let styles:Array<{fg?:Color;bold?:boolean}>=[];
 const painted={...theme,colors,style:(text:string,style:{fg?:Color;bold?:boolean})=>{styles.push(style);return text;}};
 const draw=(over:Partial<RunLine>)=>{styles=[];renderRunStatus({...base,...over},painted);return styles;};
 assert.equal(draw({phase:"think",phaseMs:20000})[0]?.bold,true);
 assert.equal(colorToHex(draw({phase:"think",phaseMs:20000})[0]!.fg!),colorToHex(colors.warning));
 assert.notEqual(colorToHex(draw({phase:"think",phaseMs:15000})[0]!.fg!),colorToHex(colors.warning));
 assert.equal(colorToHex(draw({phase:"text",idleTokenMs:20000})[0]!.fg!),colorToHex(colors.error));
 assert.equal(colorToHex(draw({phase:"think",phaseMs:15000,reduced:true})[0]!.fg!),colorToHex(colors.accent));
 const pulses=[0,250,500].map(clockMs=>colorToHex(draw({phase:"run",clockMs})[0]!.fg!));
 assert.equal(new Set(pulses).size,3,"the pulse blends, rather than flashing between two colors");
});
test("a status line that yields its motion drops its spinner and the space it took, and its word does not shimmer", () => {
 const colors={accent:rgbColor(80,100,180),text:rgbColor(240,240,240)};
 let styles:string[]=[];
 const painted={...theme,colors,style:(text:string,style:{fg?:Color})=>{styles.push(colorToHex(style.fg!));return text;}};
 const word=(over:Partial<RunLine>)=>{styles=[];const line=stripTerminalSequences(renderRunStatus({...base,verb:undefined,phase:"think",...over},painted));return {line,styles};};
 const moving=word({clockMs:1000});
 const still=word({clockMs:1000,yields:true});
 assert.match(moving.line,/^\S{3} Thinking… /);
 assert.match(still.line,/^Thinking… /,"the word starts the line: no slot left blank");
 assert.equal(new Set(still.styles).size,1,"every letter in the accent: no sweep");
 assert.ok(new Set(moving.styles).size>1,"without it, the sweep lights some letters");
});
test("untrusted restored end metadata cannot inject controls or invalid timing", () => {
 assert.equal(parseEndLine(null),undefined);
 assert.equal(parseEndLine({past:"\x1b[2J",elapsedMs:1,doneAt:"7 PM"}),undefined);
 assert.equal(parseEndLine({past:"Done",elapsedMs:-1,doneAt:"7 PM"}),undefined);
 assert.deepEqual(parseEndLine({past:"Done",elapsedMs:1000,doneAt:"7 PM"}),{past:"Done",elapsedMs:1000,doneAt:"7 PM"});
});
test("cancelled runs say stopped rather than claiming completion",()=>{
 assert.equal(renderEndLine({past:"Proofed",elapsedMs:9200,doneAt:"7:43 PM",stopped:true},100,theme),`${END_GLYPH} Stopped after 9s`);
});
test("new spinner and end rows fit every width, including Unicode verbs", () => {
 for (let width=0;width<120;width++) {
  for(const reduced of [false,true]) {
   const line=divider({...base, verb:{present:"揉むππ",past:"揉んだ"},phase:"think",phaseMs:23000,elapsedMs:32000,tokens:789,reduced},width);
   assert.ok(visibleWidth(line)<=width, `${width}: ${line}`);
  }
  assert.ok(visibleWidth(renderEndLine({past:"Squared the circle",elapsedMs:18000,doneAt:"7:43 PM"},width,theme))<=width);
 }
 assert.equal(stripTerminalSequences(renderEndLine({past:"Proofed",elapsedMs:18000,doneAt:"7:43 PM"},80,theme)), `${END_GLYPH} Proofed for 18s, done 7:43 PM`);
});
test("a narrow end row drops whole parts, and cuts only the first part, with an ellipsis", () => {
 const model={past:"Worked",elapsedMs:6000,doneAt:"8:09 PM",tps:816.6};
 const parts=["Worked for 6s","done 8:09 PM","avg TPS 816.6"];
 const whole=new Set([1,2,3].map((n)=>`${END_GLYPH} ${parts.slice(0,n).join(", ")}`));
 for (let width=0;width<=60;width++) {
  const line=stripTerminalSequences(renderEndLine(model,width,theme));
  assert.ok(visibleWidth(line)<=width, `${width}: ${line}`);
  if (width<=3) { assert.equal(line, END_GLYPH.slice(0, width), `${width}: only the glyph`); continue; }
  assert.ok(whole.has(line) || (line.endsWith("…") && line.length > END_GLYPH.length + 2), `${width}: "${line}" ends inside a part with no mark`);
 }
 assert.equal(stripTerminalSequences(renderEndLine(model,43,theme)), `${END_GLYPH} Worked for 6s, done 8:09 PM`, "the phone width drops the average whole");
});
test("the end line says only how long the run took and when it finished", () => {
 const saved={past:"Proofed",elapsedMs:18000,doneAt:"7:43 PM",tools:5,tokens:1620,sent:2_000_000,cost:0.3};
 assert.deepEqual(parseEndLine(saved),{past:"Proofed",elapsedMs:18000,doneAt:"7:43 PM"}, "totals that 0.22 saved are dropped");
 assert.equal(stripTerminalSequences(renderEndLine(saved,100,theme)), `${END_GLYPH} Proofed for 18s, done 7:43 PM`);
});
test("a run of a minute or more reads in minutes", () => {
 assert.equal(stripTerminalSequences(renderEndLine({elapsedMs:59_900,doneAt:"4:13 PM"},100,theme)), `${END_GLYPH} Worked for 59s, done 4:13 PM`);
 assert.equal(stripTerminalSequences(renderEndLine({elapsedMs:124_900,doneAt:"4:13 PM"},100,theme)), `${END_GLYPH} Worked for 2m04s, done 4:13 PM`);
 assert.equal(stripTerminalSequences(renderEndLine({elapsedMs:3_720_000,doneAt:"4:13 PM",stopped:true},100,theme)), `${END_GLYPH} Stopped after 1h02m`);
});
test("the end line is dim after its glyph", () => {
 const keys: string[] = [];
 const spy = { ...theme, fg: (key: string, text: string) => { keys.push(key); return text; } } as typeof theme;
 renderEndLine({elapsedMs:1000,doneAt:"7 PM"},80,spy);
 assert.deepEqual(keys, ["accent", "dim"]);
});
test("the end line adds the prompt's average TPS last, so a narrow row drops it first",()=>{
 const line=(model:Parameters<typeof renderEndLine>[0])=>stripTerminalSequences(renderEndLine(model,80,theme));
 assert.equal(line({past:"Proofed",elapsedMs:18000,doneAt:"7:43 PM",tps:98.14}),`${END_GLYPH} Proofed for 18s, done 7:43 PM, avg TPS 98.1`);
 assert.equal(line({past:"Proofed",elapsedMs:9200,doneAt:"7:43 PM",stopped:true,tps:98.14}),`${END_GLYPH} Stopped after 9s, avg TPS 98.1`);
 assert.equal(stripTerminalSequences(renderEndLine({past:"Proofed",elapsedMs:18000,doneAt:"7:43 PM",tps:98.14},31,theme)),`${END_GLYPH} Proofed for 18s, done 7:43 PM`);
 assert.deepEqual(parseEndLine({past:"Done",elapsedMs:1000,doneAt:"7 PM",tps:98.14}),{past:"Done",elapsedMs:1000,doneAt:"7 PM",tps:98.14});
 for(const tps of [0,-1,null,"9"])assert.deepEqual(parseEndLine({past:"Done",elapsedMs:1000,doneAt:"7 PM",tps}),{past:"Done",elapsedMs:1000,doneAt:"7 PM"});
});
test("a started call with no arguments yet is held by the provider: it turns red only after two minutes",()=>{
 const colors={accent:rgbColor(80,100,180),warning:rgbColor(200,140,30),error:rgbColor(200,40,40),text:rgbColor(240,240,240)};
 let styles:Array<{fg?:Color;bold?:boolean}>=[];
 const painted={...theme,colors,style:(text:string,style:{fg?:Color;bold?:boolean})=>{styles.push(style);return text;}};
 const hex=(over:Partial<RunLine>)=>{styles=[];renderRunStatus({...base,phase:"tool",reduced:true,...over},painted);return colorToHex(styles[0]!.fg!);};
 assert.equal(hex({idleTokenMs:30000,heldCall:true}),colorToHex(colors.accent),"held for 30 s is calm");
 assert.equal(hex({idleTokenMs:130000,heldCall:true}),colorToHex(colors.error),"held for over two minutes is a stall");
 assert.equal(hex({idleTokenMs:20000}),colorToHex(colors.error),"arguments that stop for 10 s still read as a stall");
});

test("blend works out each mix once: a repeat is the same color, the ends are exact, and steps are at most 1/256 apart", () => {
 const from=rgbColor(80,100,180), to=rgbColor(200,140,30);
 assert.equal(blend(from,to,0.3),blend(from,to,0.3),"the same object, not a new mix");
 assert.equal(colorToHex(blend(from,to,0)),colorToHex(from));
 assert.equal(colorToHex(blend(from,to,1)),colorToHex(to));
 assert.equal(colorToHex(blend(from,to,7)),colorToHex(to),"amounts past the ends are clamped");
 assert.equal(colorToHex(blend(from,to,0.5)),colorToHex(mixColors(from,to,0.5)));
 assert.equal(blend(from,to,0.5),blend(from,to,0.5+1/1024),"amounts inside one step share a mix");
});

test("the run line calls the theme's style as a method, as Pi's Theme needs its own fields", () => {
 const colors={accent:rgbColor(80,100,180),text:rgbColor(240,240,240)};
 const owner={mode:"truecolor",colors,fg:theme.fg,style(this:{mode?:string},text:string){if(this?.mode!=="truecolor")throw new TypeError("style lost its theme");return text;}};
 assert.doesNotThrow(()=>renderRunStatus({...base,phase:"think",clockMs:500},owner));
});
