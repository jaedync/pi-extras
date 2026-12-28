import { visibleWidth } from "@earendil-works/pi-tui";
import { stepped } from "./cells.ts";

export const REDUCED_FRAME = "●";
export const REST_GLYPH = "●";
export const END_GLYPH = "π";
export const BULLET_GLYPH = "●";
export const THOUGHT_GLYPH = "∴";
/** In front of what the user wrote, in the transcript and in the editor. */
export const PROMPT_GLYPH = "❯";
export const SUCCESS_GLYPH = "✓";
export const FAILURE_GLYPH = "✗";
export const STOPPED_GLYPH = "■";
export interface GlyphAnimation {
	readonly frames: readonly string[];
	readonly durationsMs: readonly number[];
	readonly pingPong?: boolean;
	readonly still?: number;
	readonly kind?: "frames" | "rate" | "fraction";
}
export interface GlyphContext { readonly reduced?: boolean; readonly rateElapsedMs?: number; readonly fraction?: number }
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const BITS = [[1,8],[2,16],[4,32],[64,128]];
type Point = readonly [number, number];
function braille(points: readonly Point[]): string {
	const cells = [0,0,0];
	for (const [px,py] of points) {
		const x=Math.round(px),y=Math.round(py);
		if (x >= 0 && x < 6 && y >= 0 && y < 4) cells[x >> 1]! |= BITS[y]![x & 1]!;
	}
	return cells.map(bits => String.fromCharCode(0x2800 + bits)).join("");
}

/*
 * One tempo for everything that moves. A beat is the slowest cadence of the clock (clock.ts), and every loop
 * lasts whole beats, so each cadence shows drawings that the smooth one has too. A loop with a direction lasts
 * at least a bar and never looks the same halfway: until 960 ms are lost, the shortest way from one drawing to
 * the next is still forward. The liveliness comes from parts that move at different rates, not from speed.
 */
export const BEAT_MS = 480;
export const BAR_MS = 4 * BEAT_MS;
const FRAME = 60;
const TAU = 2 * Math.PI;
/** Slow at both ends: how everything that starts and stops here moves. */
const ease = (u: number) => .5 - .5 * Math.cos(Math.PI * Math.max(0, Math.min(1, u)));
const between = (u: number, from: number, to: number) => (u - from) / (to - from);
const animation = (frames: readonly string[], ms: number, still = 0, kind: GlyphAnimation["kind"] = "frames"): GlyphAnimation => ({frames,durationsMs:frames.map(()=>ms),still,kind});
/** A loop drawn from its phase, 0 to 1, on a 6 by 4 canvas of dots. */
const loop = (ms: number, draw: (phase: number) => readonly Point[], stillAt: number, options: { readonly step?: number; readonly kind?: GlyphAnimation["kind"] } = {}): GlyphAnimation => {
	const step=options.step??FRAME,count=ms/step;
	return animation(range(count).map(i=>braille(draw(i/count))),step,Math.round(stillAt*count)%count,options.kind);
};
/** The canvas's rim, clockwise from the top left. */
const RIM: readonly Point[] = [[1,0],[2,0],[3,0],[4,0],[5,1],[5,2],[4,3],[3,3],[2,3],[1,3],[0,2],[0,1]];
/** The four dots in the middle, clockwise. */
const CORE: readonly Point[] = [[2,1],[3,1],[3,2],[2,2]];
const at = (path: readonly Point[], index: number): Point => path[((Math.floor(index)%path.length)+path.length)%path.length]!;
/** A body on the rim: `length` dots behind its head. */
const arc = (head: number, length: number): Point[] => range(Math.round(length)).map(k=>at(RIM,head-k));

/** Getting ready: four motes drift in from the corners, one after the other, settle, and let go. */
export const GATHER = loop(BAR_MS,p=>([[0,0,2,1],[5,0,3,1],[5,3,3,2],[0,3,2,2]] as const).map(([x,y,cx,cy],k)=>{
	const u=(p-k*.055+1)%1,near=u<.42?ease(u/.42):u<.7?1:1-ease(between(u,.7,1));
	return [x+(cx-x)*near,y+(cy-y)*near] as Point;
}),.55);
/** Sending: a packet leaves the near post along the top, and its answer comes back below. */
export const HANDSHAKE = loop(BAR_MS,p=>{
	const out=ease(between(p,.02,.42))*5,back=5-ease(between(p,.52,.92))*5,going=p<.5;
	const packet:Point[]=going?[[out,0],[out-1,0]]:[[back,3],[back+1,3]];
	// The post that a packet reaches swells for a moment.
	const met:Point[]=p>.4&&p<.52?[[4,1],[4,2]]:p>.9||p<.02?[[1,1],[1,2]]:[];
	return [[0,1],[0,2],[5,1],[5,2],...packet,...met];
},.22);
/** The first word is due: rings leave a core that stays lit, quick at first, then slower. */
export const SONAR = loop(BAR_MS,p=>{
	const ring=(age:number)=>{const r=3.4*Math.sqrt(age);return age<=0||age>=1?[]:range(6).flatMap(x=>range(4).filter(y=>Math.abs(Math.hypot(x-2.5,(y-1.5)*1.15)-r)<.5).map(y=>[x,y] as Point));};
	const beat=p<.12||p>.94;
	return [...(beat?CORE:[at(CORE,0),at(CORE,2)]),...ring(between(p,.06,.72))];
},.3);
/** A slow answer: a swell that rises in the time of a breath and takes longer to sink. */
export const BREATH = loop(2*BAR_MS,p=>{
	const u=p<.4?ease(p/.4):p<.5?1:1-ease(between(p,.5,.95));
	return range(6).flatMap(x=>range(1+Math.round(3*u*Math.exp(-(((x-2.5)/2.1)**2)))).map(h=>[x,3-h] as Point));
},.25,{step:2*FRAME});
/** No sign of life: a flat line, and now and then a double beat to say that Pi still listens. */
export const HEARTBEAT = loop(2*BAR_MS,p=>{
	const lift=(from:number,high:number)=>{const u=between(p,from,from+.125);return u<=0||u>=1?0:high*Math.sin(Math.PI*u);};
	const up=lift(.03,2.4)+lift(.2,1.4);
	return range(6).flatMap(x=>{const y=2-Math.round(x===2||x===3?up:x===1||x===4?up*.45:0);return range(3-y).map(k=>[x,y+k] as Point);});
},.8,{step:2*FRAME});
/** Thought: two strands in a braid. The one in front is whole; the other one goes behind it and is lost there for a while. */
export const HELIX = loop(BAR_MS,p=>range(6).flatMap(x=>{
	const turn=x*.95-TAU*p-.3*Math.sin(TAU*p),wide=1.5+.12*Math.sin(2*TAU*p);
	const front:Point=[x,Math.max(0,Math.min(3,1.5+wide*Math.sin(turn)))],back:Point=[x,Math.max(0,Math.min(3,1.5-wide*Math.sin(turn)))];
	return Math.cos(turn)>.35?[front]:[front,back];
}),0);
/** Words that flow: water as fast as the tokens come, steep in front and long behind. */
export const WAVE = loop(BAR_MS,p=>range(6).flatMap(x=>{
	const turn=x*.95-TAU*p,y=1.45+1.25*Math.sin(turn+.45*Math.sin(turn))+.25*Math.sin(2*TAU*p);
	return Math.cos(turn)>.1?[[x,y],[x,y+1]] as Point[]:[[x,y]] as Point[];
}),0,{kind:"rate"});
/** A call taking shape: a head that sweeps the field, rests at each edge, and leaves a thinning wake. */
export const SCANNER = loop(BAR_MS,p=>{
	const right=p<.5,u=ease(right?between(p,.02,.46):between(p,.52,.96)),x=Math.round(right?u*5:5-u*5),behind=right?-1:1;
	const moving=u>.03&&u<.97;
	return range(4).flatMap((y):Point[]=>{
		const near:Point[]=y%2===(right?1:0)?[[x+behind,y]]:[],far:Point[]=moving&&y===(right?1:2)?[[x+2*behind,y]]:[];
		return [[x,y],...near,...far];
	});
},.2);
/** Work: a comet laps the rim while the core turns the other way, a quarter for each beat, like two gears. */
export const GEARS = loop(BAR_MS,p=>{const head=12*p;return [...arc(head,head%1<.5?4:3),at(CORE,-4*p-.001),at(CORE,-4*p+.999)];},0);
/** Anything else: the comet alone, its tail longer and shorter as it goes. */
export const COMET = loop(BAR_MS,p=>arc(12*p,3+1.4*Math.sin(TAU*p)+(12*p%1<.5?.5:0)),0);
/** A wait on another agent: a large body and a small one on one orbit, that near each other and part again. */
export const TWIN_ORBIT = loop(BAR_MS,p=>[...arc(12*p,3),...arc(12*p+6+1.6*Math.sin(TAU*p),1)],0);
/** Compaction: two walls bow in on the core between them, their ends last, until only it is left, then make room again. */
export const PRESS = loop(BAR_MS,p=>{
	const wall=(y:number)=>{const u=(p-(y%3?0:.07)+1)%1;return Math.round(2*(u<.45?ease(u/.45)**1.4:u<.68?1:1-ease(between(u,.68,.95))));};
	return [...CORE,...range(4).filter(y=>y%3||p<=.54||p>=.68).flatMap(y=>[[wall(y),y],[5-wall(y),y]] as Point[])];
},.1);
/** A retry's wait: 24 grains that run out, one for each part of the delay. */
export const DRAIN: GlyphAnimation = {frames:range(25).map(t=>braille(range(24-t).map(i=>[Math.floor(i/4),3-i%4]))),durationsMs:range(25).map(t=>t<24?120:2*BEAT_MS),still:0,kind:"fraction"};
/** A branch's summary: two paths run in from the left and join as one. */
export const CONFLUENCE = loop(BAR_MS,p=>{
	const upper:Point[]=[[0,0],[1,0],[2,0],[3,1],[4,1],[5,1]],lower:Point[]=[[0,3],[1,3],[2,3],[3,2],[4,2],[5,2]];
	const seen=(path:readonly Point[],lag:number)=>{const head=ease(between(p,lag,lag+.42))*7-1,tail=ease(between(p,lag+.5,lag+.86))*6;return path.filter((_,x)=>x<=head&&x>=tail);};
	const lit=[...seen(upper,0),...seen(lower,.1)];
	return lit.length?lit:[[0,0]];
},.5);
export const FALLBACK_ANIMATION = COMET;
export type SpinnerMode = "prep"|"api"|"first_token"|"slow_api"|"stalled"|"think"|"text"|"tool"|"run"|"peer"|"compaction"|"retry"|"branchSummary"|"fallback";
export const MODE_SPINNERS: Readonly<Record<SpinnerMode,GlyphAnimation>> = {
	prep:GATHER,api:HANDSHAKE,first_token:SONAR,slow_api:BREATH,stalled:HEARTBEAT,think:HELIX,text:WAVE,tool:SCANNER,run:GEARS,peer:TWIN_ORBIT,
	compaction:PRESS,retry:DRAIN,branchSummary:CONFLUENCE,fallback:FALLBACK_ANIMATION,
};
export const WAVE_TOKENS_PER_SECOND = 34;
export const HERO_ANIMATION = SONAR;
/** A call being written: a pen tip that runs down one column and up the next, and rests at each turn. */
export const PEN_FRAMES: readonly string[] = [..."⡀⠄⠂⠁⠈⠐⠠⢀⢀⠠⠐⠈⠁⠂⠄⡀"];
export const PEN_FRAME_MS = 60;
/** While a call's arguments wait, its pen moves this many times slower. */
export const PEN_HELD_SLOWER = 4;
export const penGlyph = (elapsedMs: number, flowing: boolean): string =>
	PEN_FRAMES.at(Math.floor(elapsedMs / (PEN_FRAME_MS * (flowing ? 1 : PEN_HELD_SLOWER))) % PEN_FRAMES.length)!;

export const SPINNER_FRAMES = SONAR.frames;
export const SPINNER_FRAME_MS = SONAR.durationsMs;
export const SPINNER_PING_PONG = false;
export const COMPACTION_ANIMATION = PRESS;
export const RETRY_ANIMATION = DRAIN;
export const BRANCH_SUMMARY_ANIMATION = CONFLUENCE;
export const STATUS_ANIMATION = COMET;
/** One cell, eight dots, clockwise: the small form of the comet. Its head steps on, then its tail follows. */
const RING = [0x01,0x08,0x10,0x20,0x80,0x40,0x04,0x02];
const inch = (length: number): string[] => range(16).map(i=>String.fromCharCode(0x2800+range(length+(i%2)).reduce((bits,k)=>bits|RING[(Math.floor((i+1)/2)-k+8)%8]!,0)));
export const JOB_ANIMATION = animation(inch(3),120);
export const JOB_STOPPING_ANIMATION = animation([..."◐◓◑◒"],BEAT_MS);
export const TOOL_ORBIT_ANIMATION = animation(inch(1),120);
export const TOOL_TIMEOUT_FRAMES = ["○","◔","◑","◕","●"] as const;
/** Steps of light in a breathing dot. */
const BREATH_STEPS = 12;
export type ToolIndicatorMode = "blink"|"breath"|"timeout"|"orbit"|"still";
export const TOOL_KINDS = {shell:"timeout",peer:"orbit",web:"breath",other:"still"} as const;
export const TOOL_NAMES = {
 shell:["bash","shell","shell_job"],peer:["subagent","message","agent_request","agent_send"],
 web:["web_search","kagi_search","fetch_content","fetch","web_fetch","search"],
} as const;
const named = (name:string,names:readonly string[]) => names.some(key=>name===key||name.endsWith("."+key)||name.endsWith("__"+key));
export const isPeerTool = (name: string): boolean => named(name,TOOL_NAMES.peer);
export function isBlockingPeer(name: string, args: unknown): boolean {
 const options=args && typeof args==="object" ? args as {wait?:unknown;expectReply?:unknown} : undefined;
 return named(name,["agent_request"]) || isPeerTool(name) && (options?.wait===true || options?.expectReply===true);
}

interface Compiled {
	readonly frames: readonly string[]; readonly ends: readonly number[]; readonly cycle: number; readonly width: number;
	/** What each frame lasts, when all last as long. */
	readonly step?: number;
	/** Frames centred in a slot, by its width. */
	readonly slots: Map<number, ReadonlyMap<string, string>>;
}
const compiled = new WeakMap<GlyphAnimation,Compiled>();
function compile(value: GlyphAnimation): Compiled {
	const kept=compiled.get(value);if(kept)return kept;
	const {frames,durationsMs,pingPong}=value;
	if(!frames.length||frames.length!==durationsMs.length||durationsMs.some(ms=>!Number.isFinite(ms)||ms<=0))throw new RangeError("Each glyph frame needs one positive finite duration");
	const width=visibleWidth(frames[0]!);
	if(width>6||frames.some(frame=>visibleWidth(frame)!==width))throw new RangeError("Glyph frames must have equal cell width, between zero and six");
	const indices=range(frames.length),path=pingPong?[...indices,...indices.slice(1,-1).reverse()]:indices;
	let cycle=0;const ends=path.map(i=>(cycle+=durationsMs[i]!));
	const step=durationsMs.every(ms=>ms===durationsMs[0])?durationsMs[0]!:undefined;
	const result:Compiled={frames:path.map(i=>frames[i]!),ends,cycle,width,...(step!==undefined?{step}:{}),slots:new Map()};compiled.set(value,result);return result;
}
export function glyphAt(value: GlyphAnimation, ms: number, context: GlyphContext = {}): string {
	const {frames,ends,cycle,step}=compile(value);
	if(value.kind==="fraction"&&context.fraction!==undefined&&Number.isFinite(context.fraction))return value.frames[Math.round(Math.max(0,Math.min(1,context.fraction))*(value.frames.length-1))]!;
	if(context.reduced)return value.frames[value.still??0]??value.frames[0]!;
	const clock=value.kind==="rate"?context.rateElapsedMs??0:ms;
	// Motion time starts below zero for what began after a stall; a loop has a drawing there too.
	const at=(((Number.isFinite(clock)?clock:0)%cycle)+cycle)%cycle;
	return frames[step!==undefined?Math.floor(at/step):ends.findIndex(end=>at<end)]!;
}
export const animationCycle = (value: GlyphAnimation): number => compile(value).cycle;
export const animationFrameMs = (value: GlyphAnimation): number => compile(value).cycle/compile(value).frames.length;
export const SPINNER_CYCLE_MS = animationCycle(HERO_ANIMATION);
export const SPINNER_SLOT_WIDTH = Math.max(...Object.values(MODE_SPINNERS).map(value=>compile(value).width));
export function slotGlyph(value: GlyphAnimation, ms: number, context: GlyphContext = {}, slot = SPINNER_SLOT_WIDTH): string {
	const {slots,width}=compile(value);
	let placed=slots.get(slot);
	if(!placed){
		const pad=Math.max(0,slot-width),left=Math.floor(pad/2);
		placed=new Map(value.frames.map(frame=>[frame," ".repeat(left)+frame+" ".repeat(pad-left)]));slots.set(slot,placed);
	}
	const frame=glyphAt(value,ms,context);
	return placed.get(frame)??frame;
}
export function spinnerGlyph(ms: number, reduced = false): string {return slotGlyph(HERO_ANIMATION,ms,{reduced});}
export function spinnerCadence(value: GlyphAnimation, reduced: boolean, _tokensPerSecond = 0, fraction = false): number {
	if(reduced&&!fraction)return 1000;
	// Rate changes advance the wave's phase, not its timer. everyFrame puts it on the frame grid.
	return Math.min(200,...value.durationsMs);
}
export function toolIndicator(elapsedMs: number, timeoutFraction?: number, mode: ToolIndicatorMode = "still"): {glyph:string;blend:number} {
	const ms=Number.isFinite(elapsedMs)?elapsedMs:0,fraction=Math.max(0,Math.min(1,timeoutFraction??0));
	const result=mode==="blink"?{glyph:Math.floor(ms/BEAT_MS)%2?" ":BULLET_GLYPH,blend:1}
		:mode==="breath"?{glyph:BULLET_GLYPH,blend:stepped((Math.sin(ms/BAR_MS*TAU)+1)/2,BREATH_STEPS)}
		:mode==="timeout"?{glyph:timeoutFraction===undefined?BULLET_GLYPH:TOOL_TIMEOUT_FRAMES[Math.min(4,Math.floor(fraction*5))]!,blend:1}
		:mode==="orbit"?{glyph:glyphAt(TOOL_ORBIT_ANIMATION,ms),blend:1}:{glyph:BULLET_GLYPH,blend:1};
	if(visibleWidth(result.glyph)!==1)throw new RangeError("A tool indicator must occupy exactly one cell");return result;
}
export const PI_WAVE = { stepMs: 40, rampMs: 120, holdMs: 120 } as const;
export const PI_WAVE_MS = 2 * (5 * PI_WAVE.stepMs + PI_WAVE.rampMs) + PI_WAVE.holdMs;
const PI_DOTS: readonly Point[] = [...range(6).map(x=>[x,0] as const),...range(3).flatMap(y=>[[1,y+1],[4,y+1]] as Point[])];
export function piWave(elapsedMs: number): { cells: readonly {glyph:string;level:number;crest:number}[]; dots: number; ended: boolean } {
 const {stepMs,rampMs,holdMs}=PI_WAVE,outAt=5*stepMs+rampMs+holdMs;
 const clamp=(x:number)=>Math.max(0,Math.min(1,x));
 const at=Math.max(0,Number.isFinite(elapsedMs)?elapsedMs:0);
 const columns=range(6).map(x=>{const u=clamp((at-x*stepMs)/rampMs),v=clamp((at-outAt-x*stepMs)/rampMs);return {level:u*(1-v),crest:at<outAt?Math.sin(Math.PI*u):0};});
 const points=PI_DOTS.filter(([x])=>columns[x]!.level>.08),frame=braille(points);
 const cells=range(3).map(k=>({glyph:frame[k]!,level:(columns[k*2]!.level+columns[k*2+1]!.level)/2,crest:Math.max(columns[k*2]!.crest,columns[k*2+1]!.crest)}));
 return {cells,dots:points.length,ended:at>=PI_WAVE_MS};
}
export function toolKind(name: string, timeoutFraction?: number): ToolIndicatorMode {
	return named(name,TOOL_NAMES.shell)&&timeoutFraction!==undefined?TOOL_KINDS.shell:isPeerTool(name)?TOOL_KINDS.peer:named(name,TOOL_NAMES.web)?TOOL_KINDS.web:TOOL_KINDS.other;
}
