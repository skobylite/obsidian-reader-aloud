// reader-aloud: the server voice engine (OpenRouter and local speech servers).
// No runtime obsidian import: the transport, the sinks and the clock come in through the
// constructor, so Node tests drive the whole engine with fakes.

import { isLocalHost, resolveProfile } from "./catalog";
import { StreamSink, SwapSink } from "./sinks";
import { alignWordTimes, estimateWordTimes } from "./text";
import type {
	AudioFormat, ChunkPolicy, ClipSink, EngineAvailability, EngineCaps, EngineEnv, HttpResponse, PausePoint,
	PlatformInfo, ServerProfile, ServerWord, SinkEvents, SpeakCallbacks, SpeakRequest, SpeechChunk, Transport,
	TtsEngine, TtsError, TtsErrorKind, WordTime,
} from "./types";
import { CHARS_PER_SECOND, RATE_MAX, RATE_MIN } from "./types";
import { base64ToBytes, detectAudio, fixWavSizes, headerValue, mp3Duration, parseWav, pcmRateFromContentType, pcmToWav } from "./wav";

export type SinkFactory = (kind: "swap" | "stream", events: SinkEvents) => ClipSink;

/** Real sinks on the main window: sound always belongs to the app page. */
export function browserSinkFactory(platform: PlatformInfo): SinkFactory {
	return (kind, events) => (kind === "stream" ? new StreamSink(window, events, platform) : new SwapSink(window, events, platform));
}

export interface EngineClock {
	setTimeout(fn: () => void, ms: number): number;
	clearTimeout(id: number): void;
	now(): number;
}

function browserClock(): EngineClock {
	return {
		setTimeout: (fn, ms) => window.setTimeout(fn, ms),
		clearTimeout: (id) => window.clearTimeout(id),
		now: () => performance.now(),
	};
}

/* ── Constants ────────────────────────────────────────────────────────────── */

const TICK_MS = 50;
const HUSH_MS = 20000;
const BASE_TIMEOUT_MS = 20000;
const TIMEOUT_PER_CHAR_MS = 30;
const LOCAL_FIRST_TIMEOUT_MS = 60000;
const RETRY_AFTER_MAX_MS = 10000;
const RETRY_AFTER_DEFAULT_MS = 1000;
const SERVER_RETRY_MS = 1000;
/** A clip shorter than one second for every 40 characters is cut off. */
const FLOOR_CHARS_PER_SECOND = 40;
const FLOOR_MIN_CHARS = 80;
const MESSAGE_MAX = 160;
const CACHE_DESKTOP = 12;
const CACHE_MOBILE = 6;
const SEEN_MAX = 64;
const APPEND_AHEAD = 2;
const REQUEST_CHARS = 1000;
/** After this many stream failures, every play uses the swap sink until the plugin reloads. */
const STREAM_FAILURE_LIMIT = 2;
/** After a 503 that a request without timestamps fixed, that model is asked without them for this long. */
const NO_TIMESTAMPS_MS = 5 * 60 * 1000;
/** Book text shorter than this in a server message is ordinary words, not a copy of the request. */
const SCRUB_MIN_RUN = 12;
/** Copies of a key are removed down to this length, in any case. */
const SCRUB_KEY_RUN = 12;
/** How much of a server message is searched for key copies before it is cut to 600 characters. */
const SCRUB_SCAN = 4096;

const FORBIDDEN_KEYS: readonly string[] = ["speed", "instructions", "output_delivery", "stream_format", "user", "session_id"];
const OPENROUTER_HOST = "openrouter.ai";

const MSG_NO_SECRET = "To use this voice, add an OpenRouter API key in Read aloud settings.";
const MSG_NOT_ALLOWED = "Audio is blocked until you press play.";
const MSG_PLAY_FAILED = "Server audio could not play.";
const MSG_DAILY = "The free daily limit for this voice model is used up.";
const MSG_BAD_AUDIO = "The speech server sent incomplete audio.";

const SENTENCE: Record<TtsErrorKind, string> = {
	auth: "The speech service did not accept the API key.",
	credit: "The speech service account has no credit left.",
	blocked: "The speech service refused this request.",
	request: "The speech server could not use this request.",
	capability: "This voice model cannot do what was asked.",
	routing: "No provider can serve this voice model right now.",
	rate: "The speech service has too many requests. Try again in a moment.",
	timeout: "The speech server did not answer in time.",
	server: "The speech server had a problem.",
	network: "The speech server could not be reached.",
	engine: MSG_PLAY_FAILED,
	"not-allowed": MSG_NOT_ALLOWED,
	"no-voice": "This voice is not available.",
	setup: "Set up a voice in Read aloud settings.",
};

/* ── Types ────────────────────────────────────────────────────────────────── */

interface Clip {
	chunkId: string;
	key: string;
	bytes: ArrayBuffer;
	format: AudioFormat;
	serverWords: ServerWord[] | null;
	words: WordTime[];
	duration: number;
}

interface Entry {
	chunk: SpeechChunk;
	duration: number;
	words: WordTime[];
	token: number | null;
	everBound: boolean;
	started: boolean;
	lastWord: number;
	ended: boolean;
}

/** One request, resolved for a profile and a chunk. Never holds a secret. */
interface Built {
	url: string;
	body: Record<string, unknown>;
	key: string;
	input: string;
	timestamps: boolean;
	caption: boolean;
	profile: ServerProfile;
}

type Outcome = { clip: Clip } | { error: TtsError } | { abandoned: true };

interface Flight {
	promise: Promise<Outcome>;
	/** The newest run that waits for this request; retries stop when it is no longer current. */
	run: number;
}

type Parsed = { clip: Clip } | { error: TtsError } | { invalid: true } | { bodyError: { status: number; message: string } };

type Obj = Record<string, unknown>;

/* ── Small helpers ────────────────────────────────────────────────────────── */

function isObj(v: unknown): v is Obj {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
	return typeof v === "string" && v ? v : null;
}

function num(v: unknown): number | null {
	return typeof v === "number" && isFinite(v) ? v : null;
}

function hashKey(text: string): string {
	let a = 0x811c9dc5;
	let b = 0x9747b28c ^ text.length;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		a = Math.imul(a ^ c, 16777619);
		b = Math.imul(b ^ c, 0x5bd1e995);
		b ^= b >>> 15;
	}
	return (a >>> 0).toString(36) + (b >>> 0).toString(36) + ":" + text.length;
}

function errorName(e: unknown): string {
	return isObj(e) && typeof e.name === "string" ? e.name : "";
}

function parseJson(bytes: ArrayBuffer): unknown {
	try {
		return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
	} catch {
		return null;
	}
}

/** The server's own message, in the order the services document it. */
function serverMessage(obj: unknown): string {
	if (!isObj(obj)) return "";
	const err = obj.error;
	if (isObj(err) && str(err.message)) return err.message as string;
	if (str(err)) return err as string;
	const detail = obj.detail;
	if (isObj(detail) && str(detail.message)) return detail.message as string;
	if (Array.isArray(detail) && isObj(detail[0]) && str(detail[0].msg)) return detail[0].msg as string;
	if (str(detail)) return detail as string;
	return str(obj.message) || "";
}

function kindForStatus(status: number): TtsErrorKind {
	if (status === 401) return "auth";
	if (status === 402) return "credit";
	if (status === 403) return "blocked";
	if (status === 404) return "capability";
	if (status === 408) return "timeout";
	if (status === 429) return "rate";
	if (status === 503) return "routing";
	if (status >= 400 && status < 500) return "request";
	return "server";
}

function dailyLimit(message: string): boolean {
	// A per-minute cap (OpenRouter's "free-models-per-min") clears in a minute: an ordinary rate limit.
	if (/per[- ]?min|minute/i.test(message)) return false;
	return /daily|per[ -]?day|\bfree\b/i.test(message);
}

/** Removes every stretch of `s` of `minRun` characters or more that also appears in `t` (any case). */
function removeRuns(s: string, t: string, minRun: number): string {
	const lowS = s.toLowerCase();
	const lowT = t.toLowerCase();
	const hay = lowS.length === s.length ? lowS : s;
	const needle = lowS.length === s.length ? lowT : t;
	const run = Math.min(minRun, t.length);
	let out = "";
	let i = 0;
	while (i < s.length) {
		let len = 0;
		if (i + run <= s.length && needle.indexOf(hay.slice(i, i + run)) >= 0) {
			len = run;
			while (i + len < s.length && needle.indexOf(hay.slice(i, i + len + 1)) >= 0) len++;
		}
		if (len) {
			out += " ";
			i += len;
		} else {
			out += s.charAt(i);
			i++;
		}
	}
	return out;
}

/** Removes copies of a short `t` that stand alone, in any case: "V" goes from "chapter V failed", not from "Voice".
 *  Scripts written without spaces have no word edges, so there every copy goes. */
function removeWhole(s: string, t: string): string {
	const spaceless = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u.test(t);
	// Search in lower case only where that keeps every index in place.
	const lower = s.toLowerCase().length === s.length && t.toLowerCase().length === t.length;
	const hay = lower ? s.toLowerCase() : s;
	const needle = lower ? t.toLowerCase() : t;
	const word = (c: string): boolean => /[\p{L}\p{N}]/u.test(c);
	let out = "";
	let i = 0;
	let at = hay.indexOf(needle);
	while (at >= 0) {
		const end = at + needle.length;
		const left = spaceless || !word(t.charAt(0)) || !word(s.charAt(at - 1));
		const right = spaceless || !word(t.charAt(t.length - 1)) || !word(s.charAt(end));
		if (left && right) {
			out += s.slice(i, at) + " ";
			i = end;
			at = hay.indexOf(needle, end);
		} else {
			at = hay.indexOf(needle, at + 1);
		}
	}
	return out + s.slice(i);
}

function squash(s: string): string {
	return s.replace(/\s+/g, " ").trim();
}

/** Removes the request text (whole copies, and stretches of SCRUB_MIN_RUN characters or more), every copy of a
 *  key, and anything that looks like a key. When partial matches took more than half of what was left, the
 *  server's own words have lost their meaning: nothing is kept. */
function scrub(message: string, texts: readonly string[], secrets: readonly string[] = []): string {
	// Keys come out before the cut to 600: a copy across the cut would leave a piece too short to match.
	let s = squash(message).slice(0, SCRUB_SCAN);
	for (const raw of secrets) {
		if (raw.length >= 4) s = removeRuns(s.split(raw).join(" "), raw, SCRUB_KEY_RUN);
	}
	s = s.slice(0, 600);
	const cleaned = texts.map(squash).filter((t) => t);
	for (const t of cleaned) s = t.length >= SCRUB_MIN_RUN ? s.split(t).join(" ") : removeWhole(s, t);
	const before = squash(s).length;
	// Shorter book text ("V", a chapter number) is only removed as a whole copy, above: its letters are ordinary words.
	for (const t of cleaned) if (t.length >= SCRUB_MIN_RUN) s = removeRuns(s, t, SCRUB_MIN_RUN);
	if (squash(s).length * 2 < before) return "";
	s = s.replace(/Bearer\s+\S+/gi, " ").replace(/\bsk-[A-Za-z0-9_-]{6,}/g, " ");
	s = squash(s);
	if (s.length > MESSAGE_MAX) s = s.slice(0, MESSAGE_MAX - 1).trimEnd() + "…";
	return s;
}

/** The response with every copy of the key blanked out of a text or JSON body. Audio bodies are left alone. */
function withoutSecret(res: HttpResponse, secret: string): HttpResponse {
	const bytes = res.bytes;
	if (secret.length < 4 || !bytes || !bytes.byteLength) return res;
	const ok = res.status >= 200 && res.status < 300;
	if (ok && detectAudio(bytes) !== "json") return res;
	let text: string;
	try {
		text = new TextDecoder().decode(bytes);
	} catch {
		return res;
	}
	if (text.indexOf(secret) < 0) return res;
	const clean = new TextEncoder().encode(text.split(secret).join("[key]"));
	const out = new ArrayBuffer(clean.byteLength);
	new Uint8Array(out).set(clean);
	return { status: res.status, headers: res.headers, bytes: out };
}

function makeError(kind: TtsErrorKind, serverText: string, texts: readonly string[], status?: number, sentence?: string,
	secrets: readonly string[] = []): TtsError {
	const own = scrub(serverText, texts, secrets);
	const fixed = sentence ?? SENTENCE[kind];
	const err: TtsError = { kind, message: own ? `${fixed} ${own}` : fixed };
	if (status !== undefined) err.status = status;
	return err;
}

function retryAfterMs(headers: Record<string, string>): number {
	const raw = headerValue(headers, "retry-after");
	if (!raw) return RETRY_AFTER_DEFAULT_MS;
	const t = raw.trim();
	let ms: number;
	if (/^\d+(\.\d+)?$/.test(t)) ms = parseFloat(t) * 1000;
	else {
		const at = Date.parse(t);
		ms = isNaN(at) ? RETRY_AFTER_DEFAULT_MS : at - Date.now();
	}
	return Math.max(0, Math.min(RETRY_AFTER_MAX_MS, ms));
}

function readWords(obj: Obj): ServerWord[] | null {
	const list = Array.isArray(obj.words) ? obj.words : Array.isArray(obj.timestamps) ? obj.timestamps : null;
	if (!list) return null;
	const out: ServerWord[] = [];
	for (const w of list) {
		if (!isObj(w)) continue;
		const text = str(w.text) ?? str(w.word);
		const start = num(w.start) ?? num(w.start_time);
		const end = num(w.end) ?? num(w.end_time);
		if (text === null || start === null || end === null) continue;
		out.push({ text, start, end });
	}
	return out.length ? out : null;
}

function startsWithId3(bytes: ArrayBuffer): boolean {
	const b = new Uint8Array(bytes, 0, Math.min(3, bytes.byteLength));
	return b.length === 3 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33;
}

function wordAt(words: readonly WordTime[], time: number): number {
	let lo = 0;
	let hi = words.length - 1;
	let found = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (words[mid].t0 <= time + 1e-6) {
			found = mid;
			lo = mid + 1;
		} else hi = mid - 1;
	}
	return found;
}

function timeOfChar(words: readonly WordTime[], char: number): number {
	for (const w of words) if (w.end > char) return w.t0;
	return 0;
}

/* ── Engine ───────────────────────────────────────────────────────────────── */

export class HttpEngine implements TtsEngine {
	readonly kind = "server" as const;

	private readonly clock: EngineClock;
	private disposed = false;
	/** Bumped whenever queued work is abandoned (jump, stop, hush, error). */
	private run = 0;
	private token: number | null = null;
	private cb: SpeakCallbacks | null = null;
	/** The bound request: the chunk the controller is waiting for. */
	private cur: SpeakRequest | null = null;
	private prefetchList: SpeechChunk[] = [];
	private queue: Entry[] = [];
	private sink: ClipSink | null = null;
	private playing = false;
	/** Paused by the listener: no new prefetch request until resume() or the next speak(). */
	private held = false;
	/** Loading the first clip of a jump. */
	/** `held`: a jump made while the listener had paused (a recovery): the clip loads but does not play. */
	private jump: { char: number; stalled: boolean; held: boolean } | null = null;
	/** Sequential: the earlier clips ended and this one is still loading. */
	private seqWait: { stalled: boolean } | null = null;
	private appendingRun: number | null = null;
	private readonly failed = new Map<string, TtsError>();
	private readonly flights = new Map<string, Flight>();
	private readonly cache = new Map<string, Clip>();
	private readonly seen = new Map<string, SpeechChunk>();
	private readonly noTimestamps = new Set<string>();
	/** Models asked without timestamps until this time (clock.now()), after a 503. */
	private readonly noTimestampsUntil = new Map<string, number>();
	private readonly captionOff = new Set<string>();
	private readonly warmOrigins = new Set<string>();
	/** Stream failures since the plugin loaded. */
	private streamFailures = 0;
	/** The current play was recovered on a swap sink and stays there; cleared by stop(), which ends a play. */
	private swapThisPlay = false;
	private timer: number | null = null;
	private hushTimer: number | null = null;
	private rate = 1;
	private volume = 1;
	private lastLang = "und";
	private playedChars = 0;
	private playedSeconds = 0;

	constructor(
		private readonly env: EngineEnv,
		private readonly transport: Transport,
		private readonly makeSink: SinkFactory,
		private readonly streamOk: () => boolean,
		clock?: EngineClock,
	) {
		this.clock = clock ?? browserClock();
	}

	/* ── Public API ──────────────────────────────────────────────────────── */

	prime(): void {
		if (this.disposed) return;
		try {
			const profile = this.profileFor(this.lastLang);
			const kind = profile ? this.kindFor(profile) : "swap";
			if (this.sink && this.sink.kind !== kind && !this.cur) this.dropSink();
			if (!this.sink) this.sink = this.createSink(kind);
			this.sink.prime();
		} catch {
			// Priming is best effort; the first play() reports a real problem.
		}
	}

	availability(): Promise<EngineAvailability> {
		const res = resolveProfile(this.env, this.lastLang);
		if (res.ok) return Promise.resolve({ ok: true });
		return Promise.resolve({ ok: false, reason: res.reason, message: res.message });
	}

	caps(): EngineCaps {
		const profile = this.profileFor(this.lastLang);
		return {
			wordEvents: profile && this.exactWords(profile) ? "exact" : "estimated",
			resumeInPlace: true,
			rate: { min: RATE_MIN, max: RATE_MAX },
			volume: this.env.platform.os !== "ios",
		};
	}

	policy(): ChunkPolicy {
		const profile = this.profileFor(this.lastLang);
		const maxChars = Math.min(profile ? profile.maxChars : REQUEST_CHARS, REQUEST_CHARS);
		// Not the 5-minute no-timestamps window: a policy change re-chunks, which drops clips already fetched.
		const merge = profile && this.exactWords(profile, false) ? 700 : 400;
		return { maxChars, mergeUpTo: Math.min(merge, maxChars) };
	}

	speak(req: SpeakRequest, cb: SpeakCallbacks): void {
		if (this.disposed) return;
		try {
			this.speakNow(req, cb);
		} catch {
			// speak() never throws; report through the callbacks instead.
			const token = req.token;
			this.later(token, () => this.fail({ kind: "engine", message: MSG_PLAY_FAILED }));
		}
	}

	pause(): PausePoint | null {
		if (this.disposed || !this.cur) return null;
		this.clearHush();
		if (this.jump) {
			const char = this.jump.char;
			this.abandonRun();
			this.unbind();
			this.sink?.pause();
			this.setPlaying(false);
			return { char, resumable: false };
		}
		if (!this.queue.length && !this.seqWait) return null;
		const char = this.currentChar();
		this.sink?.pause();
		this.setPlaying(false);
		this.held = true;
		return { char, resumable: true };
	}

	resume(): boolean {
		if (this.disposed || !this.cur || !this.sink) return false;
		if (!this.queue.length && !this.seqWait) return false;
		this.clearHush();
		this.held = false;
		this.startPlay();
		this.pump();
		return true;
	}

	stop(): void {
		if (this.disposed) return;
		this.clearHush();
		this.swapThisPlay = false;
		this.abandonRun();
		this.unbind();
		this.setPlaying(false);
		if (this.sink) {
			this.sink.pause();
			this.sink.reset();
		}
	}

	hush(): void {
		if (this.disposed) return;
		this.clearHush();
		this.abandonRun();
		this.unbind();
		// The element keeps its playing intent: a speak() follows, perhaps behind a locked screen.
		this.sink?.reset();
		this.hushTimer = this.clock.setTimeout(() => {
			this.hushTimer = null;
			if (this.disposed || this.cur) return;
			this.sink?.pause();
			this.setPlaying(false);
		}, HUSH_MS);
	}

	prefetch(chunks: SpeechChunk[]): void {
		if (this.disposed) return;
		for (const c of chunks) this.remember(c);
		const cur = this.cur;
		if (!cur) return;
		this.prefetchList = chunks.filter((c) => c.id !== cur.chunk.id);
		this.pump();
	}

	hasAudio(chunkId: string): boolean {
		const chunk = this.seen.get(chunkId);
		if (!chunk) return false;
		const profile = this.profileFor(chunk.lang);
		if (!profile) return false;
		const clip = this.cache.get(this.build(profile, chunk).key);
		return !!clip && clip.bytes.byteLength > 0;
	}

	setRate(rate: number): "live" | "restart" {
		if (Number.isFinite(rate) && rate > 0) this.rate = Math.min(RATE_MAX, Math.max(RATE_MIN, rate));
		this.sink?.setRate(this.rate);
		return "live";
	}

	setVolume(volume: number): "live" | "restart" {
		if (Number.isFinite(volume)) this.volume = Math.min(1, Math.max(0, volume));
		this.sink?.setVolume(this.volume);
		return "live";
	}

	estimateSeconds(chars: number, rate: number): number {
		const cps = this.playedSeconds > 0 && this.playedChars > 0 ? this.playedChars / this.playedSeconds : CHARS_PER_SECOND;
		return chars / (cps * (rate > 0 ? rate : 1));
	}

	voiceLabel(lang: string): string {
		const profile = this.profileFor(lang || "und");
		if (!profile) return "Server voice";
		return profile.voice ? `${profile.voice} · ${profile.label}` : profile.label;
	}

	dispose(): void {
		if (this.disposed) return;
		this.stop();
		this.dropSink();
		for (const clip of this.cache.values()) clip.bytes = new ArrayBuffer(0);
		this.cache.clear();
		this.seen.clear();
		this.disposed = true;
	}

	/* ── speak() cases ───────────────────────────────────────────────────── */

	private speakNow(req: SpeakRequest, cb: SpeakCallbacks): void {
		this.clearHush();
		this.held = false;
		const rateBefore = this.rate;
		this.rate = req.rate > 0 ? Math.min(RATE_MAX, Math.max(RATE_MIN, req.rate)) : this.rate;
		// A continuation keeps the sink: a new rate must reach the sound now, not at the next jump.
		if (this.rate !== rateBefore) this.sink?.setRate(this.rate);
		this.volume = Number.isFinite(req.volume) ? Math.min(1, Math.max(0, req.volume)) : this.volume;
		this.lastLang = req.chunk.lang || "und";
		this.remember(req.chunk);

		const res = resolveProfile(this.env, this.lastLang);
		if (!res.ok) {
			this.abandonRun();
			this.setPlaying(false);
			this.sink?.pause();
			this.sink?.reset();
			this.bind(req, cb);
			const message = res.message;
			this.later(req.token, () => this.fail({ kind: "setup", message }));
			return;
		}
		const profile = res.profile;
		const entry = this.queue.find((e) => e.chunk.id === req.chunk.id) ?? null;
		const pos = this.sink ? this.sink.position() : null;

		// 0. Already heard: the controller was late and the clip has ended.
		if (entry && entry.ended && !entry.everBound && req.fromChar === 0) {
			this.bind(req, cb);
			this.prefetchList = this.following(req.chunk.id);
			entry.token = req.token;
			entry.everBound = true;
			entry.started = true;
			cb.onStart(req.token);
			if (this.token === req.token) cb.onEnd(req.token);
			return;
		}

		// 1. Continuation: the clip is playing or is next after an ended one.
		if (entry && !entry.ended && req.fromChar === 0 && ((pos && pos.clipId === entry.chunk.id) || this.previousEnded(entry))) {
			this.bind(req, cb);
			this.prefetchList = this.following(req.chunk.id);
			entry.token = req.token;
			entry.everBound = true;
			entry.started = false;
			entry.lastWord = -1;
			if (pos && pos.clipId === entry.chunk.id) {
				entry.started = true;
				cb.onStart(req.token);
				if (this.token !== req.token) return;
				this.emitWord(entry, pos.time);
				if (this.token !== req.token) return;
			}
			if (!this.playing) this.startPlay();
			this.pump();
			return;
		}

		// 2. Sequential: the first prefetched chunk, after every queued clip has ended.
		const nextUp = this.prefetchList.length ? this.prefetchList[0] : null;
		if (!entry && req.fromChar === 0 && nextUp && nextUp.id === req.chunk.id && this.queue.length
			&& this.queue.every((e) => e.ended) && this.sink && this.sink.kind === this.kindFor(profile)) {
			this.bind(req, cb);
			this.prefetchList = this.prefetchList.slice(1);
			this.seqWait = { stalled: false };
			this.stallSoon(req, profile);
			this.pump();
			return;
		}

		// 3. A jump. It stays inside the play and keeps a recovered swap sink; only stop() ends a play.
		this.bind(req, cb);
		this.startJump(req, profile, []);
	}

	private startJump(req: SpeakRequest, profile: ServerProfile, keepPrefetch: SpeechChunk[], held = false): void {
		this.abandonRun();
		this.held = held;
		this.prefetchList = keepPrefetch;
		const kind = this.kindFor(profile);
		if (this.sink && this.sink.kind !== kind) this.dropSink();
		if (!this.sink) {
			this.sink = this.createSink(kind);
			this.sink.prime();
		} else {
			this.sink.reset();
		}
		this.jump = { char: req.fromChar, stalled: false, held };
		this.stallSoon(req, profile);
		this.pump();
	}

	/** Report a wait for audio, but never from inside speak(). */
	private stallSoon(req: SpeakRequest, profile: ServerProfile): void {
		if (this.cacheGet(this.build(profile, req.chunk).key)) return;
		this.later(req.token, () => {
			const wait = this.jump ?? this.seqWait;
			if (!wait || this.cur !== req || !this.cb) return;
			wait.stalled = true;
			this.cb.onStalled(req.token, true);
		});
	}

	private bind(req: SpeakRequest, cb: SpeakCallbacks): void {
		this.token = req.token;
		this.cb = cb;
		this.cur = req;
	}

	private unbind(): void {
		this.token = null;
		this.cb = null;
		this.cur = null;
	}

	private following(chunkId: string): SpeechChunk[] {
		const i = this.prefetchList.findIndex((c) => c.id === chunkId);
		return i >= 0 ? this.prefetchList.slice(i + 1) : this.prefetchList.slice();
	}

	private previousEnded(entry: Entry): boolean {
		const i = this.queue.indexOf(entry);
		return i > 0 && this.queue[i - 1].ended;
	}

	/* ── Queue, requests and appends ─────────────────────────────────────── */

	private want(): SpeechChunk[] {
		return this.cur ? [this.cur.chunk].concat(this.prefetchList) : [];
	}

	private queued(chunkId: string): Entry | null {
		return this.queue.find((e) => e.chunk.id === chunkId) ?? null;
	}

	/** Index in `want` of the next chunk to append; -1 when the queue holds other clips that still play. */
	private nextIndex(want: readonly SpeechChunk[]): number {
		if (!want.length) return -1;
		if (!this.queued(want[0].id)) return this.queue.every((e) => e.ended) ? 0 : -1;
		let k = 0;
		while (k + 1 < want.length && this.queued(want[k + 1].id)) k++;
		return k + 1;
	}

	private pump(): void {
		if (this.disposed || !this.cur || !this.sink) return;
		const want = this.want();
		const first = want[0];
		const err = this.failed.get(first.id);
		if (err && !this.queued(first.id)) {
			this.fail(err);
			return;
		}
		this.appendNext(want);
		this.requestNext(want);
	}

	private appendNext(want: readonly SpeechChunk[]): void {
		const sink = this.sink;
		if (!sink || this.appendingRun === this.run) return;
		const i = this.nextIndex(want);
		if (i < 0 || i >= want.length) return;
		if (i > 0 && this.queue.filter((e) => !e.ended).length >= 1 + APPEND_AHEAD) return;
		const chunk = want[i];
		if (this.failed.has(chunk.id)) return;
		const profile = this.profileFor(chunk.lang);
		if (!profile) return;
		const clip = this.cacheGet(this.build(profile, chunk).key);
		if (!clip) return;
		const run = this.run;
		this.appendingRun = run;
		const isCurrent = i === 0;
		sink.append({ id: chunk.id, bytes: clip.bytes, format: clip.format }).then(
			(duration) => {
				if (this.appendingRun === run) this.appendingRun = null;
				if (this.disposed || run !== this.run || sink !== this.sink) return;
				this.onAppended(chunk, clip, duration);
				this.pump();
			},
			(e: unknown) => {
				if (this.appendingRun === run) this.appendingRun = null;
				if (this.disposed || run !== this.run || sink !== this.sink) return;
				this.onAppendFailed(sink, chunk, isCurrent, errorName(e) === "DecodeError");
			},
		);
	}

	private onAppended(chunk: SpeechChunk, clip: Clip, appended: number): void {
		const sink = this.sink;
		if (!sink) return;
		const duration = appended > 0 && isFinite(appended) ? appended : clip.duration;
		const words = Math.abs(duration - clip.duration) < 0.02 ? clip.words : this.timesFor(chunk, clip.serverWords, duration);
		const entry: Entry = { chunk, duration, words, token: null, everBound: false, started: false, lastWord: -1, ended: false };
		this.queue.push(entry);
		const cur = this.cur;
		// Appended as a prefetch while the clip before it ended: the controller already waits for this one.
		if (!cur || cur.chunk.id !== chunk.id || this.token === null) return;
		entry.token = this.token;
		entry.everBound = true;
		const token = this.token;
		if (this.jump) {
			const jump = this.jump;
			this.jump = null;
			if (jump.char > 0) {
				const t = timeOfChar(words, jump.char);
				if (t > 0) sink.seek(chunk.id, t);
			}
			sink.setRate(this.rate);
			sink.setVolume(this.volume);
			// Recovered while paused: resume() starts it.
			if (!jump.held) this.startPlay();
			if (jump.stalled && this.cb && this.token === token) this.cb.onStalled(token, false);
		} else if (this.seqWait) {
			const wait = this.seqWait;
			this.seqWait = null;
			if (wait.stalled && this.cb) this.cb.onStalled(token, false);
		}
	}

	private onAppendFailed(sink: ClipSink, chunk: SpeechChunk, isCurrent: boolean, badClip: boolean): void {
		// A clip that does not decode fails on every sink: only a stream-level failure switches to the swap sink.
		if (sink.kind === "stream" && !badClip) {
			this.recover();
			return;
		}
		const err: TtsError = { kind: "engine", message: MSG_PLAY_FAILED };
		if (isCurrent) this.fail(err);
		else this.failed.set(chunk.id, err);
	}

	/** The current chunk first, then the prefetch list in order, one request at a time. */
	private requestNext(want: readonly SpeechChunk[]): void {
		const run = this.run;
		for (let i = 0; i < want.length; i++) {
			const chunk = want[i];
			if (this.queued(chunk.id)) continue;
			// While paused, only the chunk a resume needs is fetched.
			if (i > 0 && this.held) return;
			if (this.failed.has(chunk.id)) return;
			const profile = this.profileFor(chunk.lang);
			if (!profile) return;
			const built = this.build(profile, chunk);
			if (this.cache.has(built.key) && (this.cache.get(built.key) as Clip).bytes.byteLength > 0) continue;
			const flight = this.flights.get(built.key);
			if (flight) {
				flight.run = run;
				return;
			}
			const chunkId = chunk.id;
			const started = this.fetchClip(chunk, built);
			void started.promise.then((out) => {
				if (this.disposed) return;
				// The error belongs to the newest run that waited for this request.
				if ("error" in out && started.run === this.run) this.failed.set(chunkId, out.error);
				this.pump();
			});
			return;
		}
	}

	private fetchClip(chunk: SpeechChunk, first: Built): Flight {
		const flight: Flight = { run: this.run, promise: Promise.resolve<Outcome>({ abandoned: true }) };
		flight.promise = this.requestLoop(chunk, first, flight)
			.catch((): Outcome => ({ error: { kind: "engine", message: MSG_PLAY_FAILED } }))
			.then((out) => {
				this.flights.delete(first.key);
				if (!("clip" in out) || this.disposed) return out;
				// Cached under the keys of this request only: the profile may have changed while it was in flight.
				this.cachePut(first.key, out.clip);
				if (out.clip.key !== first.key) this.cachePut(out.clip.key, out.clip);
				return out;
			});
		this.flights.set(first.key, flight);
		return flight;
	}

	private async requestLoop(chunk: SpeechChunk, first: Built, flight: Flight): Promise<Outcome> {
		let req = first;
		let triedServer = false;
		let triedRate = false;
		let triedTimestamps = false;
		let triedInvalid = false;
		let after503 = false;
		const live = (): boolean => !this.disposed && flight.run === this.run;
		for (;;) {
			const sent = await this.send(req);
			if (this.disposed) return { abandoned: true };
			if ("error" in sent) return { error: sent.error };
			const res = sent.response;
			let status = res.status;
			let message = "";
			if (status >= 200 && status < 300) {
				const parsed = this.parse(res, req, chunk);
				if ("clip" in parsed) {
					// The provider fails with timestamps only: stop asking for them for a while (and stop calling the timing exact).
					if (after503) this.noTimestampsUntil.set(req.profile.model, this.clock.now() + NO_TIMESTAMPS_MS);
					return { clip: parsed.clip };
				}
				if ("error" in parsed) return { error: parsed.error };
				if ("invalid" in parsed) {
					if (triedInvalid || !live()) return triedInvalid ? { error: makeError("server", "", [], undefined, MSG_BAD_AUDIO) } : { abandoned: true };
					triedInvalid = true;
					continue;
				}
				status = parsed.bodyError.status;
				message = parsed.bodyError.message;
			} else {
				message = serverMessage(parseJson(res.bytes));
			}
			const kind = kindForStatus(status);
			const texts = [req.input, chunk.text];
			// The decoded message can hold a key that the raw-bytes check missed (JSON escapes, another case).
			const secrets = sent.secret ? [sent.secret] : [];

			if (status === 404 && req.caption && req.profile.captionUrl) {
				this.captionOff.add(req.profile.captionUrl);
				if (!live()) return { abandoned: true };
				req = this.build(req.profile, chunk);
				continue;
			}
			if (status === 404 && req.timestamps && !triedTimestamps) {
				this.noTimestamps.add(req.profile.model);
				triedTimestamps = true;
				if (!live()) return { abandoned: true };
				req = this.build(req.profile, chunk);
				continue;
			}
			if (status === 503 && req.timestamps && !triedTimestamps) {
				triedTimestamps = true;
				after503 = true;
				if (!live()) return { abandoned: true };
				req = this.build(req.profile, chunk, true);
				continue;
			}
			if (status === 429) {
				if (dailyLimit(message)) return { error: makeError("rate", message, texts, status, MSG_DAILY, secrets) };
				if (!triedRate) {
					triedRate = true;
					if (!live()) return { abandoned: true };
					await this.wait(retryAfterMs(res.headers));
					if (!live()) return { abandoned: true };
					continue;
				}
			}
			if ((status === 500 || status === 502 || status === 504) && !triedServer) {
				triedServer = true;
				if (!live()) return { abandoned: true };
				await this.wait(SERVER_RETRY_MS);
				if (!live()) return { abandoned: true };
				continue;
			}
			return { error: makeError(kind, message, texts, status, undefined, secrets) };
		}
	}

	private wait(ms: number): Promise<void> {
		return new Promise((resolve) => {
			this.clock.setTimeout(resolve, ms);
		});
	}

	/** `secret` is the key that was sent, kept in memory only so error text can be cleaned of it. */
	private async send(b: Built): Promise<{ response: HttpResponse; secret: string } | { error: TtsError }> {
		const headers: Record<string, string> = {};
		let origin = "";
		let parsed: URL | null = null;
		try {
			parsed = new URL(b.url);
			origin = parsed.origin;
		} catch {
			parsed = null;
		}
		if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
			return { error: { kind: "setup", message: "The speech server address is not valid." } };
		}
		if (b.profile.keyId) {
			if (b.profile.source === "openrouter" && (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== OPENROUTER_HOST)) {
				return { error: { kind: "setup", message: "The OpenRouter key is only sent to openrouter.ai." } };
			}
			if (parsed.protocol === "http:" && !isLocalHost(parsed.hostname)) {
				return { error: { kind: "setup", message: "This address is not encrypted, so the key cannot be sent. Use https." } };
			}
			const secret = this.readSecret(b.profile.keyId);
			if (secret) headers.Authorization = `Bearer ${secret}`;
			else if (b.profile.source === "openrouter") return { error: { kind: "setup", message: MSG_NO_SECRET } };
		}
		let timeoutMs = BASE_TIMEOUT_MS + TIMEOUT_PER_CHAR_MS * b.input.length;
		if (b.profile.source === "local" && !this.warmOrigins.has(origin)) timeoutMs = Math.max(timeoutMs, LOCAL_FIRST_TIMEOUT_MS);
		try {
			const response = await this.transport({ url: b.url, method: "POST", headers, body: JSON.stringify(b.body), timeoutMs });
			this.warmOrigins.add(origin);
			// A server may echo the key in its error text ("Invalid key: ..."); it must never reach a message.
			const secret = headers.Authorization ? headers.Authorization.slice(7) : "";
			return { response: secret ? withoutSecret(response, secret) : response, secret };
		} catch (e) {
			if (errorName(e) === "TimeoutError") return { error: { kind: "timeout", message: SENTENCE.timeout } };
			return { error: { kind: "network", message: SENTENCE.network } };
		}
	}

	/** Read at the moment of sending and never kept. */
	private readSecret(id: string): string | null {
		try {
			const v = this.env.app.secretStorage.getSecret(id);
			return typeof v === "string" && v ? v : null;
		} catch {
			return null;
		}
	}

	private parse(res: HttpResponse, b: Built, chunk: SpeechChunk): Parsed {
		let bytes = res.bytes;
		if (!bytes || !bytes.byteLength) return { invalid: true };
		let mime = headerValue(res.headers, "content-type");
		let kind = detectAudio(bytes);
		let serverWords: ServerWord[] | null = null;
		if (kind === "json") {
			const obj = parseJson(bytes);
			if (!isObj(obj)) return { invalid: true };
			if (obj.error !== undefined && obj.error !== null && obj.error !== false) {
				const code = isObj(obj.error) ? num(obj.error.code) : null;
				const status = code !== null && code >= 400 && code < 600 ? code : 500;
				return { bodyError: { status, message: serverMessage(obj) } };
			}
			const audio = str(obj.audio);
			if (!audio) {
				if (str(obj.url)) return { error: makeError("request", "", [], undefined, "The speech server sent a link instead of audio.") };
				return { invalid: true };
			}
			mime = str(obj.media_type) ?? str(obj.audio_format) ?? undefined;
			serverWords = readWords(obj);
			bytes = base64ToBytes(audio);
			if (!bytes.byteLength) return { invalid: true };
			kind = detectAudio(bytes);
			if (kind === "json") return { invalid: true };
		}
		let format: AudioFormat;
		let duration: number;
		const pcmMime = !!mime && /audio\/(pcm|l16)/i.test(mime);
		const pcmWanted = b.profile.format === "pcm" || pcmMime;
		let seconds = kind === "mp3" ? mp3Duration(bytes) : null;
		// Raw PCM can start with bytes that look like an MPEG header (FF FF near silence): no ID3 and no frame walk.
		if (kind === "mp3" && seconds === null && pcmWanted && !startsWithId3(bytes)) kind = "unknown";
		if (kind === "mp3") {
			if (seconds === null) return { invalid: true };
			format = "mp3";
			duration = seconds;
		} else if (kind === "wav") {
			bytes = fixWavSizes(bytes);
			const info = parseWav(bytes);
			if (!info || info.dataLength <= 0) return { invalid: true };
			format = "wav";
			duration = info.duration;
		} else if (kind === "unknown" && pcmWanted) {
			const rate = pcmRateFromContentType(mime) ?? b.profile.pcmRate;
			if (!rate) return { error: makeError("request", "", [], undefined, "The server sent raw audio with no sample rate.") };
			bytes = pcmToWav(bytes, rate);
			const info = parseWav(bytes);
			if (!info || info.dataLength <= 0) return { invalid: true };
			format = "wav";
			duration = info.duration;
		} else if (kind === "ogg" || kind === "flac") {
			return { error: makeError("request", "", [], undefined, "The speech server sent a kind of audio this player cannot use.") };
		} else {
			return { invalid: true };
		}
		const chars = b.input.length;
		if (!(duration > 0) || (chars > FLOOR_MIN_CHARS && duration < chars / FLOOR_CHARS_PER_SECOND)) return { invalid: true };
		return {
			clip: {
				chunkId: chunk.id,
				key: b.key,
				bytes,
				format,
				serverWords,
				words: this.timesFor(chunk, serverWords, duration),
				duration,
			},
		};
	}

	private timesFor(chunk: SpeechChunk, serverWords: ServerWord[] | null, duration: number): WordTime[] {
		try {
			return serverWords ? alignWordTimes(chunk.text, chunk.lang, serverWords, duration) : estimateWordTimes(chunk.text, chunk.lang, duration);
		} catch {
			return [];
		}
	}

	/* ── Requests and profiles ───────────────────────────────────────────── */

	private profileFor(lang: string): ServerProfile | null {
		try {
			const res = resolveProfile(this.env, lang || "und");
			return res.ok ? res.profile : null;
		} catch {
			return null;
		}
	}

	/** `withWindow` false: whether timestamps are wanted at all, ignoring the temporary window after a 503. */
	private exactWords(profile: ServerProfile, withWindow = true): boolean {
		if (!profile.wordTimestamps) return false;
		if (profile.source === "openrouter") {
			const until = this.noTimestampsUntil.get(profile.model);
			if (withWindow && until !== undefined && this.clock.now() < until) return false;
			return !this.noTimestamps.has(profile.model);
		}
		return !!profile.captionUrl && !this.captionOff.has(profile.captionUrl);
	}

	private build(profile: ServerProfile, chunk: SpeechChunk, dropTimestamps = false): Built {
		const input = profile.bracketSwap ? chunk.text.replace(/\[/g, "(").replace(/\]/g, ")") : chunk.text;
		const exact = !dropTimestamps && this.exactWords(profile);
		const caption = exact && profile.source === "local" && !!profile.captionUrl;
		const timestamps = exact && profile.source === "openrouter";
		const body: Record<string, unknown> = { model: profile.model, input };
		if (profile.voice) body.voice = profile.voice;
		body.response_format = profile.format;
		if (timestamps) body.timestamp_granularities = ["word"];
		for (const key of Object.keys(profile.extra)) {
			if (FORBIDDEN_KEYS.indexOf(key) >= 0 || key in body) continue;
			body[key] = profile.extra[key];
		}
		if (caption) body.return_timestamps = true;
		const url = caption && profile.captionUrl ? profile.captionUrl : profile.speechUrl;
		return { url, body, key: hashKey(url + "\n" + JSON.stringify(body)), input, timestamps, caption, profile };
	}

	private kindFor(profile: ServerProfile): "swap" | "stream" {
		if (profile.format !== "mp3" || this.swapThisPlay || this.streamFailures >= STREAM_FAILURE_LIMIT) return "swap";
		try {
			return this.streamOk() ? "stream" : "swap";
		} catch {
			return "swap";
		}
	}

	private remember(chunk: SpeechChunk): void {
		this.seen.delete(chunk.id);
		this.seen.set(chunk.id, chunk);
		while (this.seen.size > SEEN_MAX) {
			const oldest = this.seen.keys().next().value;
			if (oldest === undefined) break;
			this.seen.delete(oldest);
		}
	}

	/* ── Cache ───────────────────────────────────────────────────────────── */

	private cacheGet(key: string): Clip | null {
		const clip = this.cache.get(key);
		if (!clip || !clip.bytes.byteLength) return null;
		this.cache.delete(key);
		this.cache.set(key, clip);
		return clip;
	}

	private cachePut(key: string, clip: Clip): void {
		this.cache.delete(key);
		this.cache.set(key, clip);
		const limit = this.env.platform.mobile ? CACHE_MOBILE : CACHE_DESKTOP;
		while (this.cache.size > limit) {
			const oldest = this.cache.keys().next().value;
			if (oldest === undefined) break;
			const gone = this.cache.get(oldest);
			this.cache.delete(oldest);
			let shared = false;
			for (const c of this.cache.values()) if (c === gone) shared = true;
			// Memory: the sink holds its own copy of anything it still plays.
			if (gone && !shared) gone.bytes = new ArrayBuffer(0);
		}
	}

	/* ── Sink and clock ──────────────────────────────────────────────────── */

	private createSink(kind: "swap" | "stream"): ClipSink {
		let sink: ClipSink | null = null;
		const mine = (): boolean => !this.disposed && sink !== null && sink === this.sink;
		const events: SinkEvents = {
			onTick: () => {
				if (mine()) this.tick();
			},
			onClipEnd: (id) => {
				if (mine() && sink) this.onClipEnd(sink, id);
			},
			onWaiting: (waiting) => {
				if (!mine() || this.token === null || !this.cb) return;
				this.cb.onStalled(this.token, waiting);
			},
			onExternalPause: () => {
				if (!mine()) return;
				this.setPlaying(false);
				if (this.cur) this.held = true;
				if (this.token !== null && this.cb) this.cb.onPaused(this.token, "os");
			},
			onExternalPlay: () => {
				if (!mine()) return;
				this.setPlaying(true);
				this.held = false;
				if (this.token !== null && this.cb) this.cb.onResumed(this.token);
				this.pump();
			},
			onError: (kind) => {
				if (!mine() || !sink) return;
				if (kind === "not-allowed") this.fail({ kind: "not-allowed", message: MSG_NOT_ALLOWED });
				else if (sink.kind === "stream") this.recover();
				else this.fail({ kind: "engine", message: MSG_PLAY_FAILED });
			},
		};
		sink = this.makeSink(kind, events);
		sink.setRate(this.rate);
		sink.setVolume(this.volume);
		return sink;
	}

	private dropSink(): void {
		const sink = this.sink;
		this.sink = null;
		if (sink) {
			try {
				sink.dispose();
			} catch {
				// Already gone.
			}
		}
	}

	private startPlay(): void {
		const sink = this.sink;
		if (!sink) return;
		this.setPlaying(true);
		const run = this.run;
		let p: Promise<void>;
		try {
			p = sink.play();
		} catch (e) {
			p = Promise.reject(e instanceof Error ? e : new Error("play failed"));
		}
		p.catch((e: unknown) => {
			if (this.disposed || sink !== this.sink || run !== this.run) return;
			if (errorName(e) === "NotAllowedError") this.fail({ kind: "not-allowed", message: MSG_NOT_ALLOWED });
			else if (errorName(e) === "AbortError") return;
			else if (sink.kind === "stream") this.recover();
			else this.fail({ kind: "engine", message: MSG_PLAY_FAILED });
		});
	}

	private setPlaying(on: boolean): void {
		this.playing = on;
		if (on) this.startTimer();
		else if (this.timer !== null) {
			this.clock.clearTimeout(this.timer);
			this.timer = null;
		}
	}

	private startTimer(): void {
		if (this.timer !== null || this.disposed) return;
		const loop = (): void => {
			this.timer = null;
			if (!this.playing || this.disposed) return;
			this.tick();
			if (this.playing && this.timer === null && !this.disposed) this.timer = this.clock.setTimeout(loop, TICK_MS);
		};
		this.timer = this.clock.setTimeout(loop, TICK_MS);
	}

	private clearHush(): void {
		if (this.hushTimer === null) return;
		this.clock.clearTimeout(this.hushTimer);
		this.hushTimer = null;
	}

	private tick(): void {
		const sink = this.sink;
		if (!sink || this.token === null || !this.cb) return;
		const pos = sink.position();
		if (!pos) return;
		const entry = this.queue.find((e) => e.chunk.id === pos.clipId && !e.ended);
		if (!entry || entry.token !== this.token) return;
		const token = this.token;
		if (!entry.started) {
			entry.started = true;
			this.cb.onStart(token);
			if (this.token !== token) return;
		}
		this.emitWord(entry, pos.time);
	}

	private emitWord(entry: Entry, time: number): void {
		const i = wordAt(entry.words, time);
		if (i < 0 || i === entry.lastWord || this.token === null || !this.cb) return;
		entry.lastWord = i;
		const w = entry.words[i];
		this.cb.onWord(this.token, w.start, w.end);
	}

	private onClipEnd(sink: ClipSink, id: string): void {
		const entry = this.queue.find((e) => e.chunk.id === id && !e.ended);
		if (!entry) return;
		entry.ended = true;
		this.playedChars += entry.chunk.text.length;
		this.playedSeconds += entry.duration;
		const token = this.token;
		if (token !== null && entry.token === token && this.cb) {
			const cb = this.cb;
			if (!entry.started) {
				entry.started = true;
				cb.onStart(token);
			}
			if (this.token === token) cb.onEnd(token);
		}
		if (this.disposed || sink !== this.sink) return;
		const at = this.queue.indexOf(entry);
		if (at >= 0) {
			sink.trimBefore(id);
			this.queue.splice(0, at);
		}
		this.pump();
	}

	/** Start of the word under the play head, else where the request started. */
	private currentChar(): number {
		const cur = this.cur;
		if (!cur) return 0;
		const entry = this.queued(cur.chunk.id);
		if (entry && entry.token === this.token && entry.lastWord >= 0 && !entry.ended) return entry.words[entry.lastWord].start;
		return cur.fromChar;
	}

	/** One silent switch from the stream to a swap sink, from the current word. The rest of this play stays on it. */
	private recover(): void {
		this.streamFailures++;
		const cur = this.cur;
		const profile = cur ? this.profileFor(cur.chunk.lang) : null;
		if (!cur || !profile || this.token === null) {
			this.dropSink();
			return;
		}
		// The sink startJump makes below is a swap sink even while the count is under the limit: no loop.
		this.swapThisPlay = true;
		const keep = this.prefetchList.slice();
		const req: SpeakRequest = { ...cur, fromChar: this.currentChar(), token: this.token };
		// The listener paused: the swap sink must not start the sound again.
		const held = this.held;
		this.dropSink();
		this.cur = req;
		this.startJump(req, profile, keep, held);
	}

	private abandonRun(): void {
		this.run++;
		this.held = false;
		this.queue = [];
		this.prefetchList = [];
		this.jump = null;
		this.seqWait = null;
		this.failed.clear();
	}

	/** Final error: nothing plays or loads afterwards for this run. */
	private fail(err: TtsError): void {
		const token = this.token;
		const cb = this.cb;
		this.abandonRun();
		this.unbind();
		this.setPlaying(false);
		if (this.sink) {
			this.sink.pause();
			this.sink.reset();
		}
		if (token !== null && cb) cb.onError(token, err);
	}

	/** Deliver a callback outside speak(), and only while this token is still the latest. */
	private later(token: number, fn: () => void): void {
		void Promise.resolve().then(() => {
			if (!this.disposed && this.token === token) fn();
		});
	}
}
