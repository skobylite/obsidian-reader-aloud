// reader-aloud: shared contracts for the read-aloud feature.
// Types and plain constants only. No runtime imports, so every module and every
// unit test (run under Node) can import this file.

import type { App, Component } from "obsidian";
import type { EpubBook } from "../epub";

/* ── Platform ─────────────────────────────────────────────────────────────── */

export interface PlatformInfo {
	os: "mac" | "win" | "linux" | "ios" | "android";
	mobile: boolean;
	phone: boolean;
}

/* ── Text model ───────────────────────────────────────────────────────────── */

/** The only durable position: a character in one block's normalised text. */
export interface TextPos {
	spine: number;
	blockKey: string;
	char: number;
}

/** A block that a user setting can leave out. Every other skip produces no block at all. */
export type SkipReason = "footnote";

export interface BlockInfo {
	spine: number;
	/** "b" + index among ALL blocks of the spine item in document order, skipped ones included.
	 *  The same markup always gives the same keys, mounted or not. */
	key: string;
	/** Normalised text. Never empty. */
	text: string;
	/** Validated BCP 47 tag, or "und". */
	lang: string;
	heading: boolean;
	/** Verse or other line-broken text: "\n" inside `text` is a real line break. */
	verse: boolean;
	skipped: SkipReason | null;
}

/** `text[start, end)` is `node.data[nodeStart, nodeStart + (end - start))`.
 *  `node === null` marks synthetic characters (a space or "\n" with no DOM character). */
export interface TextRun {
	node: Text | null;
	nodeStart: number;
	start: number;
	end: number;
}

export interface BlockDom extends BlockInfo {
	runs: TextRun[];
	el: HTMLElement;
}

export interface ChunkPiece {
	blockKey: string;
	/** Offset in the block text of this piece's first character. */
	blockStart: number;
	/** `chunk.text[start, end)` is this piece. Characters between pieces are synthetic. */
	start: number;
	end: number;
}

/** One unit of speech: what a single engine call speaks. Never spans spine items. */
export interface SpeechChunk {
	/** `${spine}:${blockKey}:${blockStart}:${text.length}` of the first piece and the whole text. */
	id: string;
	spine: number;
	/** Exactly what the engine speaks. Pieces from different blocks are joined with "\n". */
	text: string;
	lang: string;
	pieces: ChunkPiece[];
	/** Offsets in `text` where a sentence starts. Ascending. `sentenceStarts[0] === 0`. */
	sentenceStarts: number[];
	heading: boolean;
}

export interface ChunkPolicy {
	/** Hard limit for one chunk's text. A longer sentence is split. */
	maxChars: number;
	/** Add following sentences (also from following blocks) while the chunk stays at or
	 *  below this many characters. 0 means one sentence for each chunk. */
	mergeUpTo: number;
}

/** A word of a chunk with its time in the chunk's audio clip, in seconds. */
export interface WordTime {
	start: number;
	end: number;
	t0: number;
	t1: number;
}

/** A word timestamp as a speech server reports it, in seconds. */
export interface ServerWord {
	text: string;
	start: number;
	end: number;
}

/* ── Engines ──────────────────────────────────────────────────────────────── */

export type EngineKind = "system" | "server";

export type TtsErrorKind =
	| "auth" | "credit" | "blocked" | "request" | "capability" | "routing" | "rate"
	| "timeout" | "server" | "network" | "engine" | "not-allowed" | "no-voice" | "setup";

export interface TtsError {
	kind: TtsErrorKind;
	/** Plain text that is safe to show. Never holds a key, a header or the request text. */
	message: string;
	status?: number;
	/** A daily free limit: it does not clear within this play session. */
	daily?: true;
}

export type SetupReason = "unsupported" | "no-voices" | "no-key" | "no-endpoint" | "bad-endpoint" | "no-model";

export type EngineAvailability =
	| { ok: true }
	| { ok: false; reason: SetupReason; message: string };

export interface EngineCaps {
	/** exact: the engine reports each word. estimated: computed from the clip length. none: sentence only. */
	wordEvents: "exact" | "estimated" | "none";
	/** pause() keeps the audio position and resume() continues from it. */
	resumeInPlace: boolean;
	rate: { min: number; max: number };
	/** setVolume() has an effect on this platform. */
	volume: boolean;
}

export interface SpeakRequest {
	chunk: SpeechChunk;
	/** Offset in `chunk.text` where speech starts. 0 for the whole chunk. */
	fromChar: number;
	rate: number;
	/** 0 to 1. */
	volume: number;
	/** New for every speak() call. Every callback carries it. */
	token: number;
}

/** All offsets are in `chunk.text` coordinates (`fromChar` already added). */
export interface SpeakCallbacks {
	/** Sound for this chunk has started. */
	onStart(token: number): void;
	onWord(token: number, start: number, end: number): void;
	/** The chunk was spoken to its end. */
	onEnd(token: number): void;
	/** Waiting for audio (network, buffering, or a retry by the engine). */
	onStalled(token: number, waiting: boolean): void;
	/** Something outside the plugin paused or cancelled speech. The engine is now paused; pause() gives the point. */
	onPaused(token: number, cause: "external" | "os"): void;
	/** The operating system resumed playback that onPaused reported. */
	onResumed(token: number): void;
	/** Final: the engine has already made its own retries. */
	onError(token: number, error: TtsError): void;
}

export interface PausePoint {
	/** Offset in the current chunk's text: the start of the word that was being spoken. */
	char: number;
	/** resume() can continue in place. */
	resumable: boolean;
}

export interface TtsEngine {
	readonly kind: EngineKind;
	/** Synchronous. Called inside the user gesture that starts or resumes a session.
	 *  Unlocks audio where the platform needs a gesture. Cheap and safe to repeat. */
	prime(): void;
	availability(): Promise<EngineAvailability>;
	caps(): EngineCaps;
	policy(): ChunkPolicy;
	/** Speak one chunk. Never throws: every outcome arrives through `cb` with `req.token`.
	 *  A new speak() replaces the current one; older tokens get no further callbacks. */
	speak(req: SpeakRequest, cb: SpeakCallbacks): void;
	/** Pause now. Null when nothing is being spoken. */
	pause(): PausePoint | null;
	/** True when speech continued in place. False: the caller must speak() again. */
	resume(): boolean;
	/** Stop sound, drop queued work and prefetch. No callbacks after this for any token. */
	stop(): void;
	/** Optional. Silence now and drop queued work and prefetch, but keep the audio path open:
	 *  a speak() follows shortly (a skip or a jump). No callbacks for older tokens.
	 *  Engines without it are stopped with stop(). */
	hush?(): void;
	/** The chunks that follow the current one, in play order. Replaces the earlier list. */
	prefetch(chunks: SpeechChunk[]): void;
	/** Audio for this chunk is ready, so speak() starts without a network wait. */
	hasAudio(chunkId: string): boolean;
	/** "live": applied to the current sound. "restart": the caller must speak() again. */
	setRate(rate: number): "live" | "restart";
	setVolume(volume: number): "live" | "restart";
	/** Estimated speaking time for this many characters. */
	estimateSeconds(chars: number, rate: number): number;
	/** Name of the voice that will read text in this language, for the user interface. */
	voiceLabel(lang: string): string;
	dispose(): void;
}

/* ── Audio sinks (server voices) ──────────────────────────────────────────── */

export type AudioFormat = "mp3" | "wav";

export interface SinkClip {
	/** The chunk id. */
	id: string;
	bytes: ArrayBuffer;
	format: AudioFormat;
}

export interface SinkEvents {
	/** The play head moved. Sent from `timeupdate` and from the sink's own timer, never from requestAnimationFrame alone. */
	onTick(): void;
	/** The play head left this clip at its natural end. */
	onClipEnd(clipId: string): void;
	onWaiting(waiting: boolean): void;
	/** Paused or resumed from outside the plugin (headphones, lock screen, a call). */
	onExternalPause(): void;
	onExternalPlay(): void;
	/** not-allowed: the platform wants a user gesture before sound. failed: this sink cannot play. */
	onError(kind: "not-allowed" | "failed", message: string): void;
}

/** Plays clips one after the other on one <audio> element. */
export interface ClipSink {
	readonly kind: "swap" | "stream";
	/** Synchronous, inside a user gesture: create and unlock the element. */
	prime(): void;
	/** Drop every clip and stop sound. The element stays unlocked. */
	reset(): void;
	/** Queue a clip after the last one. Resolves with its duration in seconds when it can play.
	 *  Rejects when the audio cannot be decoded or appended. */
	append(clip: SinkClip): Promise<number>;
	play(): Promise<void>;
	pause(): void;
	/** The clip under the play head and the seconds into it. Null when nothing is queued or all has ended. */
	position(): { clipId: string; time: number } | null;
	seek(clipId: string, time: number): boolean;
	setRate(rate: number): void;
	setVolume(volume: number): void;
	/** Free everything before this clip. */
	trimBefore(clipId: string): void;
	dispose(): void;
}

/* ── Server voices ────────────────────────────────────────────────────────── */

export interface HttpRequest {
	url: string;
	method: "GET" | "POST";
	headers?: Record<string, string>;
	/** JSON text. Sent with content type application/json. */
	body?: string;
	timeoutMs: number;
}

export interface HttpResponse {
	status: number;
	/** Header names as the platform gives them: look them up without regard to case. */
	headers: Record<string, string>;
	bytes: ArrayBuffer;
}

/** Resolves for every HTTP status. Rejects only when no response arrived:
 *  an Error named "TimeoutError" after `timeoutMs`, any other Error for a network failure. */
export type Transport = (req: HttpRequest) => Promise<HttpResponse>;

export interface VoiceInfo {
	id: string;
	/** Name for the user interface. Same as `id` when the server gives no name. */
	name: string;
	/** BCP 47 tag, or "" when the server does not say. */
	lang: string;
}

/** required: the request must carry a voice. optional: free text, left out when empty. never: no voice field. */
export type VoiceRule = "required" | "optional" | "never";

export interface ModelPricing {
	/** Estimated US dollars for one hour of speech at speed 1. Null when there is no estimate. */
	hourlyUsd: number | null;
	free: boolean;
}

export type RequestFormat = "mp3" | "wav" | "pcm";

export interface ModelInfo {
	id: string;
	name: string;
	/** Usable formats in order of preference: mp3, wav, pcm. pcm only when `pcmRate` is known. Never empty. */
	formats: RequestFormat[];
	/** Sample rate of this model's raw PCM, when known. */
	pcmRate: number | null;
	/** The model can return word timestamps. */
	wordTimestamps: boolean;
	/** Lowest published input limit, in characters. Null when none is published. */
	maxChars: number | null;
	voiceRule: VoiceRule;
	voices: VoiceInfo[];
	/** Square brackets in the text are stage directions for this model. */
	bracketTags: boolean;
	pricing: ModelPricing;
	/** "YYYY-MM-DD" when the model has an end date. */
	expires: string | null;
}

/** Everything one speech request needs, resolved from the settings for one language. No secret values. */
export interface ServerProfile {
	source: "openrouter" | "local";
	/** Short model name for the user interface, such as "Kokoro". */
	label: string;
	/** Full address of the speech endpoint. */
	speechUrl: string;
	/** Kokoro-FastAPI: address that returns audio with word timestamps. Null elsewhere. */
	captionUrl: string | null;
	/** Id of the secret to send as a Bearer token. "" sends no Authorization header. */
	keyId: string;
	model: string;
	/** Null: send no voice field. */
	voice: string | null;
	format: RequestFormat;
	pcmRate: number | null;
	wordTimestamps: boolean;
	/** Input limit for one request, in characters. */
	maxChars: number;
	/** Swap [ ] for ( ) in the text before sending. */
	bracketSwap: boolean;
	/** More body fields for this server (for example `stream: false`). */
	extra: Record<string, unknown>;
	/** Speech with this profile costs money. */
	paid: boolean;
	/** The server is on this computer or the local network. */
	local: boolean;
}

export type ProfileResult =
	| { ok: true; profile: ServerProfile }
	| { ok: false; reason: SetupReason; message: string };

/* ── Settings ─────────────────────────────────────────────────────────────── */

export type HighlightMode = "both" | "sentence" | "off";
export type VoiceSource = "system" | "openrouter" | "local";
export type LocalPreset = "kokoro" | "ollama" | "custom";

/** Synced with the vault: `plugin.settings.readAloud` in data.json. */
export interface ReadAloudSettings {
	highlight: HighlightMode;
	autoTurn: boolean;
	skipFootnotes: boolean;
	skipSeconds: number;
	/** Desktop: let media keys control system voices. */
	mediaKeys: boolean;
	/** Phones and tablets: keep the screen on while reading aloud. */
	keepAwake: boolean;
	openrouterModel: string;
	/** Voice id by primary language subtag ("en", "fr"); "*" is the fallback. */
	openrouterVoices: Record<string, string>;
}

export interface SystemVoiceRef {
	name: string;
	lang: string;
	/** Only stable on iOS. */
	uri?: string;
}

export interface LocalServerSettings {
	preset: LocalPreset;
	/** Base address that ends in /v1. */
	endpoint: string;
	/** Id of a secret in Obsidian's secret storage. Empty when the server needs no key. */
	apiKeyId: string;
	model: string;
	voices: Record<string, string>;
	format: "auto" | "mp3" | "wav" | "pcm";
}

/** Kept on this device only (vault local storage). Never written to data.json. */
export interface DeviceSettings {
	source: VoiceSource;
	rate: number;
	volume: number;
	/** By primary language subtag; "*" is the fallback. */
	systemVoices: Record<string, SystemVoiceRef>;
	/** Id of the OpenRouter key in Obsidian's secret storage on this device. */
	openrouterKeyId: string;
	local: LocalServerSettings;
	/** Use one continuous audio stream where the platform supports it. */
	useStream: boolean;
	priceNoticeShown: boolean;
	highlightNoticeShown: boolean;
}

export interface LastStop {
	spine: number;
	blockKey: string;
	char: number;
	/** fingerprint() of the block text when it was stored. */
	fp: string;
	at: number;
}

export interface DeviceStore {
	get(): DeviceSettings;
	update(patch: Partial<DeviceSettings>): void;
	lastStop(bookPath: string): LastStop | null;
	setLastStop(bookPath: string, stop: LastStop | null): void;
	/** Null when missing or older than `maxAgeMs`. */
	readCache<T>(key: string, maxAgeMs: number): T | null;
	writeCache<T>(key: string, value: T): void;
	/** Called after every update(). Returns the function that removes the listener. */
	onChange(listener: () => void): () => void;
}

export interface EngineEnv {
	app: App;
	settings(): ReadAloudSettings;
	device: DeviceStore;
	platform: PlatformInfo;
}

/* ── Fallback to the system voice ─────────────────────────────────────────── */

/** ok: the service answered (any HTTP status). down: no answer arrived. */
export type ProbeResult = "ok" | "down";

/** A reachability check that costs no speech request. `done` never rejects. */
export interface SourceProbe {
	done: Promise<ProbeResult>;
	/** Resolves `done` with "down" at once; a late answer is dropped. */
	cancel(): void;
}

/** What the controller needs to fall back to the system voice. Default: engines.defaultFallbackHooks(). */
export interface FallbackHooks {
	/** False only when the platform says the device is offline. */
	online(): boolean;
	/** Calls `fn` on the window's "online" event. Returns the function that removes the listener. */
	onOnline(fn: () => void): () => void;
	/** The device has speech synthesis. */
	systemUsable(): boolean;
	/** The shared system engine of the window; null without speech synthesis. */
	system(env: EngineEnv): TtsEngine | null;
	/** Null when the current voice source has no fallback. */
	probe(env: EngineEnv): SourceProbe | null;
	/** Changes when the key, the secret behind it or the model changes. Never holds the key. */
	configKey(env: EngineEnv): string;
	/** Lets the system voice speak later outside a tap (iPhone, iPad). Call inside the play gesture. */
	unlockSystem(env: EngineEnv): void;
}

/* ── Reader view ↔ controller ─────────────────────────────────────────────── */

export interface ReaderPlace {
	/** The reader's render token. A turn that carries an old token is refused. */
	token: number;
	unitKey: string;
	spread: number;
	pages: number;
	/** False while the page still moves to `spread` (a slide or glide), so rects are not where they will be. */
	settled?: boolean;
}

/** What the controller may ask of the reader view. Every getter tolerates a view with no book. */
export interface ReadAloudHost {
	readonly app: App;
	settings(): ReadAloudSettings;
	/** Debounced write of data.json. Does not re-run the reader's layout. */
	persistSettings(): void;
	openSettings(): void;

	book(): EpubBook | null;
	bookPath(): string | null;
	bookTitle(): string;
	bookLanguage(): string | null;
	spineCount(): number;
	isNavSpine(spine: number): boolean;
	/** The spine itemref says linear="no" (often a notes file). Optional: hosts without it read every item. */
	isNonLinearSpine?(spine: number): boolean;
	/** Store the voice's place as the reading position of the book at `path`, without moving the visible
	 *  page. `range` is in the live page when that spine item is mounted, else in the inert parse the voice
	 *  read from. Does nothing when `path` is not the open book. */
	recordVoicePosition?(path: string, spine: number, range: Range): void;
	/** Index of the top-level table-of-contents section that holds this spine item. */
	topLevelSection(spine: number): number;
	chapterLabel(spine: number): string;

	contentNode(): HTMLElement | null;
	/** Spine items in the live page content, in order. */
	mountedSpines(): number[];
	mountedSpineRoot(spine: number): HTMLElement | null;
	/** The live root when mounted, else an inert parse of the same markup. Null after a book switch. */
	spineRoot(spine: number, book: EpubBook): Promise<HTMLElement | null>;

	/** Null while the view has no size or no mounted unit. */
	place(): ReaderPlace | null;
	/** Page (spread index) that shows the start of the range. -1 when unknown. */
	pageOfRange(range: Range): number;

	canAutoTurn(): boolean;
	turnTo(spread: number, token: number): Promise<boolean>;
	/** Mount the unit that holds the spine item and land on `rectOf()`. True only when it is really shown. */
	showSpine(spine: number, rectOf: () => DOMRect | undefined, book: EpubBook): Promise<boolean>;
	/** Remember the current page as the reader's Back target. */
	markReturnPoint(): void;

	/** A clone of the non-collapsed selection inside the page content, or null. */
	selectionRange(): Range | null;
	clearSelection(): void;
	isShown(): boolean;
}

export type DetachReason = "view-closed" | "book-closed" | "popout" | "released" | "preempted" | "unload";

/** What the reader view calls on its controller. None of these may navigate synchronously. */
export interface ReadAloudViewHooks {
	/** A session exists in this view (loading, playing or paused). */
	readonly active: boolean;
	/** Loading or playing: the view must not release its DOM. */
	readonly busy: boolean;
	/** True when the key was consumed. */
	handleKey(e: KeyboardEvent, typing: boolean): boolean;
	mountUi(root: HTMLElement, shell: Component): void;
	onUnitMounted(): void;
	onPageChanged(record: boolean): void;
	onUserNavigate(): void;
	onShown(): void;
	/** Around a reload of the same book: keep the text position, then continue. */
	suspend(): void;
	resume(): void;
	/** Lifecycle end. Acts only when this view owns the session. */
	detach(reason: DetachReason): void;

	userToggle(): void;
	userStop(): void;
	userSkip(direction: 1 | -1): void;
	userNudgeRate(direction: 1 | -1): void;
	userReturn(): void;
	userReadFromHere(): void;
	userToggleAutoTurn(): void;
	openVoicePicker(): void;
}

/* ── Player user interface ────────────────────────────────────────────────── */

export type PlayerStatus = "idle" | "loading" | "playing" | "paused";

export type SleepChoice =
	| { kind: "off" }
	| { kind: "minutes"; minutes: number }
	| { kind: "chapter" };

export interface PlayerState {
	status: PlayerStatus;
	/** Waiting for audio while playing. */
	stalled: boolean;
	/** The voice is not on the visible page: show Return and Read here. */
	away: boolean;
	rate: number;
	rateRange: { min: number; max: number };
	sleep: SleepChoice;
	autoTurn: boolean;
	/** Short text shown in place of the speed for a moment, such as "Volume 70%". */
	flash: string | null;
}

export interface PlayerActions {
	/** pointerdown on the toggle or the play button: keep the selection before the click collapses it. */
	captureSelection(): void;
	toggle(): void;
	stop(): void;
	skip(direction: 1 | -1): void;
	returnToVoice(): void;
	readHere(): void;
	setRate(rate: number): void;
	setSleep(choice: SleepChoice): void;
	toggleAutoTurn(): void;
	openVoicePicker(): void;
	openSettings(): void;
}

/* ── Constants ────────────────────────────────────────────────────────────── */

export const RATE_MIN = 0.5;
export const RATE_MAX = 3;
export const RATE_PRESETS: readonly number[] = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
export const SLEEP_MINUTES: readonly number[] = [5, 10, 15, 30, 45, 60];
/** Speaking speed at rate 1: about 54,000 characters an hour. */
export const CHARS_PER_SECOND = 15;

/** Names in the CSS Custom Highlight registry. */
export const HL_SENTENCE = "tmr-tts-sentence";
export const HL_WORD = "tmr-tts-word";

export const DEFAULT_OPENROUTER_MODEL = "hexgrad/kokoro-82m";

export const DEFAULT_READ_ALOUD: ReadAloudSettings = {
	highlight: "both",
	autoTurn: true,
	skipFootnotes: true,
	skipSeconds: 15,
	mediaKeys: true,
	keepAwake: true,
	openrouterModel: DEFAULT_OPENROUTER_MODEL,
	openrouterVoices: {},
};

export const DEFAULT_DEVICE: DeviceSettings = {
	source: "system",
	rate: 1,
	volume: 1,
	systemVoices: {},
	openrouterKeyId: "",
	local: {
		preset: "kokoro",
		endpoint: "http://localhost:8880/v1",
		apiKeyId: "",
		model: "kokoro",
		voices: {},
		format: "auto",
	},
	useStream: true,
	priceNoticeShown: false,
	highlightNoticeShown: false,
};
