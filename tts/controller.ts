// reader-aloud: the read-aloud session state machine.
// One controller for each reader view; one session for the whole window (`activeSession`).
// Everything reaches the DOM, the engines, the device store, Notices and the painter
// only through `host` and `deps`, so unit tests can drive it with fakes.

import { Component, Notice } from "obsidian";
import type { EpubBook } from "../epub";
import { cachedOpenRouterModels, findModel, hourlyCostLabel, resolveProfile } from "./catalog";
import { defaultFallbackHooks, hasFallback, resolveEngine as defaultResolveEngine, disposeEngines } from "./engines";
import { blocksFor, firstRect, positionOf, rangeOf } from "./extract";
import { HighlightPainter, disposeHighlightPainter, highlightPainter } from "./highlight";
import { deviceStore, disposeDeviceStore, platformInfo } from "./device";
import { MediaControls, type MediaInfo } from "./media";
import { openSetupModal, openVoicePicker as defaultVoicePicker } from "./pickers";
import { PlayerUi } from "./player-ui";
import { onBeforeSample, stopSample } from "./sample";
import {
	buildChunks, chunkToPos, fingerprint, posToChunk, primaryLang, sentenceSpan, sentenceStarts, skipTarget, wordSpan,
} from "./text";
import {
	CHARS_PER_SECOND, RATE_MAX, RATE_MIN,
	type BlockDom, type BlockInfo, type DetachReason, type DeviceStore, type EngineEnv, type EngineKind,
	type FallbackHooks, type PlatformInfo, type PlayerActions, type PlayerState, type PlayerStatus, type ReadAloudHost,
	type ProbeResult, type ReadAloudSettings, type ReadAloudViewHooks, type SetupReason, type SleepChoice,
	type SourceProbe, type SpeakCallbacks, type SpeechChunk, type TextPos, type TtsEngine, type TtsError, type VoiceSource,
} from "./types";

/* ── Testing seam ─────────────────────────────────────────────────────────── */

export interface ControllerDeps {
	resolveEngine(env: EngineEnv): TtsEngine | null;
	device: DeviceStore;
	platform: PlatformInfo;
	/** `supported` is an instance flag here; HighlightPainter has it as a static check. */
	painter: Pick<HighlightPainter, "setMode" | "setColours" | "paint" | "clear"> & { readonly supported: boolean };
	notify(text: string): void;
	blocks(root: HTMLElement, spine: number, bookLang: string | null): BlockDom[];
	rangeOf(block: BlockDom, start: number, end: number): Range | null;
	positionOf(blocks: readonly BlockDom[], node: Node, offset: number): { blockKey: string; char: number } | null;
	/** For the landing rect handed to host.showSpine. */
	firstRect(range: Range): DOMRect | null;
	ui(actions: PlayerActions): {
		mount(root: HTMLElement, shell: Component): void;
		update(state: PlayerState): void;
		/** Where the player pill sits on screen; null while it is hidden. */
		pillRect?(): DOMRect | null;
	};
	/** Clock for the age of a selection captured at pointerdown. */
	now(): number;
	/** The voice source is not set up. Default: the "Set up a voice" modal. */
	setup(problem: SetupProblem): void;
	/** Media Session, media-key holder and wake lock. Default: the window's one MediaControls. */
	media: { update(info: MediaInfo): void };
	/** Default: pickers.openVoicePicker. */
	voicePicker(env: EngineEnv, lang: string, onChanged: () => void): void;
	/** The platform can keep the screen on (navigator.wakeLock). */
	wakeLock(): boolean;
	/** Default: sample.stopSample. */
	stopSample(): void;
	/** Fallback to the system voice. Default: engines.defaultFallbackHooks(). */
	fallback: FallbackHooks;
}

export interface SetupProblem {
	reason: SetupReason;
	message: string;
}

export type PauseReason = "user" | "external" | "error" | "sleep";

export interface ControllerSnapshot {
	status: PlayerStatus;
	pauseReason: PauseReason | null;
	engine: EngineKind | null;
	planSpine: number | null;
	planLength: number;
	index: number;
	wordPos: TextPos | null;
	following: boolean;
	away: boolean;
	stalled: boolean;
	rate: number;
	volume: number;
	/** This view owns the window's session. */
	owner: boolean;
	/** The system voice reads in place of the chosen voice, which could not be used. */
	fallback: boolean;
	/** A fallback waits for the page to be shown again (a phone in the background). */
	fallbackPending: boolean;
}

/* ── Session data ─────────────────────────────────────────────────────────── */

/** All chunks of one spine item, built for one engine policy. */
interface Plan {
	spine: number;
	key: string;
	chunks: SpeechChunk[];
	blocks: readonly BlockInfo[];
}

/** A spine item could not be loaded (for example a file missing from the book). */
const LOAD_FAILED = "failed";
type Loaded = Plan | null | typeof LOAD_FAILED;

/** The next spine item, extracted ahead. `plan` is undefined while the job runs, null when there is none. */
interface Ahead {
	from: number;
	key: string;
	job: Promise<Loaded>;
	plan: Loaded | undefined;
}

/** Where speech goes once a load finishes: the next spine item after `after`, or `at`. */
type Pending = { after: number } | { at: TextPos };
/** A pill turn: where the voice was, and where that word sat on screen with its page still shown. */
type PillPush = { pos: TextPos; top: number; left: number };

interface Point {
	index: number;
	char: number;
	resumable: boolean;
}

interface Session {
	book: EpubBook;
	path: string | null;
	engine: TtsEngine;
	status: "loading" | "playing" | "paused";
	pauseReason: PauseReason | null;
	plan: Plan;
	index: number;
	/** `fromChar` of the current speak() call. */
	fromChar: number;
	/** Chunk offset of the word being spoken (or of the pause point). */
	char: number;
	word: { start: number; end: number } | null;
	wordPos: TextPos;
	token: number;
	point: Point | null;
	following: boolean;
	resyncDue: boolean;
	/** The page should follow the voice but could not (hidden window, page busy): the book position
	 *  is then the voice's place, not the page's. */
	behind: boolean;
	/** The page shown is this page + 1 because the spoken word on this page was under the player pill. */
	pushedFrom: number | null;
	/** Where the voice was when the pill turn happened: the turn holds from there on. */
	pushedAt: PillPush | null;
	/** The user turned to this page with the spoken word under the pill: no pill turn on it. */
	noPushOn: number | null;
	stalled: boolean;
	away: boolean;
	ahead: Ahead | null;
	/** Paused because a phone or tablet put Obsidian in the background. */
	backgrounded: boolean;
	/** A move waiting for a spine item to load; a pause keeps it so P resumes there. */
	pending: Pending | null;
	/** The "English only" Notice for Ollama was shown in this session. */
	ollamaNoticed: boolean;
	/** Fallback to the system voice for this play session. */
	fb: FallbackState;
	/** The current word position is not an estimate (no word yet, or the engine reports exact words). */
	wordsExact: boolean;
}

/* ── Fallback to the system voice ─────────────────────────────────────────── */

/** network: probe and return. refused: no return this session. rate: hold, then probe; not counted. */
type FallbackCause = "network" | "refused" | "rate";

interface FallbackOn {
	cause: FallbackCause;
	err: TtsError;
	/** A probe found the service again: return at the next chunk end, move or resume. */
	returnDue: boolean;
	/** No probe and no return before this time (deps.now()). */
	notBefore: number;
}

interface FallbackState {
	/** Set exactly while s.engine is the system engine of a fallback. */
	on: FallbackOn | null;
	/** A fallback that could not start now (a phone in the background): s.engine stays the chosen voice. */
	pending: { cause: FallbackCause; err: TtsError } | null;
	/** Every return: a later fallback doubles the wait. */
	returns: number;
	/** Returns after a cause other than rate; at most MAX_RETURNS. */
	countedReturns: number;
	/** A refused cause, or a clip the device could not play: no return this session. */
	noReturn: boolean;
	/** Listening time between probes: 60 s, doubling to 480 s. */
	waitMs: number;
	/** Listening time left to the next probe from the tick. */
	leftMs: number;
	/** deps.now() at the start of the last probe. */
	lastProbeAt: number;
	/** The fallback Notice texts shown in this session: each different text once. */
	noticed: string[];
	/** Show the Notice at the system engine's next start. */
	noticeDue: boolean;
	/** System voice failures in this fallback on a phone. */
	sysTries: number;
	/** The system voice cannot be used this session. */
	noSystem: boolean;
	/** Listening time on the chosen voice since the last return. */
	stableMs: number;
}

/** What a reload in place keeps of the fallback. */
type FallbackMemory = Pick<FallbackState, "noticed" | "noReturn" | "returns" | "countedReturns" | "waitMs">;

const WAIT_MS = 60_000;
const WAIT_MAX_MS = 480_000;
const MAX_RETURNS = 3;
const STALL_FALLBACK_MS = 9_000;
/** The stall limit grows with the text awaited: a long clip takes longer to arrive on a weak link. */
const STALL_PER_CHAR_MS = 10;
const PROBE_GAP_MS = 15_000;
/** A return that holds this long (listening time on the chosen voice) clears the memory of failures. */
const STABLE_MS = 600_000;
/** With estimated word times, a failure this close to a sentence start restarts at the sentence before. */
const NEAR_START_CHARS = 15;

function freshFallback(memory: FallbackMemory | null = null): FallbackState {
	return {
		on: null, pending: null, returns: 0, countedReturns: 0, noReturn: false, waitMs: WAIT_MS, leftMs: WAIT_MS,
		lastProbeAt: -Infinity, noticed: [], noticeDue: false, sysTries: 0, noSystem: false, stableMs: 0,
		...(memory ?? {}),
	};
}

function fallbackCause(err: TtsError): FallbackCause {
	switch (err.kind) {
		case "rate": return err.daily ? "refused" : "rate";
		case "auth": case "credit": case "blocked": case "request": case "capability": case "no-voice": return "refused";
		default: return "network";
	}
}

interface SkipWindow {
	plan: Plan;
	base: { index: number; char: number };
	presses: number;
	target: { index: number; char: number; clamped: "start" | "end" | null };
}

interface MoveOpts {
	/** Play after the move. Default: keep playing or paused as now. */
	play?: boolean;
	/** Natural continuation: keep "playing" with a spinner instead of "loading". */
	seamless?: boolean;
}

/* ── Constants and texts ──────────────────────────────────────────────────── */

const SELECTION_MAX_AGE_MS = 1500;
const SKIP_WINDOW_MS = 350;
const RESTART_DEBOUNCE_MS = 250;
const RELOCK_DELAY_MS = 400;
const FLASH_MS = 1200;
const TICK_MS = 1000;
const SAVE_EVERY_MS = 15_000;
/** A longer gap between ticks (a suspended machine) counts as one minute at most. */
const MAX_TICK_GAP_MS = 60_000;
/** While the page cannot follow (hidden window, locked phone), how often the 15 s save also moves the book position. */
const RECORD_EVERY_MS = 60_000;
/** pageOf measures this many characters from a sentence start before it measures to the end of the block. */
const PAGE_PROBE_CHARS = 64;
const AHEAD_WHEN_LEFT = 5;
const PREFETCH_COUNT = 2;
const OFF: SleepChoice = { kind: "off" };
const SCREEN_LOCK_KEY = "notice:screen-lock";
const IDLE_MEDIA: MediaInfo = { status: "idle", engine: null, title: "", chapter: "" };

const TEXT = {
	setup: "Set up a voice in Read aloud settings.",
	nothing: "Nothing to read on this page.",
	finished: "Finished reading the book.",
	sleepTime: "Sleep timer: reading paused.",
	sleepChapter: "Paused at the end of the chapter.",
	sleepSetChapter: "Reading will pause at the end of the chapter.",
	background: "Paused while Obsidian was in the background.",
	highlight: "Word highlighting needs iOS 17.2 or later. Reading carries on without it.",
	ollama: "This local model reads English only.",
	screenLock: "System voices stop when the screen locks. Keep the screen on, or use a server voice.",
	loadFailed: "Read aloud paused. This part of the book could not be loaded.",
};

/** The one Notice of a fallback: why the OpenRouter voice stopped, so the listener knows what to fix. */
export function fallbackText(err: TtsError): string {
	switch (err.kind) {
		case "auth": return "OpenRouter refused the API key. Reading with the system voice.";
		case "credit": return "Your OpenRouter account is out of credit. Reading with the system voice.";
		case "rate": return err.daily
			? "The free daily limit for this OpenRouter model is used up. Reading with the system voice."
			: "OpenRouter is busy. Reading with the system voice.";
		case "engine": return "This device could not play the OpenRouter audio. Reading with the system voice.";
		case "blocked": case "request": case "capability": case "no-voice":
			return "OpenRouter refused the request. Reading with the system voice.";
		default: return "Can't reach the OpenRouter voice. Reading with the system voice.";
	}
}

function priceText(label: string): string {
	return `OpenRouter voices cost money. This model: ${label}.`;
}

function sleepSetText(minutes: number): string {
	return `Reading will pause in ${minutes} minutes.`;
}

function withMessage(base: string, message: string): string {
	return message ? `${base} ${message}` : base;
}

/** Fixed text for each error kind (ux-ui "Notices"); `message` is already safe to show. */
/** host:port of the local server address, for messages; "" when it does not parse. */
function serverHost(endpoint: string): string {
	try {
		return new URL(endpoint.trim()).host;
	} catch {
		return "";
	}
}

function errorText(err: TtsError, mobile: boolean, source: VoiceSource, endpoint: string, localKey: boolean): string {
	const retry = mobile ? "Tap play to try again." : "Press P to try again.";
	const m = err.message.trim();
	switch (err.kind) {
		case "auth": return source === "local" && !localKey
			? "Read aloud paused. The local server needs an API key. Add one in Read aloud settings."
			: "Read aloud paused. The server refused the API key. Check it in Read aloud settings.";
		case "credit": return source === "openrouter"
			? "Read aloud paused. Your OpenRouter account is out of credit."
			: "Read aloud paused. The voice server account is out of credit.";
		case "rate": return `Read aloud paused. The voice server is busy. ${retry}`;
		case "timeout": return `Read aloud paused. The voice server took too long to answer. ${retry}`;
		// The engine's own text only repeats this for a network failure.
		case "network": {
			if (source === "openrouter") return "Read aloud paused. Can't reach OpenRouter. Check your internet connection.";
			const host = source === "local" ? serverHost(endpoint) : "";
			return host
				? `Read aloud paused. Can't reach the voice server at ${host}. Check that it is running and that the address is right.`
				: "Read aloud paused. Can't reach the voice server.";
		}
		case "server": return withMessage("Read aloud paused. The voice server returned an error:", m || "unknown error.");
		case "blocked": return "Read aloud paused. The voice server refused to read this text.";
		case "request": case "capability": case "routing":
			return withMessage("Read aloud paused. The voice server could not handle this request.", m);
		case "not-allowed": return `Read aloud paused. ${retry}`;
		case "no-voice": return withMessage("Read aloud paused. No voice is available for this text.", m);
		case "setup": return m || TEXT.setup;
		case "engine": return `Read aloud paused. ${m || "The system voice stopped responding."}`;
	}
}

function clamp(v: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, v));
}

function documentHidden(): boolean {
	return typeof document !== "undefined" && document.hidden;
}

function overlayOpen(): boolean {
	return typeof document !== "undefined"
		&& !!document.body?.querySelector(":scope > .modal-container, :scope > .menu");
}

/** One character outside ASCII: a non-Latin layout, where `e.code` names the key instead. */
function foreignKey(key: string): boolean {
	return key.length === 1 && key.charCodeAt(0) > 127;
}

function consume(e: KeyboardEvent): true {
	e.preventDefault();
	e.stopPropagation();
	return true;
}

let activeSession: ReadAloudController | null = null;
let speakSeq = 0;

function setActiveSession(owner: ReadAloudController | null): void {
	activeSession = owner;
}

/* ── Controller ───────────────────────────────────────────────────────────── */

export class ReadAloudController extends Component implements ReadAloudViewHooks {
	private readonly deps: ControllerDeps;
	private readonly env: EngineEnv;
	private readonly ui: ReturnType<ControllerDeps["ui"]>;
	private readonly callbacks: SpeakCallbacks;

	private session: Session | null = null;
	private runId = 0;
	private root: HTMLElement | null = null;
	private sleep: SleepChoice = OFF;
	private sleepLeftMs = 0;
	private flash: string | null = null;
	private captured: { range: Range | null; at: number } | null = null;
	private skip: SkipWindow | null = null;
	private suspended: {
		path: string | null; pos: TextPos; playing: boolean; reason: PauseReason | null; sleep: SleepChoice; sleepLeftMs: number;
		fb: FallbackMemory;
	} | null = null;
	/** The last session stopped with the page turned past the pill: the stop on the page before counts as on this page. */
	private pushedStop: { path: string | null; spread: number; at: PillPush } | null = null;
	/** lastStopStart took the pushed stop: the new session starts already turned past the pill from this page. */
	private resumePushedFrom: { from: number; at: PillPush } | null = null;
	private showing = false;
	private deviceKey: string;
	private settingsKey: string;
	private lastAutoTurn: boolean;
	private setupSeq = 0;
	/** This view last told the media controls about a session. */
	private mediaShown = false;

	private tickTimer: number | null = null;
	/** Listening time since the last lastStop save, and the time of the last tick while playing. */
	private saveLeftMs = SAVE_EVERY_MS;
	/** Listening time behind a hidden or stuck page since the book position was last moved. */
	private recordLeftMs = RECORD_EVERY_MS;
	private lastTickAt: number | null = null;
	/** The rate the session's sound was last given (speak or setRate). */
	private appliedRate: number | null = null;
	private skipTimer: number | null = null;
	private restartTimer: number | null = null;
	private relockTimer: number | null = null;
	private followTimer: number | null = null;
	private flashTimer: number | null = null;
	/** The fallback watchdog while the chosen voice waits for audio. */
	private stallTimer: number | null = null;
	/** The probe in flight, for the session that started it. */
	private probe: { s: Session; handle: SourceProbe } | null = null;
	/** FallbackHooks.configKey at the last check. */
	private fbConfig = "";
	/** deps.now() when startProbe last read the config: at most once per PROBE_GAP_MS. */
	private fbConfigAt = -Infinity;

	constructor(private readonly host: ReadAloudHost, deps: Partial<ControllerDeps> = {}) {
		super();
		this.deps = {
			resolveEngine: deps.resolveEngine ?? defaultResolveEngine,
			device: deps.device ?? deviceStore(host.app),
			platform: deps.platform ?? platformInfo(),
			painter: deps.painter ?? defaultPainter(),
			notify: deps.notify ?? ((text) => { new Notice(text); }),
			blocks: deps.blocks ?? blocksFor,
			rangeOf: deps.rangeOf ?? rangeOf,
			positionOf: deps.positionOf ?? positionOf,
			firstRect: deps.firstRect ?? firstRect,
			ui: deps.ui ?? ((actions) => new PlayerUi(actions, host.app)),
			now: deps.now ?? (() => performance.now()),
			setup: deps.setup ?? ((problem) => openSetupModal(this.env, problem, {
				openSettings: () => this.host.openSettings(),
				useSystemVoices: () => this.deps.device.update({ source: "system" }),
			})),
			media: deps.media ?? { update: (info) => windowMedia(this.env).update(info) },
			voicePicker: deps.voicePicker ?? defaultVoicePicker,
			wakeLock: deps.wakeLock ?? hasWakeLock,
			stopSample: deps.stopSample ?? stopSample,
			fallback: deps.fallback ?? defaultFallbackHooks(),
		};
		this.env = {
			app: host.app,
			settings: () => host.settings(),
			device: this.deps.device,
			platform: this.deps.platform,
		};
		this.deviceKey = this.deviceSignature();
		this.settingsKey = this.settingsSignature();
		this.lastAutoTurn = this.host.settings().autoTurn;
		this.callbacks = this.makeCallbacks();
		this.ui = this.deps.ui({
			captureSelection: () => this.captureSelection(),
			toggle: () => this.userToggle(),
			stop: () => this.userStop(),
			skip: (dir) => this.userSkip(dir),
			returnToVoice: () => this.userReturn(),
			readHere: () => this.userReadFromHere(),
			setRate: (rate) => (activeSession ?? this).applyRate(rate),
			setSleep: (choice) => (activeSession ?? this).setSleep(choice),
			toggleAutoTurn: () => this.userToggleAutoTurn(),
			openVoicePicker: () => this.openVoicePicker(),
			openSettings: () => this.host.openSettings(),
		});
	}

	onload(): void {
		this.register(this.deps.device.onChange(() => this.onDeviceChange()));
		this.registerEvent(this.host.app.workspace.on("css-change", () => {
			if (this.session && this.root) this.deps.painter.setColours(this.root);
		}));
		if (typeof document !== "undefined") {
			this.registerDomEvent(document, "visibilitychange", () => this.onVisibilityChange());
		}
		this.register(this.deps.fallback.onOnline(() => {
			const s = this.session;
			if (s && activeSession === this) this.startProbe(s);
		}));
	}

	onunload(): void {
		this.detach("view-closed");
		this.clearTimers();
	}

	/* ── View hooks: state ───────────────────────────────────────────────── */

	get active(): boolean {
		return this.session !== null;
	}

	get busy(): boolean {
		return !!this.session && this.session.status !== "paused";
	}

	snapshot(): ControllerSnapshot {
		const s = this.session;
		const d = this.deps.device.get();
		return {
			status: s ? s.status : "idle",
			pauseReason: s ? s.pauseReason : null,
			engine: s ? s.engine.kind : null,
			planSpine: s ? s.plan.spine : null,
			planLength: s ? s.plan.chunks.length : 0,
			index: s ? s.index : 0,
			wordPos: s ? { ...s.wordPos } : null,
			following: !!s && s.following,
			away: !!s && s.away,
			stalled: !!s && s.stalled,
			rate: d.rate,
			volume: d.volume,
			owner: activeSession === this,
			fallback: !!s && !!s.fb.on,
			fallbackPending: !!s && !!s.fb.pending,
		};
	}

	/* ── View hooks: keys and UI ─────────────────────────────────────────── */

	handleKey(e: KeyboardEvent, typing: boolean): boolean {
		if (typing || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || e.key === "Process" || overlayOpen()) return false;
		const foreign = foreignKey(e.key);
		if (e.key.toLowerCase() === "p" || (foreign && e.code === "KeyP")) {
			if (!e.repeat) {
				if (e.shiftKey) this.userStop();
				else this.userToggle();
			}
			return consume(e);
		}
		if (!activeSession) return false;
		if (e.key === "," || (foreign && e.code === "Comma")) {
			this.userNudgeRate(-1);
			return consume(e);
		}
		if (e.key === "." || (foreign && e.code === "Period")) {
			this.userNudgeRate(1);
			return consume(e);
		}
		if (!e.shiftKey || e.key.indexOf("Arrow") !== 0) return false;
		// Shift+Arrow extends a selection: leave that to the reader.
		if (this.host.selectionRange()) return false;
		switch (e.key) {
			case "ArrowLeft": this.userSkip(-1); return consume(e);
			case "ArrowRight": this.userSkip(1); return consume(e);
			case "ArrowUp": return activeSession.nudgeVolume(1) ? consume(e) : false;
			case "ArrowDown": return activeSession.nudgeVolume(-1) ? consume(e) : false;
			default: return false;
		}
	}

	mountUi(root: HTMLElement, shell: Component): void {
		this.root = root;
		this.ui.mount(root, shell);
		root.classList.add("tmr-tts-ready");
		if (this.session) this.deps.painter.setColours(root);
		this.render();
	}

	/* ── View hooks: reader events ───────────────────────────────────────── */

	onUnitMounted(): void {
		const s = this.session;
		if (!s) return;
		s.resyncDue = true;
		s.pushedFrom = null;
		s.pushedAt = null;
		this.scheduleFollow();
	}

	onPageChanged(_record: boolean): void {
		const s = this.session;
		if (!s) return;
		// Within 400 ms of a user turn the page may still slide in, so the word is not where it will be: the pill
		// decision waits for the settled page.
		if (!s.following) this.relock(s, this.relockTimer !== null);
		this.updateAway(s);
		if (s.following) {
			s.resyncDue = true;
			this.scheduleFollow();
		}
	}

	onUserNavigate(): void {
		this.pushedStop = null;
		const s = this.session;
		if (!s) return;
		s.following = false;
		s.behind = false;
		s.pushedFrom = null;
		s.pushedAt = null;
		this.clearTimer("relockTimer");
		const turnPos = { ...s.wordPos };
		const decide = (tries: number): void => {
			this.relockTimer = null;
			if (!this.alive(s)) return;
			// A slow Page turn speed (up to 800 ms) still moves the page: wait for it to rest, for about 1.2 s at most.
			if (this.host.place()?.settled === false && tries < 8) {
				this.relockTimer = window.setTimeout(() => decide(tries + 1), 100);
				return;
			}
			// A relock while the page slid held the page provisionally: decide it again from the settled page, by the
			// word spoken at the turn. A word left on another page is not under the pill, wherever its rect sits.
			const spread = this.host.place()?.spread;
			if (s.following && spread !== undefined && s.noPushOn === spread && this.voiceVisible(s)) {
				const at = this.rangeAt(turnPos);
				const here = !!at && this.host.pageOfRange(at) === spread;
				s.noPushOn = here && this.underPill(s, 0, 0, turnPos) ? spread : null;
				if (s.noPushOn === null) this.scheduleFollow();
			}
			this.relock(s);
			this.updateAway(s);
		};
		this.relockTimer = window.setTimeout(() => decide(0), RELOCK_DELAY_MS);
	}

	onShown(): void {
		const s = this.session;
		if (!s) return;
		s.resyncDue = true;
		this.scheduleFollow();
	}

	suspend(): void {
		const s = this.session;
		if (!s || activeSession !== this) return;
		const paused = s.status === "paused";
		this.suspended = {
			path: s.path, pos: this.stopPos(s), playing: !paused, reason: paused ? s.pauseReason : null,
			sleep: this.sleep, sleepLeftMs: this.sleepLeftMs,
			fb: {
				noticed: s.fb.noticed.slice(), noReturn: s.fb.noReturn, returns: s.fb.returns,
				countedReturns: s.fb.countedReturns, waitMs: s.fb.waitMs,
			},
		};
		this.stopSession(true);
	}

	resume(): void {
		const sus = this.suspended;
		this.suspended = null;
		const book = this.host.book();
		// Another book opened in this tab while the reload ran: do not read it unasked.
		if (!sus || activeSession || !book || this.host.bookPath() !== sus.path) return;
		const engine = this.deps.resolveEngine(this.env);
		if (!engine) return;
		const run = ++this.runId;
		void this.loadPlan(sus.pos.spine, book, engine, sus.pos).then((plan) => {
			if (this.runId !== run || activeSession || this.host.book() !== book || !plan || plan === LOAD_FAILED) return;
			const at = posToChunk(plan.chunks, sus.pos);
			if (!at) return;
			// The same play session to the listener: the fallback keeps its Notice state, noReturn and back-off.
			this.openSession(book, engine, plan, at, sus.playing ? null : sus.reason ?? "user", null, sus.fb);
			// An in-place reload keeps the sleep timer the listener set.
			if (this.session) {
				this.sleep = sus.sleep;
				this.sleepLeftMs = sus.sleepLeftMs;
				this.render();
			}
		});
	}

	detach(reason: DetachReason): void {
		if (reason !== "book-closed") this.suspended = null;
		// Also abandons a resume() that is still loading, which owns no session yet.
		this.runId++;
		if (activeSession !== this) return;
		this.stopSession(true);
	}

	/* ── User actions ────────────────────────────────────────────────────── */

	userToggle(): void {
		const owner = activeSession;
		if (owner && owner !== this) {
			if (owner.busy) {
				owner.pauseSession("user");
				return;
			}
			owner.detach("preempted");
		}
		const s = this.session;
		if (!s) this.start(false);
		else if (s.status === "paused") this.resumePlayback(s);
		else this.pauseSession("user");
	}

	userStop(): void {
		if (activeSession) {
			activeSession.stopSession(true);
			return;
		}
		// A resume() after a reload may still be loading: stop means it must not start.
		this.runId++;
		this.suspended = null;
	}

	userSkip(direction: 1 | -1): void {
		activeSession?.skipBy(direction);
	}

	userNudgeRate(direction: 1 | -1): void {
		const owner = activeSession ?? this;
		const s = owner.session;
		let rate = owner.deps.device.get().rate;
		if (s) {
			// A press steps from the speed the listener hears and stops at the edge of what the reading voice can do.
			const range = owner.shownRange(s);
			rate = clamp(rate, range.min, range.max);
			const next = clamp(rate + direction * 0.1, range.min, range.max);
			if (next === rate) {
				owner.render();
				return;
			}
			owner.applyRate(next);
			return;
		}
		owner.applyRate(rate + direction * 0.1);
	}

	userReturn(): void {
		activeSession?.returnToVoice();
	}

	userReadFromHere(): void {
		const owner = activeSession;
		const s = this.session;
		if (owner !== this || !s) {
			owner?.detach("preempted");
			this.start(true);
			return;
		}
		const engine = this.refreshEngine(s);
		if (!engine) return;
		this.unlockSystem(engine);
		engine.prime();
		this.primeReturn(s);
		// A paused session may be paused by a voice sample: the two must not talk over each other.
		this.deps.stopSample();
		const pos = this.firstOnPage();
		if (!pos) {
			this.deps.notify(TEXT.nothing);
			return;
		}
		// A skip still collecting presses would undo this newer jump when its window ends.
		this.clearTimer("skipTimer");
		this.skip = null;
		s.following = true;
		this.restartAt(pos, { play: true });
	}

	userToggleAutoTurn(): void {
		const settings = this.host.settings();
		settings.autoTurn = !settings.autoTurn;
		this.lastAutoTurn = settings.autoTurn;
		this.host.persistSettings();
		const s = this.session;
		if (s && settings.autoTurn) {
			s.following = true;
			// Nothing followed while turns were off: the voice may be in a chapter that is not shown.
			s.resyncDue = true;
			this.follow();
		}
		if (s) this.updateAway(s);
		this.render();
	}

	openVoicePicker(): void {
		const owner = activeSession ?? this;
		const s = owner.session;
		const chunk = s ? s.plan.chunks[s.status === "paused" && s.point ? s.point.index : s.index] : null;
		const lang = chunk ? chunk.lang : this.host.bookLanguage() ?? "und";
		// Device choices reach the session through onDeviceChange; synced ones through settingsChanged.
		this.deps.voicePicker(this.env, lang, () => {
			this.host.persistSettings();
			readAloudSettingsChanged();
		});
	}

	private captureSelection(): void {
		this.captured = { range: this.host.selectionRange(), at: this.deps.now() };
	}

	/* ── Start ───────────────────────────────────────────────────────────── */

	/** Runs synchronously inside the key or click handler up to engine.speak (iOS gesture rule). */
	private start(pageOnly: boolean): void {
		const book = this.host.book();
		if (!book) return;
		const engine = this.deps.resolveEngine(this.env);
		if (!engine) {
			this.setupFailed(null, null);
			return;
		}
		this.unlockSystem(engine);
		engine.prime();
		this.runId++;
		this.resumePushedFrom = null;
		const pos = (pageOnly ? null : this.selectionStart() ?? this.lastStopStart()) ?? this.firstOnPage();
		const pushedFrom = this.resumePushedFrom;
		this.resumePushedFrom = null;
		const blocks = pos ? this.liveBlocks(pos.spine) : null;
		const plan = pos && blocks ? this.makePlan(pos.spine, blocks, engine, pos) : null;
		const at = pos && plan ? posToChunk(plan.chunks, pos) : null;
		if (pos && plan && !at) {
			// Nothing speakable after the start in its spine item (a selected trailing footnote): the book goes on.
			this.startAfter(book, engine, pos.spine);
			return;
		}
		if (!plan || !at) {
			// A primed server engine holds an element in the playing state.
			engine.stop();
			this.deps.notify(TEXT.nothing);
			return;
		}
		this.openSession(book, engine, plan, at, null, pushedFrom);
	}

	/** Start at the first chunk of the next spine item after `from` that has text; mounted ones without waiting. */
	private startAfter(book: EpubBook, engine: TtsEngine, from: number): void {
		const run = this.runId;
		const nothing = (): void => {
			engine.stop();
			this.deps.notify(TEXT.nothing);
		};
		let spine = from + 1;
		for (; spine < this.host.spineCount(); spine++) {
			if (this.skippedSpine(spine)) continue;
			const blocks = this.liveBlocks(spine);
			if (!blocks) break;
			const plan = this.makePlan(spine, blocks, engine, null);
			if (plan.chunks.length) {
				this.openSession(book, engine, plan, { index: 0, char: 0 }, null);
				return;
			}
		}
		const first = spine;
		void (async (): Promise<void> => {
			for (let i = first; i < this.host.spineCount(); i++) {
				if (this.skippedSpine(i)) continue;
				const plan = await this.loadPlan(i, book, engine, null);
				if (this.runId !== run || activeSession || this.host.book() !== book) return;
				if (plan && plan !== LOAD_FAILED && plan.chunks.length) {
					this.openSession(book, engine, plan, { index: 0, char: 0 }, null);
					return;
				}
			}
			nothing();
		})();
	}

	private openSession(book: EpubBook, engine: TtsEngine, plan: Plan, at: { index: number; char: number },
		pausedAs: PauseReason | null, pushed: { from: number; at: PillPush } | null = null,
		memory: FallbackMemory | null = null): void {
		this.pushedStop = null;
		const chunk = plan.chunks[at.index];
		const s: Session = {
			book, path: this.host.bookPath(), engine,
			status: "loading", pauseReason: null,
			plan, index: at.index, fromChar: at.char, char: at.char, word: null,
			wordPos: chunkToPos(chunk, at.char), token: 0, point: null,
			following: true, resyncDue: true, behind: false, pushedFrom: null, pushedAt: null, noPushOn: null, stalled: false, away: false, ahead: null, backgrounded: false,
			pending: null, ollamaNoticed: false, fb: freshFallback(memory), wordsExact: true,
		};
		if (pushed) {
			// Resumed on the page before the one shown: the page stays turned past the pill.
			s.pushedFrom = pushed.from;
			s.pushedAt = pushed.at;
		}
		this.session = s;
		setActiveSession(this);
		const settings = this.host.settings();
		this.settingsKey = this.settingsSignature();
		this.lastAutoTurn = this.host.settings().autoTurn;
		this.deps.painter.setMode(settings.highlight);
		if (this.root) this.deps.painter.setColours(this.root);
		this.highlightNotice(settings);
		if (pausedAs) {
			s.status = "paused";
			s.pauseReason = pausedAs;
			s.point = { index: at.index, char: at.char, resumable: false };
			this.paint(s, chunk, at.char, null);
		} else {
			this.deps.stopSample();
			this.playNotices(s, chunk.lang);
			this.speakCurrent(s, at.char);
		}
		this.render();
	}

	/** One-time Notices before sound starts: the price of a paid voice, and screen lock on phones. */
	private playNotices(s: Session, lang: string): void {
		const d = this.deps.device.get();
		if (s.engine.kind === "server" && d.source === "openrouter" && !d.priceNoticeShown) {
			const res = resolveProfile(this.env, lang);
			if (res.ok && res.profile.paid) {
				const model = findModel(cachedOpenRouterModels(this.deps.device), res.profile.model);
				this.deps.device.update({ priceNoticeShown: true });
				this.deps.notify(priceText(hourlyCostLabel(model)));
			}
		}
		if (this.deps.platform.mobile && s.engine.kind === "system"
			&& !(this.host.settings().keepAwake && this.deps.wakeLock())
			&& !this.deps.device.readCache<boolean>(SCREEN_LOCK_KEY, Number.MAX_SAFE_INTEGER)) {
			this.deps.device.writeCache(SCREEN_LOCK_KEY, true);
			this.deps.notify(TEXT.screenLock);
		}
	}

	/** Ollama's phonon model is English only: say so once per session, and keep reading. */
	private ollamaNotice(s: Session, chunk: SpeechChunk): void {
		if (s.ollamaNoticed || s.engine.kind !== "server") return;
		const d = this.deps.device.get();
		if (d.source !== "local" || d.local.preset !== "ollama") return;
		const lang = primaryLang(chunk.lang);
		if (!lang || lang === "und" || lang === "en") return;
		s.ollamaNoticed = true;
		this.deps.notify(TEXT.ollama);
	}

	/** The voice source is not set up: end the session and show the setup modal (no Notice). */
	private setupFailed(engine: TtsEngine | null, err: TtsError | null): void {
		this.stopSession(false);
		const seq = ++this.setupSeq;
		const fallback: SetupProblem = { reason: "no-endpoint", message: (err ? err.message.trim() : "") || TEXT.setup };
		const show = (problem: SetupProblem): void => {
			if (seq === this.setupSeq) this.deps.setup(problem);
		};
		if (!engine) {
			show({ reason: "unsupported", message: TEXT.setup });
			return;
		}
		void engine.availability().then(
			(a) => show(a.ok ? fallback : { reason: a.reason, message: a.message }),
			() => show(fallback),
		);
	}

	private highlightNotice(settings: ReadAloudSettings): void {
		if (settings.highlight === "off" || this.deps.painter.supported) return;
		if (this.deps.device.get().highlightNoticeShown) return;
		this.deps.device.update({ highlightNoticeShown: true });
		this.deps.notify(TEXT.highlight);
	}

	/** Rule a: the selection kept at pointerdown, or the live one. */
	private selectionStart(): TextPos | null {
		const kept = this.captured;
		this.captured = null;
		const fresh = kept && this.deps.now() - kept.at <= SELECTION_MAX_AGE_MS ? kept.range : null;
		const range = fresh ?? this.host.selectionRange();
		if (!range) return null;
		this.host.clearSelection();
		for (const spine of this.host.mountedSpines()) {
			const blocks = this.liveBlocks(spine);
			const hit = blocks && this.deps.positionOf(blocks, range.startContainer, range.startOffset);
			if (!hit) continue;
			// A selection that starts inside a word starts at that word.
			const block = blocks.find((b) => b.key === hit.blockKey);
			const word = block ? wordSpan(block.text, hit.char, block.lang) : null;
			const char = word && word.start < hit.char && hit.char < word.end ? word.start : hit.char;
			return { spine, blockKey: hit.blockKey, char };
		}
		return null;
	}

	/** Rule b: where reading aloud last stopped, when that sentence is on the visible page. */
	private lastStopStart(): TextPos | null {
		const path = this.host.bookPath();
		const stop = path ? this.deps.device.lastStop(path) : null;
		const place = this.host.place();
		if (!stop || !place || this.host.mountedSpines().indexOf(stop.spine) < 0) return null;
		const block = this.liveBlocks(stop.spine)?.find((b) => b.key === stop.blockKey);
		if (!block || fingerprint(block.text) !== stop.fp || stop.char >= block.text.length) return null;
		const starts = sentenceStarts(block.text, block.lang, block.verse);
		let start = 0;
		for (const st of starts) if (st <= stop.char) start = st;
		const page = this.pageOf(block, start);
		// The page was turned past the pill: the covered lines at the bottom of the page before were not heard.
		const pushed = this.pushedStop && this.pushedStop.path === path && this.pushedStop.spread === place.spread;
		if (page !== place.spread && !(pushed && page === place.spread - 1)) return null;
		if (page !== place.spread && this.pushedStop) this.resumePushedFrom = { from: page, at: this.pushedStop.at };
		return { spine: stop.spine, blockKey: stop.blockKey, char: stop.char };
	}

	/** Rule c: the first sentence that starts on the visible page, else the one that runs into it. */
	private firstOnPage(): TextPos | null {
		const place = this.host.place();
		if (!place) return null;
		const skipFootnotes = this.host.settings().skipFootnotes;
		const list: Array<{ spine: number; block: BlockDom }> = [];
		for (const spine of this.host.mountedSpines()) {
			if (this.host.isNavSpine(spine)) continue;
			for (const block of this.liveBlocks(spine) ?? []) {
				if (!(skipFootnotes && block.skipped)) list.push({ spine, block });
			}
		}
		const spread = place.spread;
		const pageCache = new Map<number, number>();
		const blockPage = (i: number): number => {
			let p = pageCache.get(i);
			if (p === undefined) {
				p = this.pageOf(list[i].block, 0);
				pageCache.set(i, p);
			}
			return p;
		};
		// A block with no rect takes the page of the next block that has one.
		const knownPage = (i: number): number => {
			for (let j = i; j < list.length; j++) {
				const p = blockPage(j);
				if (p >= 0) return p;
			}
			return Infinity;
		};
		// Pages grow with document order: find the first block that starts on or after the page.
		let lo = 0;
		let hi = list.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (knownPage(mid) < spread) lo = mid + 1;
			else hi = mid;
		}
		let before: TextPos | null = null;
		for (let i = Math.max(0, lo - 1); i < list.length; i++) {
			const { spine, block } = list[i];
			for (const st of sentenceStarts(block.text, block.lang, block.verse)) {
				const p = this.pageOf(block, st);
				if (p === spread) return { spine, blockKey: block.key, char: st };
				if (p > spread) return before;
				if (p >= 0) before = { spine, blockKey: block.key, char: st };
			}
		}
		return before;
	}

	/* ── Speaking ────────────────────────────────────────────────────────── */

	private speakCurrent(s: Session, fromChar = 0): void {
		this.clearTimer("stallTimer");
		// The voice to use may have changed (offline, a fallback, a return): that path speaks instead.
		if (this.reroute(s, fromChar)) return;
		const chunk = s.plan.chunks[s.index];
		const token = ++speakSeq;
		s.token = token;
		s.fromChar = fromChar;
		s.char = fromChar;
		s.word = null;
		s.point = null;
		s.pending = null;
		s.wordsExact = true;
		s.wordPos = chunkToPos(chunk, fromChar);
		// This speak already uses the current rate and volume: a pending restart would repeat words.
		this.clearTimer("restartTimer");
		this.ollamaNotice(s, chunk);
		const device = this.deps.device.get();
		const rate = this.clampRate(device.rate, s.engine);
		this.appliedRate = rate;
		s.engine.speak({ chunk, fromChar, rate, volume: device.volume, token }, this.callbacks);
		// A callback inside speak() may already have moved on, failed or paused.
		if (s.token !== token || this.session !== s) return;
		this.deps.painter.setMode(this.host.settings().highlight);
		this.paint(s, chunk, fromChar, null);
		if (s.status === "paused") return;
		if (s.plan.chunks.length - s.index - 1 <= AHEAD_WHEN_LEFT) this.aheadFor(s, s.plan.spine);
		this.prefetch(s);
		this.follow({ chunkStart: true });
	}

	private prefetch(s: Session): void {
		const list = s.plan.chunks.slice(s.index + 1, s.index + 1 + PREFETCH_COUNT);
		const ahead = s.ahead;
		const next = ahead && ahead.from === s.plan.spine && ahead.key === s.plan.key ? readyPlan(ahead) : null;
		if (next && !this.chapterStopsAt(s, next.spine)) {
			for (const chunk of next.chunks) {
				if (list.length >= PREFETCH_COUNT) break;
				list.push(chunk);
			}
		}
		s.engine.prefetch(list);
	}

	private chapterStopsAt(s: Session, spine: number): boolean {
		return this.sleep.kind === "chapter" && this.host.topLevelSection(spine) !== this.host.topLevelSection(s.plan.spine);
	}

	private makeCallbacks(): SpeakCallbacks {
		const byToken = (token: number): Session | null => {
			const s = this.session;
			return s && s.token === token ? s : null;
		};
		return {
			onStart: (token) => {
				const s = byToken(token);
				if (!s || s.status === "paused") return;
				s.status = "playing";
				s.pauseReason = null;
				s.stalled = false;
				this.clearTimer("stallTimer");
				this.fallbackStarted(s);
				this.startTick();
				this.render();
			},
			onWord: (token, start, end) => {
				const s = byToken(token);
				if (!s || s.status === "paused") return;
				this.clearTimer("stallTimer");
				const chunk = s.plan.chunks[s.index];
				s.wordsExact = s.engine.caps().wordEvents === "exact";
				s.char = start;
				s.word = { start, end };
				s.wordPos = chunkToPos(chunk, start);
				// While a skip collects presses, its target stays highlighted.
				if (this.skip) return;
				this.paint(s, chunk, start, s.word);
				this.follow();
			},
			onEnd: (token) => {
				const s = byToken(token);
				if (!s || s.status === "paused") return;
				this.clearTimer("stallTimer");
				this.onChunkEnd(s);
			},
			onStalled: (token, waiting) => {
				const s = byToken(token);
				if (!s || s.status === "paused") return;
				s.stalled = waiting;
				if (!waiting) this.clearTimer("stallTimer");
				else if (!s.fb.on && this.canFallBack(s)) this.armStall(s, token);
				this.render();
			},
			onPaused: (token) => {
				const s = byToken(token);
				if (!s || s.status === "paused") return;
				this.pauseSession("external");
			},
			onResumed: (token) => {
				const s = byToken(token);
				// Only a pause the engine holds in place can resume; any other point needs a new speak.
				if (!s || s.status !== "paused" || !s.point || !s.point.resumable) return;
				s.status = "playing";
				s.pauseReason = null;
				s.point = null;
				this.startTick();
				this.render();
			},
			onError: (token, err) => {
				const s = byToken(token);
				if (!s || s.status === "paused") return;
				this.clearTimer("stallTimer");
				if (this.systemFailed(s, err) || this.fallBack(s, err)) return;
				if (err.kind === "setup") {
					this.saveLastStop(s);
					this.setupFailed(s.engine, err);
				}
				else this.failSession(s, err);
			},
		};
	}

	private onChunkEnd(s: Session): void {
		const chunks = s.plan.chunks;
		// A probe found the chosen voice again: it reads from the next chunk on (skip presses still land).
		const skipped = s.fb.on && s.fb.on.returnDue && this.endFallback(s) ? this.takeSkip(s) : null;
		if (skipped) {
			this.restartAt(skipped, { play: true, seamless: true });
			return;
		}
		if (s.index + 1 >= chunks.length) {
			this.advanceSpine(s, "end", s.plan.spine);
			return;
		}
		// A settings change (skip footnotes, engine policy) applies from the next chunk on.
		if (s.plan.key !== this.planKey(s.engine)) {
			this.restartAt(chunkToPos(chunks[s.index + 1], 0), { seamless: true });
			return;
		}
		s.index++;
		this.speakCurrent(s);
	}

	/** Move to the first chunk of the next spine item that has text. */
	private advanceSpine(s: Session, why: "end" | "skip", from: number): void {
		const run = this.runId;
		const go = (next: Loaded): void => {
			if (!this.current(s, run)) return;
			s.stalled = false;
			s.pending = null;
			if (next === LOAD_FAILED) {
				this.failLoad(s);
				return;
			}
			if (!next) {
				if (why === "end") this.finishBook(s);
				else this.render();
				return;
			}
			if (why === "end" && this.chapterStopsAt(s, next.spine)) {
				this.sleepAtChapter(s, next);
				return;
			}
			if (why === "end") {
				// The natural continuation: no engine.stop(), which would drop what was prefetched.
				this.usePlan(s, next);
				s.index = 0;
				s.pauseReason = null;
				this.speakCurrent(s, 0);
				this.render();
				return;
			}
			this.restartAt(chunkToPos(next.chunks[0], 0));
		};
		const ahead = this.aheadFor(s, from);
		if (ahead.plan !== undefined) {
			go(ahead.plan);
			return;
		}
		s.pending = { after: from };
		if (s.status !== "paused") {
			s.stalled = true;
			this.render();
		}
		void ahead.job.then(go);
	}

	private sleepAtChapter(s: Session, next: Plan): void {
		this.halt(s);
		this.usePlan(s, next);
		s.index = 0;
		s.pending = null;
		this.setPaused(s, "sleep", { index: 0, char: 0, resumable: false });
		// The page still shows the chapter that ended: the book position must move to the pause point.
		const followed = s.following && this.host.settings().autoTurn;
		if (followed) {
			s.behind = true;
			s.resyncDue = true;
		}
		this.saveLastStop(s);
		if (followed) this.follow();
		this.sleep = OFF;
		this.paint(s, next.chunks[0], 0, null);
		this.deps.notify(TEXT.sleepChapter);
		this.render();
	}

	private finishBook(s: Session): void {
		this.deps.notify(TEXT.finished);
		// The book position moves to the end when the page could not follow (a hidden window); lastStop is cleared.
		this.saveLastStop(s);
		if (s.path) this.deps.device.setLastStop(s.path, null);
		this.stopSession(false);
	}

	/* ── Pause, resume, stop ─────────────────────────────────────────────── */

	private pauseSession(reason: PauseReason): void {
		const s = this.session;
		if (!s || s.status === "paused") return;
		const p = s.engine.pause();
		// A rate or volume change still waiting to restart: the paused sound has the old one.
		const stale = this.restartTimer !== null;
		this.clearTimer("restartTimer");
		// While the next spine item loads, the held sound is the clip that already ended: never resumable.
		const point = { index: s.index, char: p ? p.char : s.fromChar, resumable: !!p && p.resumable && !stale && !s.pending };
		if (!point.resumable) {
			this.runId++;
			// Nothing was being spoken, or the held sound is stale: make sure nothing starts later.
			if (!p || p.resumable) s.engine.stop();
		}
		this.setPaused(s, reason, point);
		this.saveLastStop(s);
		this.render();
	}

	private setPaused(s: Session, reason: PauseReason, point: Point): void {
		s.status = "paused";
		s.pauseReason = reason;
		s.stalled = false;
		s.point = point;
		s.char = point.char;
		s.wordPos = chunkToPos(s.plan.chunks[point.index], point.char);
		this.stopTick();
		this.clearTimer("stallTimer");
	}

	private failSession(s: Session, err: TtsError): void {
		this.halt(s);
		s.pending = null;
		const chunk = s.plan.chunks[s.index];
		this.setPaused(s, "error", { index: s.index, char: sentenceSpan(chunk, s.char).start, resumable: false });
		this.saveLastStop(s);
		const device = this.deps.device.get();
		this.deps.notify(errorText(err, this.deps.platform.mobile, device.source, device.local.endpoint, !!device.local.apiKeyId));
		this.render();
	}

	/** A spine item failed to load: pause with a Notice instead of waiting forever. P tries again. */
	private failLoad(s: Session): void {
		this.halt(s);
		s.ahead = null;
		s.pending = null;
		const chunk = s.plan.chunks[s.index];
		this.setPaused(s, "error", { index: s.index, char: sentenceSpan(chunk, s.char).start, resumable: false });
		this.saveLastStop(s);
		this.deps.notify(TEXT.loadFailed);
		this.render();
	}

	private resumePlayback(s: Session): void {
		// Skip presses made while the system voice of a fallback was paused survive the move off it.
		const fromFallback = !!s.fb.on;
		if (s.fb.on || s.fb.pending || s.fb.noReturn) {
			// A key or model changed behind the same setting, or a probe found the chosen voice again.
			this.checkConfig(s, false);
			// A play tap asks for the chosen voice once more, past the limit of returns. Before a due return
			// ends here: that return counts.
			if (s.fb.countedReturns >= MAX_RETURNS) s.fb.countedReturns = MAX_RETURNS - 1;
			if (s.fb.on && s.fb.on.returnDue) this.endFallback(s);
		}
		const engine = this.refreshEngine(s);
		if (!engine) return;
		// After refreshEngine: a fallback parked for a hidden page gets no probe that the park would drop at once.
		this.startProbe(s);
		// A fallback that waited for the page starts now; its real utterance inside this tap is the unlock.
		const waiting = s.fb.pending && this.systemNow() && this.canFallBack(s) ? s.fb.pending : null;
		if (!waiting) this.unlockSystem(engine);
		engine.prime();
		this.primeReturn(s);
		this.deps.stopSample();
		const point = s.point ?? { index: s.index, char: s.char, resumable: false };
		s.backgrounded = false;
		if (waiting) {
			// The fallback that waited for the page: the system voice starts inside this tap.
			this.enterFallback(s, waiting.cause, waiting.err, chunkToPos(s.plan.chunks[point.index], point.char));
			// The network fault may be long over: check now, not after a minute of listening.
			this.startProbe(s);
			return;
		}
		const pending = s.pending;
		if (pending) {
			// Paused while a spine item loaded: go where speech was heading, not back to the old chunk.
			s.pending = null;
			if ("at" in pending) {
				this.restartAt(pending.at, { play: true });
				return;
			}
			s.status = "loading";
			s.pauseReason = null;
			s.point = null;
			this.render();
			this.advanceSpine(s, "end", pending.after);
			return;
		}
		if (point.resumable && engine.resume()) {
			s.status = "playing";
			s.pauseReason = null;
			s.point = null;
			this.startTick();
			this.render();
			return;
		}
		const pos = chunkToPos(s.plan.chunks[point.index], point.char);
		this.playNotices(s, s.plan.chunks[point.index].lang);
		if (s.plan.key !== this.planKey(engine)) {
			this.restartAt((fromFallback ? this.takeSkip(s) : null) ?? pos, { play: true });
			return;
		}
		s.index = point.index;
		s.status = "loading";
		s.pauseReason = null;
		this.speakCurrent(s, point.char);
		this.render();
	}

	/** Re-resolve the engine before playing again: the device source may have changed. */
	private refreshEngine(s: Session): TtsEngine | null {
		const engine = this.engineFor(s);
		if (!engine) {
			this.setupFailed(null, null);
			return null;
		}
		if (engine !== s.engine) {
			this.parkFallback(s, engine);
			s.engine.stop();
			s.engine = engine;
			if (s.point) s.point.resumable = false;
		}
		return engine;
	}

	private stopSession(save: boolean): void {
		const s = this.session;
		if (!s) return;
		if (save) this.saveLastStop(s);
		const place = save ? this.host.place() : null;
		this.pushedStop = place && s.pushedFrom !== null && s.pushedAt && place.spread === s.pushedFrom + 1
			? { path: s.path, spread: place.spread, at: s.pushedAt } : null;
		this.runId++;
		s.engine.stop();
		this.deps.painter.clear(this);
		this.clearTimers();
		this.skip = null;
		this.showing = false;
		this.session = null;
		if (activeSession === this) setActiveSession(null);
		this.sleep = OFF;
		this.render();
	}

	/** Abandon in-flight work and silence the engine. */
	private halt(s: Session): void {
		this.runId++;
		s.engine.stop();
		s.stalled = false;
	}

	/** Like halt(), but a speak() follows at once: keep the audio path open (needed behind a locked screen). */
	private hush(s: Session): void {
		this.runId++;
		if (s.engine.hush) s.engine.hush();
		else s.engine.stop();
		s.stalled = false;
	}

	/* ── Fallback to the system voice ────────────────────────────────────── */

	/** A phone with a hidden page must not start system speech (see onVisibilityChange). */
	private systemNow(): boolean {
		return this.deps.fallback.systemUsable() && !(this.deps.platform.mobile && documentHidden());
	}

	/** The engine to speak with now: the system engine while a fallback reads, else the chosen one. */
	private engineFor(s: Session): TtsEngine | null {
		const main = this.deps.resolveEngine(this.env);
		if (!hasFallback(this.deps.device.get().source)) return main;
		if (!main || !s.fb.on || s.fb.noSystem || !this.systemNow()) return main;
		return this.deps.fallback.system(this.env) ?? main;
	}

	/** The chosen voice speaks and the system voice could take over. */
	private canFallBack(s: Session): boolean {
		if (!hasFallback(this.deps.device.get().source) || s.fb.noSystem) return false;
		const main = this.deps.resolveEngine(this.env);
		return !!main && s.engine === main && this.deps.fallback.systemUsable();
	}

	/** First step of speakCurrent: offline before a request, or a switch that is due. True: that path spoke. */
	private reroute(s: Session, fromChar: number): boolean {
		if (!s.fb.on && !hasFallback(this.deps.device.get().source)) return false;
		const chunk = s.plan.chunks[s.index];
		const at = chunkToPos(chunk, fromChar);
		if (!s.fb.on && !this.deps.fallback.online() && !s.engine.hasAudio(chunk.id) && this.canFallBack(s)) {
			return this.fallBack(s, { kind: "network", message: "" }, at);
		}
		const want = this.engineFor(s);
		if (!want || want === s.engine) return false;
		this.parkFallback(s, want);
		this.switchEngine(s, want, at);
		return true;
	}

	/** The chosen voice failed (or stalled, or the device is offline): read on with the system voice. */
	private fallBack(s: Session, err: TtsError, pos: TextPos | null = null): boolean {
		if (err.kind === "not-allowed" || err.kind === "setup" || !this.canFallBack(s)) return false;
		// A key or model changed since the last fallback: its memory no longer applies.
		this.checkConfig(s, false);
		const f = s.fb;
		const cause = fallbackCause(err);
		// A failure, one that waits for the page too, starts the hold of L1 again.
		f.stableMs = 0;
		// A failed return doubles the wait.
		if (f.returns > 0) f.waitMs = Math.min(2 * f.waitMs, WAIT_MAX_MS);
		if (cause === "refused" || err.kind === "engine") f.noReturn = true;
		const at = pos ?? this.failPos(s);
		if (this.systemNow()) {
			this.enterFallback(s, cause, err, at);
			return true;
		}
		// A phone in the background: no system speech now. Pause; P on the shown page starts the system voice.
		f.pending = { cause, err };
		this.halt(s);
		s.pending = null;
		const point = posToChunk(s.plan.chunks, at);
		this.setPaused(s, "external", { index: point ? point.index : s.index, char: point ? point.char : 0, resumable: false });
		s.backgrounded = true;
		this.saveLastStop(s);
		this.render();
		return true;
	}

	private enterFallback(s: Session, cause: FallbackCause, err: TtsError, pos: TextPos): void {
		const f = s.fb;
		f.on = { cause, err, returnDue: false, notBefore: cause === "rate" ? this.deps.now() + f.waitMs : 0 };
		f.pending = null;
		f.sysTries = 0;
		f.leftMs = f.waitMs;
		// Shown when the system voice starts, not before: a voice that fails to start gets the paused text alone.
		f.noticeDue = true;
		const sys = this.deps.fallback.system(this.env);
		if (sys) this.switchEngine(s, sys, pos);
	}

	private switchEngine(s: Session, engine: TtsEngine, pos: TextPos): void {
		s.engine.stop();
		s.engine = engine;
		if (s.point) s.point.resumable = false;
		this.clearTimer("stallTimer");
		this.restartAt(this.takeSkip(s) ?? pos, { play: true, seamless: s.status === "playing" });
	}

	/** Skip presses not yet applied (the 350 ms window) survive a switch or a return. */
	private takeSkip(s: Session): TextPos | null {
		const k = this.skip;
		if (!k || k.plan !== s.plan || k.presses === 0 || k.target.clamped === "end") return null;
		this.clearTimer("skipTimer");
		this.skip = null;
		return chunkToPos(k.plan.chunks[k.target.index], k.target.char);
	}

	/** Where the system voice starts after a failure: the sentence of the last word heard. */
	private failPos(s: Session): TextPos {
		const chunk = s.plan.chunks[s.index];
		let start = sentenceSpan(chunk, s.char).start;
		// Estimated word times can run ahead of the sound near a sentence start.
		if (!s.wordsExact && start > 0 && s.char - start < NEAR_START_CHARS) start = sentenceSpan(chunk, start - 1).start;
		return chunkToPos(chunk, start);
	}

	/** The engine changes away from the system voice of a fallback without a return: keep it for later. */
	private parkFallback(s: Session, engine: TtsEngine): void {
		const on = s.fb.on;
		if (!on || engine.kind === "system") return;
		s.fb.pending = { cause: on.cause, err: on.err };
		s.fb.on = null;
		this.cancelProbe();
	}

	/** Back to the chosen voice after a good probe. The caller moves speech. False: nothing changed. */
	private endFallback(s: Session): boolean {
		const on = s.fb.on;
		const main = this.deps.resolveEngine(this.env);
		if (!on || !main) return false;
		const f = s.fb;
		f.on = null;
		f.returns++;
		if (on.cause !== "rate") f.countedReturns++;
		f.leftMs = f.waitMs;
		f.stableMs = 0;
		this.cancelProbe();
		this.clearTimer("stallTimer");
		if (main !== s.engine) {
			s.engine.stop();
			s.engine = main;
			if (s.point) s.point.resumable = false;
		}
		return true;
	}

	/** The system voice failed while it read a fallback. True: handled here. */
	private systemFailed(s: Session, err: TtsError): boolean {
		const on = s.fb.on;
		if (!on || s.engine.kind !== "system") return false;
		if (err.kind === "not-allowed") {
			// The tap resumes on the system voice inside the gesture.
			this.failSession(s, err);
			return true;
		}
		if (err.kind !== "setup" && this.deps.platform.mobile && s.fb.sysTries === 0) {
			// A phone may ignore speech outside a tap: one tap tries the system voice again.
			s.fb.sysTries = 1;
			this.failSession(s, { kind: "not-allowed", message: err.message });
			return true;
		}
		s.fb.noSystem = true;
		s.fb.on = null;
		this.cancelProbe();
		this.failSession(s, on.err);
		return true;
	}

	/** onStart: the system voice of a fallback speaks (its Notice), or the chosen voice works again. */
	private fallbackStarted(s: Session): void {
		const f = s.fb;
		if (f.on && s.engine.kind === "system") {
			f.sysTries = 0;
			if (f.noticeDue) {
				f.noticeDue = false;
				const text = fallbackText(f.on.err);
				if (!f.noticed.includes(text)) {
					f.noticed.push(text);
					this.deps.notify(text);
				}
			}
		} else if (f.pending && s.engine.kind !== "system") {
			f.pending = null;
		}
	}

	private armStall(s: Session, token: number): void {
		this.clearTimer("stallTimer");
		const chunk = s.plan.chunks[s.index];
		const limit = STALL_FALLBACK_MS + STALL_PER_CHAR_MS * (chunk ? chunk.text.length : 0);
		this.stallTimer = window.setTimeout(() => {
			this.stallTimer = null;
			if (s.token !== token || !this.alive(s) || s.status === "paused" || !s.stalled) return;
			// A phone with a hidden page cannot start the system voice: a slow clip may still arrive and play.
			if (!this.systemNow()) return;
			this.fallBack(s, { kind: "timeout", message: "" });
		}, limit);
	}

	/** A reachability check for a return; it costs no speech request. */
	private startProbe(s: Session): void {
		const now = this.deps.now();
		if (this.probe || !s.fb.on || activeSession !== this || !this.alive(s)) return;
		// A key pasted again under the same secret id counts even when no probe may run (a refused key).
		if (now - this.fbConfigAt >= PROBE_GAP_MS && this.deps.fallback.online()) {
			this.fbConfigAt = now;
			if (this.checkConfig(s, true)) return;
		}
		const f = s.fb;
		const on = f.on;
		if (!on || on.returnDue || f.noReturn) return;
		if (on.cause !== "rate" && f.countedReturns >= MAX_RETURNS) return;
		if (now < on.notBefore || now - f.lastProbeAt < PROBE_GAP_MS || !this.deps.fallback.online()) return;
		const handle = this.deps.fallback.probe(this.env);
		if (!handle) return;
		f.lastProbeAt = now;
		this.probe = { s, handle };
		void handle.done.then((result) => this.probeDone(s, handle, on, result));
	}

	private probeDone(s: Session, handle: SourceProbe, on: FallbackOn, result: ProbeResult): void {
		if (!this.probe || this.probe.handle !== handle) return;
		this.probe = null;
		if (!this.alive(s) || s.fb.on !== on) return;
		if (result === "ok") {
			on.returnDue = true;
			return;
		}
		s.fb.waitMs = Math.min(2 * s.fb.waitMs, WAIT_MAX_MS);
		s.fb.leftMs = s.fb.waitMs;
	}

	private cancelProbe(): void {
		const p = this.probe;
		this.probe = null;
		if (p) p.handle.cancel();
	}

	/** A changed key, secret or model clears the fallback memory (the Notices shown too) and tries the chosen
	 *  voice again. `restart`: move a playing fallback to the chosen voice here. True: the memory was reset. */
	private checkConfig(s: Session, restart: boolean): boolean {
		const f = s.fb;
		if (!hasFallback(this.deps.device.get().source)) return false;
		const key = this.deps.fallback.configKey(this.env);
		if (!f.on && !f.pending && !f.noReturn) {
			// M2 outside a fallback (after a return, or before the first): every change forgets the texts shown,
			// also one that is changed back before the next failure.
			if (key !== this.fbConfig) f.noticed = [];
			this.fbConfig = key;
			return false;
		}
		if (key === this.fbConfig) return false;
		this.fbConfig = key;
		const wasOn = !!f.on;
		s.fb = freshFallback({ noticed: [], noReturn: false, returns: 0, countedReturns: 0, waitMs: WAIT_MS });
		this.cancelProbe();
		const main = this.deps.resolveEngine(this.env);
		if (restart && wasOn && main && main !== s.engine && s.status !== "paused") this.switchEngine(s, main, s.wordPos);
		return true;
	}

	/** R1: inside a play gesture, let the system voice speak later outside a tap (iPhone, iPad). */
	private unlockSystem(engine: TtsEngine): void {
		if (!hasFallback(this.deps.device.get().source) || engine.kind === "system") return;
		const s = this.session;
		if (s && s.status === "playing" && s.engine.kind !== "system") return;
		if (!this.deps.fallback.online()) return;
		this.deps.fallback.unlockSystem(this.env);
	}

	/** While the system voice reads a fallback, keep the chosen voice primed for a return outside a gesture. */
	private primeReturn(s: Session): void {
		if (!s.fb.on || s.engine.kind !== "system" || !hasFallback(this.deps.device.get().source)) return;
		this.deps.resolveEngine(this.env)?.prime();
	}

	/* ── Moving speech ───────────────────────────────────────────────────── */

	/** The one way to move speech. Paused sessions only move the pause point. */
	private restartAt(to: TextPos, opts: MoveOpts = {}): void {
		const s = this.session;
		if (!s) return;
		// A move after a good probe goes back to the chosen voice first; skip presses still land.
		const pos = s.fb.on && s.fb.on.returnDue && this.endFallback(s) ? this.takeSkip(s) ?? to : to;
		const play = opts.play ?? s.status !== "paused";
		const seamless = !!opts.seamless && s.status === "playing";
		if (play) this.hush(s);
		else this.halt(s);
		s.pending = null;
		const plan = this.planFor(s, pos);
		if (plan) {
			this.land(s, plan, pos, play, seamless);
			return;
		}
		s.pending = { at: pos };
		if (play) {
			if (seamless) s.stalled = true;
			else s.status = "loading";
			s.pauseReason = null;
			this.render();
		}
		const run = this.runId;
		void this.loadPlan(pos.spine, s.book, s.engine, pos).then((loaded) => {
			if (!this.current(s, run)) return;
			s.pending = null;
			if (loaded === LOAD_FAILED) this.failLoad(s);
			else if (loaded) this.land(s, loaded, pos, play, seamless);
			else if (play) this.setPausedHere(s);
		});
	}

	private land(s: Session, plan: Plan, pos: TextPos, play: boolean, seamless: boolean): void {
		s.pending = null;
		const at = posToChunk(plan.chunks, pos);
		if (!at) {
			// Nothing speakable after `pos` in its spine item: continue with the next one.
			if (play) {
				s.status = seamless ? "playing" : "loading";
				s.pauseReason = null;
			}
			this.advanceSpine(s, play ? "end" : "skip", plan.spine);
			return;
		}
		this.usePlan(s, plan);
		s.index = at.index;
		s.stalled = false;
		if (play) {
			if (!seamless) s.status = "loading";
			s.pauseReason = null;
			this.speakCurrent(s, at.char);
		} else {
			this.setPaused(s, s.pauseReason ?? "user", { index: at.index, char: at.char, resumable: false });
			this.paint(s, plan.chunks[at.index], at.char, null);
			this.saveLastStop(s);
		}
		this.render();
	}

	/** Loading failed: keep the session, paused where it was. */
	private setPausedHere(s: Session): void {
		s.engine.stop();
		this.setPaused(s, "user", { index: s.index, char: s.char, resumable: false });
		this.render();
	}

	private usePlan(s: Session, plan: Plan): void {
		if (plan === s.plan) return;
		s.plan = plan;
		if (s.ahead && s.ahead.plan === plan) s.ahead = null;
	}

	/** A plan that holds `pos`, without waiting. Null when the spine item must be loaded. */
	private planFor(s: Session, pos: TextPos): Plan | null {
		const key = this.planKey(s.engine);
		const ahead = readyPlan(s.ahead);
		for (const plan of [s.plan, ahead]) {
			if (!plan || plan.spine !== pos.spine || plan.key !== key) continue;
			const at = posToChunk(plan.chunks, pos);
			// A server voice without audio for that chunk starts faster from a fresh single-sentence chunk.
			const slow = at && at.char !== 0 && s.engine.kind === "server" && !s.engine.hasAudio(plan.chunks[at.index].id);
			if (at && !slow) return plan;
		}
		const blocks = this.liveBlocks(pos.spine);
		return blocks ? this.makePlan(pos.spine, blocks, s.engine, pos) : null;
	}

	private planKey(engine: TtsEngine): string {
		const policy = engine.policy();
		return `${engine.kind}|${policy.maxChars}|${policy.mergeUpTo}|${this.host.settings().skipFootnotes ? 1 : 0}`;
	}

	private makePlan(spine: number, blocks: readonly BlockInfo[], engine: TtsEngine, from: TextPos | null): Plan {
		const chunks = buildChunks(blocks, engine.policy(), {
			from: from ? { blockKey: from.blockKey, char: from.char } : undefined,
			skipFootnotes: this.host.settings().skipFootnotes,
		});
		return { spine, key: this.planKey(engine), chunks, blocks };
	}

	private async loadPlan(spine: number, book: EpubBook, engine: TtsEngine, from: TextPos | null): Promise<Loaded> {
		try {
			const live = this.liveBlocks(spine);
			if (live) return this.makePlan(spine, live, engine, from);
			const root = await this.host.spineRoot(spine, book);
			if (!root || this.host.book() !== book) return null;
			return this.makePlan(spine, this.deps.blocks(root, spine, this.host.bookLanguage()), engine, from);
		} catch {
			return LOAD_FAILED;
		}
	}

	/** The next spine item after `from`, extracted once for each plan key. */
	private aheadFor(s: Session, from: number): Ahead {
		const key = this.planKey(s.engine);
		if (s.ahead && s.ahead.from === from && s.ahead.key === key) return s.ahead;
		const engine = s.engine;
		const ahead: Ahead = { from, key, plan: undefined, job: Promise.resolve(null) };
		ahead.job = this.findPlanAfter(s, from, engine).then((plan) => plan, (): Loaded => LOAD_FAILED).then((plan) => {
			ahead.plan = plan;
			return plan;
		});
		s.ahead = ahead;
		return ahead;
	}

	/** Not read on into: the contents page, and a notes file outside the reading order when footnotes are skipped. */
	private skippedSpine(spine: number): boolean {
		return this.host.isNavSpine(spine) || (this.host.settings().skipFootnotes && !!this.host.isNonLinearSpine?.(spine));
	}

	/** A spine item that fails to load is skipped; only when nothing after it loads is that a failure. */
	private async findPlanAfter(s: Session, from: number, engine: TtsEngine): Promise<Loaded> {
		let failed = false;
		for (let spine = from + 1; spine < this.host.spineCount(); spine++) {
			if (this.skippedSpine(spine)) continue;
			const plan = await this.loadPlan(spine, s.book, engine, null);
			if (!this.alive(s)) return null;
			if (plan === LOAD_FAILED) failed = true;
			else if (plan && plan.chunks.length) return plan;
		}
		return failed ? LOAD_FAILED : null;
	}

	/* ── Skip ────────────────────────────────────────────────────────────── */

	private skipBy(direction: 1 | -1): void {
		const s = this.session;
		if (!s) return;
		if (!this.skip || this.skip.plan !== s.plan) {
			const base = s.status === "paused" && s.point ? { index: s.point.index, char: s.point.char } : { index: s.index, char: s.char };
			this.skip = { plan: s.plan, base, presses: 0, target: { ...base, clamped: null } };
		}
		const k = this.skip;
		k.presses += direction;
		const seconds = k.presses * this.host.settings().skipSeconds;
		const cps = CHARS_PER_SECOND * this.clampRate(this.deps.device.get().rate, s.engine);
		k.target = k.presses === 0 ? { ...k.base, clamped: null } : skipTarget(s.plan.chunks, k.base, seconds, cps);
		const chunk = s.plan.chunks[k.target.index];
		if (chunk) this.paint(s, chunk, k.target.char, null);
		this.clearTimer("skipTimer");
		this.skipTimer = window.setTimeout(() => this.applySkip(s), SKIP_WINDOW_MS);
	}

	private applySkip(s: Session): void {
		this.skipTimer = null;
		const k = this.skip;
		this.skip = null;
		if (!k || !this.alive(s) || k.plan !== s.plan || k.presses === 0) return;
		if (k.target.clamped === "end" && k.presses > 0) {
			this.advanceSpine(s, "skip", s.plan.spine);
			return;
		}
		this.restartAt(chunkToPos(s.plan.chunks[k.target.index], k.target.char));
	}

	/* ── Speed, volume, sleep, device changes ────────────────────────────── */

	private rateRange(engine: TtsEngine | null): { min: number; max: number } {
		if (!engine) return { min: RATE_MIN, max: RATE_MAX };
		const r = engine.caps().rate;
		return { min: Math.max(RATE_MIN, r.min), max: Math.min(RATE_MAX, r.max) };
	}

	private clampRate(rate: number, engine: TtsEngine | null): number {
		const r = this.rateRange(engine);
		return clamp(rate, r.min, r.max);
	}

	/** The engine whose speed range the saved speed follows: the chosen voice while the system voice stands in. */
	private rateEngine(s: Session | null): TtsEngine | null {
		if (!s) return null;
		if (s.fb.on && s.engine.kind === "system") return this.deps.resolveEngine(this.env) ?? s.engine;
		return s.engine;
	}

	/** The speeds the pill offers: the chosen voice's, narrowed to the system voice's while it stands in. */
	private shownRange(s: Session | null): { min: number; max: number } {
		const chosen = this.rateRange(this.rateEngine(s));
		if (!s) return chosen;
		const now = this.rateRange(s.engine);
		return { min: Math.max(chosen.min, now.min), max: Math.min(chosen.max, now.max) };
	}

	private applyRate(raw: number): void {
		const s = this.session;
		const chosen = this.rateEngine(s);
		const rate = this.clampRate(Math.round(raw * 20) / 20, chosen);
		const old = this.deps.device.get().rate;
		if (rate !== old) {
			// The engine reading now gets its own clamp of the saved speed (the system voice of a fallback).
			const heard = this.clampRate(rate, s ? s.engine : null);
			const standIn = !!s && chosen !== s.engine;
			// A speed the system voice cannot read at keeps the saved speed for the return, whatever was chosen before.
			if (!standIn || heard === rate) {
				// onDeviceChange runs inside update(): it must not apply the same rate a second time.
				if (s) this.appliedRate = heard;
				this.deps.device.update({ rate });
				// A speed the system voice already reads at needs no restart.
				const same = standIn && !!s && heard === this.clampRate(old, s.engine);
				if (s && !same && s.engine.setRate(heard) === "restart") this.needRestart(s);
			}
		}
		this.render();
	}

	private nudgeVolume(direction: 1 | -1): boolean {
		const s = this.session;
		if (!s || this.deps.platform.os === "ios" || !s.engine.caps().volume) return false;
		const volume = clamp(Math.round((this.deps.device.get().volume + direction * 0.1) * 10) / 10, 0, 1);
		this.deps.device.update({ volume });
		this.showFlash(`Volume ${Math.round(volume * 100)}%`);
		if (s.engine.setVolume(volume) === "restart") this.needRestart(s);
		return true;
	}

	/** The engine cannot apply a new rate or volume to the current sound. */
	private needRestart(s: Session): void {
		if (s.status === "paused") {
			this.staleSound(s);
			return;
		}
		this.clearTimer("restartTimer");
		this.restartTimer = window.setTimeout(() => {
			this.restartTimer = null;
			if (!this.alive(s) || s.status === "paused") return;
			this.restartHere(s);
		}, RESTART_DEBOUNCE_MS);
	}

	/** Restart where speech is now, or where a pending move is heading (wordPos is still the old place). */
	private restartHere(s: Session): void {
		const p = s.pending;
		if (p) {
			// A natural advance speaks with the current settings once its spine item loads.
			if ("at" in p) this.restartAt(p.at);
			return;
		}
		this.restartAt(s.wordPos);
	}

	private showFlash(text: string): void {
		this.flash = text;
		this.clearTimer("flashTimer");
		this.flashTimer = window.setTimeout(() => {
			this.flashTimer = null;
			this.flash = null;
			this.render();
		}, FLASH_MS);
		this.render();
	}

	private setSleep(choice: SleepChoice): void {
		this.sleep = choice;
		if (choice.kind === "minutes") {
			this.sleepLeftMs = choice.minutes * 60_000;
			this.deps.notify(sleepSetText(choice.minutes));
		} else if (choice.kind === "chapter") {
			this.deps.notify(TEXT.sleepSetChapter);
			const s = this.session;
			if (s && s.status !== "paused") this.prefetch(s);
		}
		this.render();
	}

	/** A synced setting changed in the settings page or a picker. */
	settingsChanged(): void {
		this.deps.painter.setMode(this.host.settings().highlight);
		const key = this.settingsSignature();
		const changed = key !== this.settingsKey;
		this.settingsKey = key;
		const s = this.session;
		const autoTurn = this.host.settings().autoTurn;
		const turnedOn = autoTurn && !this.lastAutoTurn;
		this.lastAutoTurn = autoTurn;
		// A new model during a fallback: the fallback memory goes and the chosen voice is tried at once.
		const engine = s ? s.engine : null;
		if (s && changed) this.checkConfig(s, true);
		// The OpenRouter model and voices are synced settings; they matter only while that source speaks.
		// A fallback that checkConfig just moved to the server voice already speaks with them.
		if (s && changed && s.engine === engine && s.engine.kind === "server" && this.deps.device.get().source === "openrouter") {
			if (s.status === "paused") this.staleSound(s);
			else {
				this.playNotices(s, s.plan.chunks[s.index].lang);
				this.restartHere(s);
				return;
			}
		}
		if (s && turnedOn) {
			// As userToggleAutoTurn: nothing followed while turns were off.
			s.following = true;
			s.resyncDue = true;
			this.follow();
			this.updateAway(s);
		}
		if (s) this.repaint(s);
		this.render();
	}

	private settingsSignature(): string {
		const r = this.host.settings();
		return JSON.stringify([r.openrouterModel, r.openrouterVoices]);
	}

	/** The parts of the device settings that choose the engine or the voice. */
	private deviceSignature(): string {
		const d = this.deps.device.get();
		return JSON.stringify([d.source, d.systemVoices, d.local, d.openrouterKeyId, d.useStream]);
	}

	private onDeviceChange(): void {
		const key = this.deviceSignature();
		const s = this.session;
		// The settings page writes the rate straight to the device store: apply it to the playing sound.
		if (s) {
			const rate = this.clampRate(this.deps.device.get().rate, s.engine);
			if (rate !== this.appliedRate) {
				this.appliedRate = rate;
				if (s.engine.setRate(rate) === "restart") this.needRestart(s);
			}
		}
		if (key === this.deviceKey || !s) {
			// Rate or volume, maybe from another view: keep this pill current.
			this.deviceKey = key;
			this.render();
			return;
		}
		this.deviceKey = key;
		if (!hasFallback(this.deps.device.get().source)) {
			// A source without a fallback: nothing of the old fallback applies, also after a return.
			if (s.fb.on || s.fb.pending || s.fb.noReturn || s.fb.returns > 0 || s.fb.noticed.length > 0) {
				this.cancelProbe();
				this.clearTimer("stallTimer");
				s.fb = freshFallback();
			}
		} else this.checkConfig(s, false);
		const engine = this.engineFor(s);
		if (engine && engine !== s.engine) this.parkFallback(s, engine);
		if (engine !== s.engine) s.engine.stop();
		if (!engine) {
			this.saveLastStop(s);
			this.setupFailed(null, null);
			return;
		}
		s.engine = engine;
		if (s.status === "paused") {
			this.staleSound(s);
			this.render();
			return;
		}
		this.playNotices(s, s.plan.chunks[s.index].lang);
		this.restartHere(s);
	}

	/** The paused sound no longer matches the settings: drop it so nothing (not even the OS) resumes it. */
	private staleSound(s: Session): void {
		if (s.point && s.point.resumable) this.halt(s);
		if (s.point) s.point.resumable = false;
	}

	/* ── Follow, away, painting ──────────────────────────────────────────── */

	/** Turn the page to the spoken word. Never awaits navigation; never runs inside a reader hook. */
	private follow(opts: { chunkStart?: boolean; force?: boolean } = {}): void {
		const s = this.session;
		if (!s) return;
		// The voice reached the page the user turned to: follow again (not inside the 400 ms after a turn).
		if (!s.following && this.relockTimer === null && this.host.settings().autoTurn) this.relock(s);
		if (!s.following || (!opts.force && !this.host.settings().autoTurn)) {
			this.updateAway(s);
			return;
		}
		this.setAway(s, false);
		if (!this.host.canAutoTurn() || documentHidden()) {
			s.resyncDue = true;
			s.behind = true;
			return;
		}
		const pos = s.wordPos;
		if (this.host.mountedSpines().indexOf(pos.spine) < 0) {
			if (opts.chunkStart || opts.force || s.resyncDue) this.showVoiceSpine(s);
			return;
		}
		const range = this.rangeAt(pos);
		const page = range ? this.host.pageOfRange(range) : -1;
		const place = this.host.place();
		if (page < 0 || !place) {
			s.resyncDue = true;
			s.behind = true;
			return;
		}
		s.resyncDue = false;
		s.behind = false;
		if (s.noPushOn !== page) s.noPushOn = null;
		// The pill turn holds while the voice reads on from it, on its page or the next. Back before it on its
		// page (a skip back), it holds only for a word that was under the pill too.
		const p = s.pushedAt;
		const from = s.pushedFrom;
		if (from === null || !p
			|| (page !== from + 1 && (page !== from || !(this.atOrAfter(s, p.pos) || this.coveredWhenPushed(s, p))))) {
			s.pushedFrom = null;
			s.pushedAt = null;
		}
		let target = page;
		if (s.pushedFrom === page && place.spread === page + 1) {
			// Already turned past the pill: stay until the voice reaches this page.
			target = page + 1;
		} else if (page === place.spread && page + 1 < place.pages && page !== s.noPushOn) {
			// The spoken word is on the shown page but under the player pill (phones): show the next page. While the
			// page still moves there, the word's rect is where it was: the next word decides.
			const word = place.settled === false ? null : this.underPill(s);
			if (word) {
				target = page + 1;
				s.pushedFrom = page;
				s.pushedAt = { pos: { ...s.wordPos }, top: word.top, left: word.left };
			}
		}
		if (target !== place.spread) {
			void this.host.turnTo(target, place.token).catch(() => {
				if (!this.alive(s)) return;
				s.resyncDue = true;
				s.behind = true;
			});
		}
	}

	/** The spoken word is at or after `at` in reading order. */
	private atOrAfter(s: Session, at: TextPos): boolean {
		const pos = s.wordPos;
		if (pos.spine !== at.spine) return pos.spine > at.spine;
		if (pos.blockKey === at.blockKey) return pos.char >= at.char;
		const a = s.plan.blocks.findIndex((b) => b.key === pos.blockKey);
		const b = s.plan.blocks.findIndex((x) => x.key === at.blockKey);
		return a >= 0 && b >= 0 && a > b;
	}

	/** The spoken word's rect (or the word at `pos`) when it is under the player pill, moved back by (dx, dy) first. */
	private underPill(s: Session, dx = 0, dy = 0, pos = s.wordPos): DOMRect | null {
		const pill = this.ui.pillRect?.() ?? null;
		if (!pill) return null;
		const range = this.rangeAt(pos);
		const word = (range && this.deps.firstRect(range)) ?? undefined;
		return word && word.bottom - dy > pill.top && word.top - dy < pill.bottom
			&& word.right - dx > pill.left && word.left - dx < pill.right ? word : null;
	}

	/** The spoken word would be under the pill with the pill turn's page shown. Since the turn, the page has moved
	 *  (sideways in columns, up in vertical flow): the pill-turn word shows by how much. */
	private coveredWhenPushed(s: Session, p: PillPush): boolean {
		const range = this.rangeAt(p.pos);
		const ref = range ? this.deps.firstRect(range) : null;
		return !!ref && !!this.underPill(s, ref.left - p.left, ref.top - p.top);
	}

	private showVoiceSpine(s: Session): void {
		if (this.showing) return;
		this.showing = true;
		s.resyncDue = false;
		const done = (ok: boolean): void => {
			this.showing = false;
			if (!this.alive(s)) return;
			if (!ok) s.resyncDue = true;
			s.behind = !ok;
		};
		void this.host.showSpine(s.wordPos.spine, () => this.wordRect(s), s.book).then(done, () => done(false));
	}

	private scheduleFollow(): void {
		if (this.followTimer !== null) return;
		this.followTimer = window.setTimeout(() => {
			this.followTimer = null;
			const s = this.session;
			if (!s || !this.alive(s)) return;
			this.repaint(s);
			this.follow();
		}, 0);
	}

	/** Following comes back when the user's page shows the spoken word. */
	private relock(s: Session, provisional = false): void {
		if (s.following || !this.voiceVisible(s)) return;
		s.following = true;
		// The user turned to the page whose spoken word is under the pill: do not push it away again.
		s.noPushOn = provisional || this.underPill(s) ? this.host.place()?.spread ?? null : null;
	}

	private updateAway(s: Session): void {
		const following = s.following && this.host.settings().autoTurn;
		this.setAway(s, !following && !this.voiceVisible(s));
	}

	private setAway(s: Session, away: boolean): void {
		if (s.away === away) return;
		s.away = away;
		this.render();
	}

	private voiceVisible(s: Session): boolean {
		if (this.host.mountedSpines().indexOf(s.wordPos.spine) < 0) return false;
		const range = this.rangeAt(s.wordPos);
		const place = this.host.place();
		return !!range && !!place && this.host.pageOfRange(range) === place.spread;
	}

	private returnToVoice(): void {
		const s = this.session;
		if (!s) return;
		this.host.markReturnPoint();
		s.following = true;
		s.resyncDue = true;
		this.follow({ force: true });
		this.updateAway(s);
	}

	private repaint(s: Session): void {
		const index = s.status === "paused" && s.point ? s.point.index : s.index;
		const chunk = s.plan.chunks[index];
		if (chunk) this.paint(s, chunk, s.char, s.status === "paused" ? null : s.word);
	}

	private paint(s: Session, chunk: SpeechChunk, char: number, word: { start: number; end: number } | null): void {
		if (this.session !== s) return;
		const visible = this.host.isShown() && this.host.mountedSpines().indexOf(chunk.spine) >= 0;
		const sentence = sentenceSpan(chunk, char);
		const sentenceRange = visible ? this.chunkRange(chunk, sentence.start, sentence.end) : null;
		// Estimated word times drift from the sound: then the sentence alone is painted.
		const exact = !!word && s.engine.caps().wordEvents === "exact";
		const wordRange = visible && word && exact ? this.chunkRange(chunk, word.start, word.end) : null;
		// Nothing paintable: drop the old marks rather than leave them on text that is not being read.
		if (!sentenceRange && !wordRange) this.deps.painter.clear(this);
		else this.deps.painter.paint(this, sentenceRange, wordRange);
	}

	/** A live range for `chunk.text[start, end)`, cut to the block that holds `start`. */
	private chunkRange(chunk: SpeechChunk, start: number, end: number): Range | null {
		const piece = chunk.pieces.find((p) => start >= p.start && start < p.end);
		if (!piece) return null;
		const block = this.liveBlocks(chunk.spine)?.find((b) => b.key === piece.blockKey);
		if (!block) return null;
		const len = piece.end - piece.start;
		// The live DOM may differ from what is being spoken (a re-render): paint nothing then.
		if (block.text.slice(piece.blockStart, piece.blockStart + len) !== chunk.text.slice(piece.start, piece.end)) return null;
		const offset = piece.blockStart - piece.start;
		return this.deps.rangeOf(block, start + offset, Math.min(end, piece.end) + offset);
	}

	private rangeAt(pos: TextPos): Range | null {
		const block = this.liveBlocks(pos.spine)?.find((b) => b.key === pos.blockKey);
		if (!block) return null;
		const at = clamp(pos.char, 0, Math.max(0, block.text.length - 1));
		return this.deps.rangeOf(block, at, Math.min(block.text.length, at + 1));
	}

	private wordRect(s: Session): DOMRect | undefined {
		const range = this.rangeAt(s.wordPos);
		return (range && this.deps.firstRect(range)) ?? undefined;
	}

	/** Page of a block's text from `start`; -1 when unknown. Only the first rect of the range counts, and the
	 *  text just after `start` shares its line: a short range first, so a long paragraph is not measured to
	 *  its end once for every sentence. The whole rest of the block only when the short range has no rect.
	 *  A start at or before the first letter takes the whole range at once: a range must take in the opening
	 *  letter for a drop capital's box to be its first rect, and marks before that letter can outrun the probe. */
	private pageOf(block: BlockDom, start: number): number {
		const end = block.text.length;
		const lead = /^[\p{P}\s]*\p{L}/u.exec(block.text);
		if (lead && start < lead[0].length) {
			const whole = this.deps.rangeOf(block, start, end);
			return whole ? this.host.pageOfRange(whole) : -1;
		}
		const near = Math.min(end, start + PAGE_PROBE_CHARS);
		const short = this.deps.rangeOf(block, start, near);
		const page = short ? this.host.pageOfRange(short) : -1;
		if (page >= 0 || near >= end) return page;
		const range = this.deps.rangeOf(block, start, end);
		return range ? this.host.pageOfRange(range) : -1;
	}

	private liveBlocks(spine: number): BlockDom[] | null {
		const root = this.host.mountedSpineRoot(spine);
		return root ? this.deps.blocks(root, spine, this.host.bookLanguage()) : null;
	}

	/* ── Persistence, background, timers ─────────────────────────────────── */

	private stopPos(s: Session): TextPos {
		return s.status === "paused" && s.point ? chunkToPos(s.plan.chunks[s.point.index], s.point.char) : s.wordPos;
	}

	/** `fromTick`: the 15 s save while playing, which only writes this device's lastStop. The once-a-minute
	 *  save behind a page that cannot follow passes false, so the book position moves too. */
	private saveLastStop(s: Session, fromTick = false): void {
		if (!s.path) return;
		const pos = this.stopPos(s);
		const block = s.plan.blocks.find((b) => b.key === pos.blockKey);
		if (!block) return;
		this.deps.device.setLastStop(s.path, {
			spine: pos.spine, blockKey: pos.blockKey, char: pos.char, fp: fingerprint(block.text), at: Date.now(),
		});
		// The page should follow the voice but has not caught up (hidden window, locked phone): the book's own
		// position must still move, or a reopened book starts where the page was. Not when the user reads
		// elsewhere on purpose (automatic turns off, or turned away).
		const followed = s.following && this.host.settings().autoTurn;
		if (!fromTick && followed && (s.behind || documentHidden())) {
			// Not mounted (read on behind a locked screen): the block from the inert parse the voice read.
			const mounted = this.host.mountedSpines().indexOf(pos.spine) >= 0;
			const at = clamp(pos.char, 0, Math.max(0, block.text.length - 1));
			const range = mounted ? this.rangeAt(pos)
				: "el" in block ? this.deps.rangeOf(block as BlockDom, at, Math.min(block.text.length, at + 1)) : null;
			if (range) this.host.recordVoicePosition?.(s.path, pos.spine, range);
		}
	}

	private onVisibilityChange(): void {
		const s = this.session;
		if (!s || !this.alive(s)) return;
		if (documentHidden()) {
			// iOS stops system speech in the background; pause so P resumes at the right word.
			if (this.deps.platform.mobile && s.engine.kind === "system" && s.status !== "paused") {
				this.pauseSession("external");
				s.backgrounded = true;
			} else {
				this.saveLastStop(s);
			}
			return;
		}
		if (s.backgrounded) {
			s.backgrounded = false;
			this.deps.notify(TEXT.background);
		}
		s.resyncDue = true;
		this.scheduleFollow();
	}

	/** Listening time: sleep minutes and the 15 s lastStop save count only while playing. */
	private startTick(): void {
		if (this.tickTimer !== null) return;
		this.lastTickAt = null;
		this.recordLeftMs = RECORD_EVERY_MS;
		this.tickTimer = window.setInterval(() => {
			const s = this.session;
			if (!s || !this.alive(s) || s.status !== "playing") {
				this.lastTickAt = null;
				return;
			}
			// Elapsed time, not the number of ticks: a hidden window or a locked phone delays intervals.
			const now = this.deps.now();
			const dt = this.lastTickAt === null ? TICK_MS : clamp(now - this.lastTickAt, 0, MAX_TICK_GAP_MS);
			this.lastTickAt = now;
			this.saveLeftMs -= dt;
			// The page cannot follow: once a minute the save also moves the book position, in case Obsidian is ended.
			this.recordLeftMs = documentHidden() || s.behind ? this.recordLeftMs - dt : RECORD_EVERY_MS;
			const record = this.recordLeftMs <= 0;
			if (this.saveLeftMs <= 0 || record) {
				this.saveLeftMs = SAVE_EVERY_MS;
				if (record) this.recordLeftMs = RECORD_EVERY_MS;
				this.saveLastStop(s, !record);
			}
			const f = s.fb;
			const on = f.on;
			if (on && !on.returnDue) {
				f.leftMs -= dt;
				if (f.leftMs <= 0) this.startProbe(s);
			} else if (!on && !f.pending && f.returns > 0) {
				// A return that held for STABLE_MS of listening clears the memory of failures.
				f.stableMs += dt;
				if (f.stableMs >= STABLE_MS) {
					f.returns = 0;
					f.countedReturns = 0;
					f.waitMs = WAIT_MS;
					f.leftMs = WAIT_MS;
					f.stableMs = 0;
				}
			}
			if (this.sleep.kind !== "minutes") return;
			const minutesBefore = Math.ceil(this.sleepLeftMs / 60_000);
			this.sleepLeftMs -= dt;
			if (this.sleepLeftMs > 0) {
				if (Math.ceil(this.sleepLeftMs / 60_000) !== minutesBefore) this.render();
				return;
			}
			this.sleep = OFF;
			this.pauseSession("sleep");
			this.deps.notify(TEXT.sleepTime);
		}, TICK_MS);
	}

	private stopTick(): void {
		if (this.tickTimer !== null) window.clearInterval(this.tickTimer);
		this.tickTimer = null;
	}

	private clearTimer(name: "skipTimer" | "restartTimer" | "relockTimer" | "followTimer" | "flashTimer" | "stallTimer"): void {
		const id = this[name];
		if (id !== null) window.clearTimeout(id);
		this[name] = null;
	}

	private clearTimers(): void {
		this.stopTick();
		this.clearTimer("skipTimer");
		this.clearTimer("restartTimer");
		this.clearTimer("relockTimer");
		this.clearTimer("followTimer");
		this.clearTimer("flashTimer");
		this.clearTimer("stallTimer");
		this.cancelProbe();
		this.flash = null;
	}

	private alive(s: Session): boolean {
		return this.session === s && this.host.book() === s.book;
	}

	private current(s: Session, run: number): boolean {
		return this.runId === run && this.alive(s);
	}

	/* ── Player UI ───────────────────────────────────────────────────────── */

	private sleepState(): SleepChoice {
		if (this.sleep.kind !== "minutes") return this.sleep;
		return { kind: "minutes", minutes: Math.max(1, Math.ceil(this.sleepLeftMs / 60_000)) };
	}

	/** The session owner keeps the window's media controls in step; the last owner clears them. */
	private updateMedia(s: Session | null): void {
		if (s && activeSession === this) {
			this.mediaShown = true;
			this.deps.media.update({
				status: s.status, engine: s.engine.kind,
				title: this.host.bookTitle(), chapter: this.host.chapterLabel(s.plan.spine),
			});
		} else if (this.mediaShown) {
			this.mediaShown = false;
			this.deps.media.update(IDLE_MEDIA);
		}
	}

	private render(): void {
		const s = this.session;
		const range = this.shownRange(s);
		const state: PlayerState = {
			status: s ? s.status : "idle",
			stalled: !!s && s.stalled,
			away: !!s && s.away,
			rate: clamp(this.deps.device.get().rate, range.min, range.max),
			rateRange: range,
			sleep: this.sleepState(),
			autoTurn: this.host.settings().autoTurn,
			flash: this.flash,
		};
		this.ui.update(state);
		this.updateMedia(s);
		if (this.root) {
			this.root.classList.toggle("tmr-tts-active", !!s);
			this.root.classList.toggle("tmr-tts-away", state.away);
		}
	}
}

function readyPlan(ahead: Ahead | null): Plan | null {
	const plan = ahead ? ahead.plan : null;
	return plan && plan !== LOAD_FAILED ? plan : null;
}

/** The main-window painter, looked up at each call so a disposed one is never reused. */
function defaultPainter(): ControllerDeps["painter"] {
	return {
		get supported() { return HighlightPainter.supported(window); },
		setMode: (mode) => highlightPainter().setMode(mode),
		setColours: (root) => highlightPainter().setColours(root),
		paint: (owner, sentence, word) => highlightPainter().paint(owner, sentence, word),
		clear: (owner) => highlightPainter().clear(owner),
	};
}

let media: MediaControls | null = null;
let mediaSettings: ReadAloudSettings | null = null;

/** The window's one MediaControls. Its handlers act on whichever view owns the session. */
function windowMedia(env: EngineEnv): MediaControls {
	mediaSettings = env.settings();
	if (!media) {
		const fallback = mediaSettings;
		media = new MediaControls(
			{ app: env.app, device: env.device, platform: env.platform, settings: () => mediaSettings ?? fallback },
			{ toggle: () => activeSession?.userToggle(), skip: (direction) => activeSession?.userSkip(direction) },
		);
	}
	return media;
}

function hasWakeLock(): boolean {
	return typeof navigator !== "undefined" && !!(navigator as Navigator & { wakeLock?: unknown }).wakeLock;
}

// A sample pauses the session that is speaking, so the two never talk over each other.
onBeforeSample(() => {
	const owner = activeSession;
	if (owner && owner.busy) owner.userToggle();
});

/** The window's one session owner. */
export function activeReadAloud(): ReadAloudController | null {
	return activeSession;
}

/** Settings page and pickers: a synced read-aloud setting changed. */
export function readAloudSettingsChanged(): void {
	activeSession?.settingsChanged();
}

/** Plugin unload: stop the session and free every window-level singleton. */
export function disposeReadAloud(): void {
	activeSession?.detach("unload");
	activeSession = null;
	stopSample();
	media?.dispose();
	media = null;
	mediaSettings = null;
	disposeEngines();
	disposeHighlightPainter();
	disposeDeviceStore();
}
