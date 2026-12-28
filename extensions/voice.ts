/**
 * Voice dictation. Hold ctrl+space and speak, or tap it to start and tap again
 * to stop; Esc cancels. The transcript is inserted into the editor, never sent.
 *
 * Speech is transcribed in chunks while you talk by one shared background
 * daemon per user. It loads on first use and exits 15 minutes after the last
 * dictation, or once no Pi session is open. Setup (a private uv, Python,
 * speech wheels and models) runs in the background at the first dictation or
 * `/voice setup`, never at session start, and picks the best backend: MLX on
 * Apple Silicon, otherwise ONNX on the CPU.
 *
 * The indicator is drawn into the editor's top border row while nothing else
 * uses it, and into the bottom border otherwise. `/voice` opens a menu showing the
 * current mic and model; `/voice mic`, `model`, `status`, `setup` and
 * `unload` jump straight to an entry. PI_VOICE=off disables the extension;
 * PI_VOICE_KEY changes the key.
 *
 * Over SSH on a Mac, recording runs as a launchd job in the desktop session,
 * because macOS gives SSH sessions a silent microphone. Allow ffmpeg once on
 * the Mac when prompted.
 */
import { closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { availableParallelism, homedir, totalmem } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { startCapture, type Capture, type CaptureCallbacks } from "../lib/voice/capture.ts";
import { captureRoute, startMacDesktopCapture } from "../lib/voice/desktop-capture.ts";
import { listMics, micChoices, micSummary, readMicSetting, resolveMic, writeMicSetting } from "../lib/voice/mics.ts";
import { alignRows, menuItems, modelChoices, modelSummary, SUBCOMMANDS, tierName, type MenuAction } from "../lib/voice/menu.ts";
import { DaemonClient } from "../lib/voice/client.ts";
import { VoiceController, type DaemonLink } from "../lib/voice/controller.ts";
import {
	blendAnsi,
	overlayVoiceRow,
	renderStatus,
	renderVoiceBorder,
	type IndicatorState,
	type Palette,
} from "../lib/voice/indicator.ts";
import { everyFrame, FRAME_MS } from "../lib/band/clock.ts";
import { TopBorderLink, voiceRow } from "../lib/top-border.ts";
import { EditorSlot } from "../lib/editor-wrapper.ts";
import { isOffline } from "../lib/offline.ts";
import { errorText, operationalError, operationalLine } from "../lib/operational-log.ts";
import { backendOptions, backendSummary, CUDA_NOTE, type HardwareFacts, type TierId } from "../lib/voice/plan.ts";
import {
	floorReady,
	pruneMissingTiers,
	provision,
	provisioningComplete,
	readTiers,
	voiceHome,
	writeTiers,
	type Progress,
	type ProvisionOptions,
	type Tiers,
} from "../lib/voice/provision.ts";

export const DEFAULT_KEY = "ctrl+space";
/** Operational notes in the voice home, beside daemon.log and provision.log. */
const LOG_NAME = "voice.log";

const DISABLED = new Set(["0", "off", "false", "none"]);
const STATUS_KEY = "voice";
/** The meter and the recording dot, on the frames every other animation draws in. */
const METER_FRAME_MS = 2 * FRAME_MS;
const BUSY_POLL_MS = 1000;
/** After an upgrade failed or was skipped, a dictation waits this long before it downloads again; /voice setup does not wait. */
const UPGRADE_RETRY_MS = 24 * 60 * 60 * 1000;
const MAX_LOG_BYTES = 1024 * 1024;
const DAEMON = fileURLToPath(new URL("../lib/voice/daemon/voice_daemon.py", import.meta.url));

export function voiceEnabled(env: NodeJS.ProcessEnv): boolean {
	return !DISABLED.has((env.PI_VOICE ?? "").trim().toLowerCase());
}

function hardwareFacts(): HardwareFacts {
	return { platform: process.platform, arch: process.arch, totalMemBytes: totalmem(), cpus: availableParallelism() };
}

function sleep(ms: number): Promise<void> {
	return new Promise((done) => setTimeout(done, ms));
}

interface ThemeLike {
	fg(color: string, text: string): string;
	getFgAnsi?(color: string): string;
}

function paletteOf(theme: ThemeLike): Palette {
	return {
		accent: (s) => theme.fg("accent", s),
		dim: (s) => theme.fg("dim", s),
		warn: (s) => theme.fg("warning", s),
		error: (s) => theme.fg("error", s),
		muted: (s) => theme.fg("muted", s),
		pulse: (s, amount) => {
			const color = theme.getFgAnsi && blendAnsi(theme.getFgAnsi("error"), theme.getFgAnsi("dim"), amount);
			return color ? `${color}${s}\x1b[39m` : theme.fg("error", s);
		},
	};
}

/** Backends this machine has and could have, one line each. */
function backendLines(tiers: Tiers, facts: HardwareFacts): string[] {
	const lines = backendSummary(facts, tiers);
	if (facts.platform === "linux") lines.push(`  ✗ CUDA (${CUDA_NOTE})`);
	return lines;
}

const SUBCOMMAND_NAMES = new Set<string>(SUBCOMMANDS.map((command) => command.value));

export function progressText(progress: Progress): string {
	return progress.fraction === undefined ? progress.label : `${progress.label} ${Math.round(progress.fraction * 100)}%`;
}

export interface SetupOptions {
	readonly home: string;
	readonly onProgress: (label: string | undefined) => void;
	readonly onFinish: (failure: string | undefined, refused: readonly string[]) => void;
	/** A progress or finish callback threw, e.g. on a session's stale ctx. */
	readonly onCallbackError: (error: unknown) => void;
	readonly provision?: (options: ProvisionOptions) => Promise<"done" | "busy">;
	/** This machine's hardware; tests give their own. */
	readonly facts?: () => HardwareFacts;
	readonly now?: () => number;
}

/**
 * Owns background setup so dictation can start before it finishes. Setup
 * outlives the session that started it (/reload, /new, /resume), so after
 * dispose it calls nothing back, and a callback that throws is only reported:
 * a rejection from here would end Pi.
 */
export class Setup {
	private readonly options: SetupOptions;
	private running?: Promise<void>;
	private failure?: string;
	private disposed = false;
	/** A run started in this session, so a dictation starts no second run to finish upgrades. */
	private startedThisSession = false;
	/** Tiers picked while a run was busy; that run may have read its list already, so a next run installs them. */
	private readonly pending = new Set<TierId>();
	/** Upgrades the last run did not install: skipped for lack of disk space, or failed. */
	readonly skipped = new Map<TierId, string>();

	constructor(options: SetupOptions) {
		this.options = options;
	}

	private get home(): string {
		return this.options.home;
	}

	/** The download itself goes on, so the next session finds it done; this one hears nothing more. */
	dispose(): void {
		this.disposed = true;
	}

	private progress(label: string | undefined): void {
		this.callBack(() => this.options.onProgress(label));
	}

	private finish(failure: string | undefined, refused: readonly string[]): void {
		this.callBack(() => this.options.onFinish(failure, refused));
	}

	private callBack(callback: () => void): void {
		if (this.disposed) return;
		try {
			callback();
		} catch (error) {
			this.options.onCallbackError(error);
		}
	}

	get busy(): boolean {
		return this.running !== undefined;
	}

	get error(): string | undefined {
		return this.failure;
	}

	start(extraTiers: readonly TierId[] = []): void {
		if (this.disposed) return;
		this.startedThisSession = true;
		if (this.running) {
			for (const tier of extraTiers) this.pending.add(tier);
			return;
		}
		this.failure = undefined;
		this.skipped.clear();
		this.running = this.run(extraTiers)
			.catch((error: unknown) => this.options.onCallbackError(error))
			.finally(() => {
				this.running = undefined;
				this.startPending();
			});
	}

	private startPending(): void {
		const next = [...this.pending];
		this.pending.clear();
		if (next.length > 0 && !this.failure) this.start(next);
	}

	private facts(): HardwareFacts {
		return this.options.facts?.() ?? hardwareFacts();
	}

	private now(): number {
		return (this.options.now ?? Date.now)();
	}

	/** A run that left an upgrade out starts the wait before the next automatic try; a run that left none out ends it. */
	private recordUpgrades(): void {
		const { upgradeFailedAt, ...rest } = readTiers(this.home);
		if (this.skipped.size > 0) writeTiers(this.home, { ...rest, upgradeFailedAt: this.now() });
		else if (upgradeFailedAt !== undefined) writeTiers(this.home, rest);
	}

	private async run(extraTiers: readonly TierId[]): Promise<void> {
		const provisionTiers = this.options.provision ?? provision;
		try {
			for (;;) {
				const result = await provisionTiers({
					home: this.home,
					facts: this.facts(),
					env: process.env,
					homedir: homedir(),
					extraTiers,
					onProgress: (p) => this.progress(p && progressText(p)),
					onSkip: (tier, reason) => this.skipped.set(tier, reason),
				});
				if (result === "done") {
					this.recordUpgrades();
					break;
				}
				if (this.disposed) break;
				// Another Pi session is provisioning; wait for it rather than racing it.
				await sleep(BUSY_POLL_MS);
			}
			this.progress(undefined);
			// Setup runs only when the user asked for voice, so every tier it left out is worth a line.
			this.finish(undefined, [...this.skipped.values()]);
		} catch (error) {
			this.failure = (error as Error).message;
			this.progress(undefined);
			this.finish(this.failure, []);
		}
	}

	/**
	 * Resolves with the interpreter to run, once dictation can work. On a host
	 * that was never set up, the first dictation starts setup here, once, unless
	 * offline or after a failure.
	 */
	async ready(): Promise<string> {
		let started = false;
		for (;;) {
			const tiers = readTiers(this.home);
			if (floorReady(tiers)) {
				this.finishUpgrades(tiers);
				return tiers.python!;
			}
			if (!this.running && !started && !this.failure && !isOffline()) {
				started = true;
				this.start();
			}
			if (!this.running) throw new Error(this.failure ? `voice setup failed: ${this.failure}` : "voice is not set up yet (/voice setup)");
			await Promise.race([this.running, sleep(BUSY_POLL_MS)]);
		}
	}

	/**
	 * Dictation already works on the floor. An upgrade that an earlier session
	 * did not finish (Pi quit during the download, or the download failed)
	 * installs in the background, at most once per session, and not until a
	 * day after a run that left it out.
	 */
	private finishUpgrades(tiers: Tiers): void {
		if (this.startedThisSession || this.disposed || isOffline() || provisioningComplete(tiers, this.facts())) return;
		const failedAt = tiers.upgradeFailedAt;
		// Absolute distance: a clock set back does not stretch the wait.
		if (typeof failedAt === "number" && Math.abs(this.now() - failedAt) < UPGRADE_RETRY_MS) return;
		this.start();
	}
}

/**
 * Starts the shared daemon, detached. A python that exists but cannot run (no
 * exec bit, a noexec mount) fails after spawn returns, as an 'error' event that
 * would end Pi without a listener. It goes to daemon.log and to `onError`.
 */
export function spawnVoiceDaemon(python: string, home: string, onError: (message: string) => void = () => {}): void {
	const logPath = join(home, "daemon.log");
	if (existsSync(logPath) && statSync(logPath).size > MAX_LOG_BYTES) renameSync(logPath, `${logPath}.old`);
	const log = openSync(logPath, "a", 0o600);
	try {
		const child = spawn(python, [DAEMON, "--home", home], {
			detached: true,
			stdio: ["ignore", log, log],
			// Models are provisioned ahead of time; the daemon must never fetch at load.
			env: { ...process.env, HF_HUB_OFFLINE: "1", PYTHONUNBUFFERED: "1", PYTHONDONTWRITEBYTECODE: "1" },
		});
		child.on("error", (error: NodeJS.ErrnoException) => {
			const message = `${error.code ?? error.name} running ${python}`;
			operationalLine(logPath, `[voice] ${new Date().toISOString()} daemon could not start: ${message}`);
			onError(message);
		});
		child.unref();
	} finally {
		closeSync(log);
	}
}

/** What the editor's border row should draw right now. */
interface BorderContent {
	readonly state: IndicatorState;
	readonly setup?: string;
}

class VoiceRuntime {
	readonly controller: VoiceController;
	readonly client: DaemonClient;
	readonly setup: Setup;
	readonly home: string;
	private readonly ctx: ExtensionContext;
	private readonly useBorder: boolean;
	private readonly requestRender: () => void;
	private readonly onShown: (shown: boolean) => void;
	private readonly lease: string;
	private readonly unsubscribe: () => void;
	private pythonPath = "";
	private view?: IndicatorState;
	private setupLabel?: string;
	private loadedModel?: string;
	/** Saved mic already reported as unplugged, so the warning shows once. */
	private warnedMissingMic?: string;
	private shown = false;
	private stopFrames?: () => void;
	/** Set by dispose: the session's ctx may be stale from then on. */
	private disposed = false;

	constructor(ctx: ExtensionContext, useBorder: boolean, requestRender: () => void, onShown: (shown: boolean) => void = () => {}) {
		this.ctx = ctx;
		this.useBorder = useBorder;
		this.requestRender = requestRender;
		this.onShown = onShown;
		this.home = voiceHome(process.env, homedir());
		mkdirSync(join(this.home, "sessions"), { recursive: true, mode: 0o700 });
		this.lease = join(this.home, "sessions", String(process.pid));
		writeFileSync(this.lease, "");
		this.setup = this.createSetup();
		this.client = new DaemonClient({ socketPath: join(this.home, "daemon.sock"), spawnDaemon: (failed) => this.spawnDaemon(failed) });
		this.controller = this.createController(this.createLink());
		this.unsubscribe = ctx.ui.onTerminalInput((data) => this.controller.handleInput(data));
	}

	private createSetup(): Setup {
		return new Setup({
			home: this.home,
			onProgress: (label) => {
				this.setupLabel = label;
				this.controller.setSetupMessage(label);
				this.refresh();
			},
			onFinish: (failure, refused) => this.onSetupFinished(failure, refused),
			onCallbackError: (error) => this.logError("setup callback", error),
		});
	}

	/** The controller's way to the daemon; the client's events reach it through here. */
	private createLink(): DaemonLink {
		const link: DaemonLink = {
			onEvent: () => {},
			onClose: () => {},
			connect: async () => {
				this.pythonPath = await this.setup.ready();
				await this.client.connect();
			},
			send: (message) => this.client.send(message),
		};
		this.client.onEvent = (event) => {
			if (event.t === "status" && event.state === "ready" && event.backend) {
				this.loadedModel = [event.backend, event.model].filter(Boolean).join(" ");
			}
			link.onEvent(event);
		};
		// A daemon that exits (unload, crash) must end the dictation now, not after the final timeout.
		this.client.onClose = () => link.onClose();
		return link;
	}

	private createController(link: DaemonLink): VoiceController {
		const ctx = this.ctx;
		return new VoiceController({
			key: (process.env.PI_VOICE_KEY || DEFAULT_KEY).trim().toLowerCase(),
			now: Date.now,
			link,
			startCapture: (callbacks) => this.startCapture(callbacks),
			ui: {
				show: (view) => {
					this.view = view;
					this.refresh();
				},
				paste: (text) => this.withUi("paste", () => ctx.ui.pasteToEditor(text)),
				getEditorText: () => {
					let text = "";
					this.withUi("read the editor", () => (text = ctx.ui.getEditorText()));
					return text;
				},
			},
		});
	}

	private get desktopRoute(): boolean {
		return captureRoute(process.platform, process.env) === "desktop";
	}

	private startCapture(callbacks: CaptureCallbacks): Capture {
		const saved = readMicSetting(this.home);
		// Locally the recorder names its own device; over SSH the indicator needs the default's name up front.
		const mic = saved || this.desktopRoute ? resolveMic(saved, listMics(this.desktopRoute)) : {};
		if (mic.missing && mic.missing !== this.warnedMissingMic) {
			this.warnedMissingMic = mic.missing;
			const missing = mic.missing;
			this.withUi("notify", () => this.ctx.ui.notify(`${missing} is not connected, so voice is using the system default. /voice mic changes it.`, "warning"));
		}
		return this.desktopRoute ? startMacDesktopCapture(callbacks, this.home, mic) : startCapture(callbacks, mic.device);
	}

	/** Read by the editor border on every render. */
	borderContent(): BorderContent | undefined {
		if (!this.view) return undefined;
		// While connecting, the indicator itself carries the setup label.
		const setup = this.view.phase === "connecting" ? undefined : this.setupLabel;
		return { state: this.view, setup };
	}

	private spawnDaemon(failed: (error: Error) => void): void {
		spawnVoiceDaemon(this.pythonPath, this.home, (message) => failed(new Error(`voice daemon could not start: ${message} (see daemon.log)`)));
	}

	/**
	 * The session's ctx goes stale on /reload, /new and /resume, and every
	 * ctx.ui call on it throws. Timers, setup and the daemon outlive a call, and
	 * a throw from them ends Pi, so their UI calls stop at dispose and are caught.
	 */
	private withUi(what: string, use: () => void): void {
		if (this.disposed) return;
		try {
			use();
		} catch (error) {
			this.logError(what, error);
		}
	}

	logError(what: string, error: unknown): void {
		operationalError(join(this.home, LOG_NAME), "voice", `${what} failed: ${errorText(error)}`);
	}

	/** Keeps the blink animating; the editor border reads state on each render. */
	private refresh(): void {
		const visible = this.view !== undefined;
		if (visible !== this.shown) {
			this.shown = visible;
			// Announced before the repaint so the phase spinner steps aside in the same frame.
			this.onShown(visible);
			if (visible) {
				this.stopFrames = everyFrame(() => this.repaint(), METER_FRAME_MS);
			} else {
				this.stopFrames?.();
				this.stopFrames = undefined;
			}
		}
		this.repaint();
	}

	private repaint(): void {
		this.withUi("repaint", () => this.paint());
	}

	private paint(): void {
		if (this.useBorder) {
			// Setup progress lives in the footer only while the border row is idle.
			const footer = this.view ? undefined : this.setupLabel && `voice: ${this.setupLabel}`;
			this.ctx.ui.setStatus(STATUS_KEY, footer);
			this.requestRender();
		} else {
			const setup = this.view?.phase === "connecting" ? undefined : this.setupLabel;
			this.ctx.ui.setStatus(STATUS_KEY, renderStatus(this.view, setup, Date.now(), paletteOf(this.ctx.ui.theme as unknown as ThemeLike)));
		}
	}

	private onSetupFinished(failure: string | undefined, refused: readonly string[]): void {
		this.withUi("notify", () => {
			if (failure) {
				this.ctx.ui.notify(`Voice setup failed: ${failure}`, "error");
				return;
			}
			if (refused.length > 0) {
				this.ctx.ui.notify(`Voice works with ${modelSummary(readTiers(this.home))}. Not installed: ${refused.join("; ")}. /voice setup tries again.`, "warning");
				return;
			}
			this.ctx.ui.notify(`Voice is ready. Model: ${modelSummary(readTiers(this.home))}.`, "info");
		});
	}

	/** Plain /voice: every entry shows its current value. */
	async menu(ctx: ExtensionContext): Promise<void> {
		const items = menuItems({
			key: process.env.PI_VOICE_KEY || DEFAULT_KEY,
			mic: micSummary(readMicSetting(this.home), listMics()),
			model: modelSummary(pruneMissingTiers(readTiers(this.home))),
			running: this.client.connected,
		});
		const picked = await ctx.ui.select("Voice", items.map((item) => item.label));
		const item = items.find((candidate) => candidate.label === picked);
		if (item) await this.run(item.action, ctx);
	}

	async run(action: MenuAction, ctx: ExtensionContext): Promise<void> {
		switch (action) {
			case "dictate":
				this.controller.toggle();
				return;
			case "mic":
				return this.chooseMic(ctx);
			case "model":
				return this.chooseModel(ctx);
			case "status":
				return this.status(ctx);
			case "setup":
				return this.repair(ctx);
			case "unload":
				return this.unload(ctx);
		}
	}

	private async chooseMic(ctx: ExtensionContext): Promise<void> {
		const list = listMics();
		if (list.devices.length === 0) {
			ctx.ui.notify("Could not list microphones here, so voice records from the system default.", "warning");
			return;
		}
		const saved = readMicSetting(this.home);
		const choices = micChoices(saved, list);
		const picked = await ctx.ui.select("Microphone", choices.map((choice) => choice.label));
		const choice = choices.find((candidate) => candidate.label === picked);
		if (!choice || choice.value === saved) return;
		writeMicSetting(this.home, choice.value);
		this.warnedMissingMic = undefined;
		ctx.ui.notify(`Microphone: ${micSummary(choice.value, list)}. Takes effect on your next dictation.`, "info");
	}

	private async chooseModel(ctx: ExtensionContext): Promise<void> {
		const facts = hardwareFacts();
		const tiers = pruneMissingTiers(readTiers(this.home));
		const choices = modelChoices(facts, tiers);
		const picked = await ctx.ui.select("Speech model", choices.map((choice) => choice.label));
		const choice = choices.find((candidate) => candidate.label === picked);
		if (!choice || choice.value === (tiers.preferred ?? "auto")) return;
		// Read again: background setup may have marked a tier ready while the menu was open.
		// Only the preference changes on disk; what is installed is read through the prune, as above.
		const written = { ...readTiers(this.home), preferred: choice.value };
		writeTiers(this.home, written);
		const updated = pruneMissingTiers(written);
		const option = backendOptions(facts, updated).find((candidate) => candidate.tier === choice.value);
		if (option && !option.ready && isOffline()) {
			ctx.ui.notify(`Pi is offline (PI_OFFLINE), so ${tierName(option.tier)} cannot download now. Until it does: ${modelSummary(updated)}.`, "warning");
			return;
		}
		if (option && !option.ready) {
			this.setup.start([option.tier]);
			ctx.ui.notify(
				`Downloading ${tierName(option.tier)} (${option.size}); progress is on the status line. Until it finishes: ${modelSummary(updated)}.`,
				"info",
			);
			return;
		}
		ctx.ui.notify(`Model: ${modelSummary(updated)}. Takes effect on your next dictation.`, "info");
	}

	/** Reports state and repairs anything that was deleted. */
	private async repair(ctx: ExtensionContext): Promise<void> {
		const tiers = pruneMissingTiers(readTiers(this.home));
		writeTiers(this.home, tiers);
		if (provisioningComplete(tiers, hardwareFacts())) {
			ctx.ui.notify(`Voice is installed and working. Model: ${modelSummary(tiers)}.`, "info");
			return;
		}
		if (isOffline()) {
			ctx.ui.notify(`Pi is offline (PI_OFFLINE), so voice installs nothing. Model: ${modelSummary(tiers)}.`, "warning");
			return;
		}
		this.setup.start();
		ctx.ui.notify("Installing what is missing in the background; progress is on the status line.", "info");
	}

	private unload(ctx: ExtensionContext): void {
		if (!this.client.connected) {
			ctx.ui.notify("The voice model is not loaded.", "info");
			return;
		}
		this.client.send({ t: "unload" });
		this.loadedModel = undefined;
		ctx.ui.notify("Voice model unloaded. The next dictation loads it again.", "info");
	}

	private status(ctx: ExtensionContext): void {
		const facts = hardwareFacts();
		const tiers = readTiers(this.home);
		const mic = micSummary(readMicSetting(this.home), listMics());
		const setup = this.setup.busy
			? `running${this.setupLabel ? `: ${this.setupLabel}` : ""}`
			: this.setup.error
				? `failed: ${this.setup.error} (/voice setup retries)`
				: provisioningComplete(tiers, facts)
					? "complete"
					: this.setup.skipped.size > 0
						? `skipped ${[...this.setup.skipped.values()].join("; ")}`
						: "incomplete (/voice setup installs the rest)";
		const rows: Array<[string, string]> = [
			["key", process.env.PI_VOICE_KEY || DEFAULT_KEY],
			["mic", this.desktopRoute ? `${mic}, recorded through the Mac's desktop session (SSH)` : mic],
			["model", modelSummary(tiers)],
			["daemon", this.client.connected ? `running, ${this.loadedModel ?? "no model"} loaded` : "not running (starts on the next dictation)"],
			["setup", setup],
			["home", this.home],
		];
		ctx.ui.notify([...alignRows(rows), "backends", ...backendLines(tiers, facts)].join("\n"), "info");
	}

	dispose(): void {
		this.setup.dispose();
		this.controller.dispose();
		this.unsubscribe();
		this.client.close();
		this.stopFrames?.();
		this.stopFrames = undefined;
		rmSync(this.lease, { force: true });
		this.withUi("clear the status", () => this.ctx.ui.setStatus(STATUS_KEY, undefined));
		this.disposed = true;
	}
}

export default function voice(pi: ExtensionAPI): void {
	if (!voiceEnabled(process.env)) return;
	let runtime: VoiceRuntime | undefined;
	let activeTui: TUI | undefined;
	let topBorder: TopBorderLink | undefined;
	const editorSlot = new EditorSlot();

	pi.on("session_start", (_event, ctx) => {
		runtime?.dispose();
		topBorder?.dispose();
		topBorder = undefined;
		if (!(ctx.hasUI && ctx.mode === "tui")) {
			runtime = undefined;
			return;
		}
		const canWrapEditor = typeof ctx.ui.setEditorComponent === "function" && typeof ctx.ui.getEditorComponent === "function";
		const link = canWrapEditor ? new TopBorderLink(pi.events, "voice", () => activeTui?.requestRender()) : undefined;
		topBorder = link;
		runtime = new VoiceRuntime(ctx, canWrapEditor, () => activeTui?.requestRender(), (shown) => link?.set(shown));
		if (!link) return;

		// Overlay the indicator on the editor's top border when nothing else is
		// using it, otherwise on the bottom border. Chained wrappers each replace
		// their own row; the phase spinner coordinates over pi.events.
		editorSlot.install(ctx, (tui) => {
			activeTui = tui;
			/** Pi's own status sits in the top border while set, unless a wrapper draws it. */
			let piWorking = false;
			return {
				onWorkingStatus: (indicator) => {
					piWorking = indicator !== undefined;
				},
				render: (lines, width, editor) => {
					const content = runtime?.borderContent();
					if (!content) return lines;
					const row = voiceRow({ spinnerBusy: link.peerActive, piWorking, topLine: lines[0], spinnerKnown: link.peerKnown });
					return overlayVoiceRow(lines, editor.base, row, (overflow) => renderVoiceBorder(
						content.state,
						content.setup,
						Date.now(),
						width,
						paletteOf(ctx.ui.theme as unknown as ThemeLike),
						{
							border: (text) => editor.borderColor(text),
							measure: visibleWidth,
							truncate: (text, maxWidth) => truncateToWidth(text, maxWidth, ""),
						},
						overflow,
					));
				},
				onRenderError: (error) => runtime?.logError("voice row render", error),
			};
		});
		link.hello();
	});

	pi.on("session_shutdown", (_event, ctx) => {
		runtime?.dispose();
		runtime = undefined;
		topBorder?.dispose();
		topBorder = undefined;
		activeTui = undefined;
		editorSlot.restore(ctx);
	});

	pi.registerCommand("voice", {
		description: "Voice dictation: menu, or stop a recording. Also: mic, model, status, setup, unload",
		getArgumentCompletions: (prefix) => SUBCOMMANDS.filter((command) => command.value.startsWith(prefix.trim().toLowerCase())),
		handler: async (args, ctx) => {
			if (!runtime) {
				ctx.ui.notify("Voice needs the interactive terminal UI.", "warning");
				return;
			}
			const action = args.trim().toLowerCase();
			if (action === "") {
				// While recording, /voice is the way to stop without the key.
				if (runtime.controller.isRecording) runtime.controller.toggle();
				else await runtime.menu(ctx);
				return;
			}
			if (!SUBCOMMAND_NAMES.has(action)) {
				ctx.ui.notify(`Unknown /voice option "${action}". Try: ${SUBCOMMANDS.map((command) => command.value).join(", ")}.`, "warning");
				return;
			}
			await runtime.run(action as MenuAction, ctx);
		},
	});
}
