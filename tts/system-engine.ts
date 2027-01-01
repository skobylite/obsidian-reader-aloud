// reader-aloud: the system voice engine (window.speechSynthesis).
// Platform objects come through SpeechBackend, so tests can drive a fake synth.

import { Notice } from "obsidian";
import {
	CHARS_PER_SECOND,
	type ChunkPolicy, type EngineAvailability, type EngineCaps, type EngineEnv, type PausePoint, type PlatformInfo,
	type SpeakCallbacks, type SpeakRequest, type TtsEngine, type TtsError,
} from "./types";
import { chooseSystemVoice, primaryLanguage, toVoiceInfo, type SystemVoiceInfo } from "./voices";

export interface SpeechBackend {
	synth: SpeechSynthesis;
	createUtterance(text: string): SpeechSynthesisUtterance;
	setTimeout(fn: () => void, ms: number): number;
	clearTimeout(id: number): void;
	now(): number;
	/** Tells the user something once, for example that a language has no voice. */
	notify?(text: string): void;
}

export function browserSpeechBackend(win: Window): SpeechBackend | null {
	const ctor = (win as unknown as { SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance }).SpeechSynthesisUtterance;
	const synth = (win as unknown as { speechSynthesis?: SpeechSynthesis }).speechSynthesis;
	if (!synth || typeof ctor !== "function") return null;
	return {
		synth,
		createUtterance: (text) => new ctor(text),
		setTimeout: (fn, ms) => win.setTimeout(fn, ms),
		clearTimeout: (id) => win.clearTimeout(id),
		now: () => (win.performance ? win.performance.now() : Date.now()),
		notify: (text) => { new Notice(text); },
	};
}

// Measured on macOS: speak() right after cancel() sometimes never starts; 80 ms cures it.
const SETTLE_MIN_MS = 80;
const SETTLE_MAX_MS = 300;
const RETRY_WAIT_MS = 150;
const START_WAIT_MS = 4000;
const START_WAIT_LONG_MS = 8000;
const START_TRIES = 3;
const VOICE_WAIT_MS = 2000;
// An utterance of ours that ended this recently explains synth.speaking on its own.
const OWN_END_GRACE_MS = 250;

/** iPhone and iPad: one silent utterance inside the play tap lets a later fallback speak outside a tap. */
const IOS_FALLBACK_UNLOCK = true;

/** The platform gate of SystemEngine.unlock(): only iOS, and only while the feature is on. */
export function unlockWanted(enabled: boolean, os: PlatformInfo["os"]): boolean {
	return enabled && os === "ios";
}

const MSG_NO_START = "System speech did not start. Check that Obsidian is not muted.";
const MSG_STOPPED = "System speech stopped responding.";
const MSG_FAILED = "System speech failed.";
const MSG_NOT_ALLOWED = "System speech needs a tap to start. Press play again.";
const MSG_UNSUPPORTED = "System speech is not available on this device.";
const MSG_NO_VOICES = "No system voices were found on this device.";

const TRAILING_PUNCT = ".,;:!?\u2026\"'\u201d\u2019)]}\u00bb\u203a\u2014\u2013-";

interface Active {
	token: number;
	req: SpeakRequest;
	cb: SpeakCallbacks;
	/** Offset in chunk.text where the current utterance starts. */
	offset: number;
	/** The utterance being spoken; null while waiting for a cancel to settle. */
	utt: SpeechSynthesisUtterance | null;
	serial: number;
	started: boolean;
	stalled: boolean;
	/** Start of the last reported word in chunk.text, or -1. */
	lastWord: number;
	tries: number;
	respoken: boolean;
	timer: number | null;
}

interface Settle {
	utt: SpeechSynthesisUtterance | null;
	terminal: boolean;
	at: number;
	min: number;
	minTimer: number | null;
	maxTimer: number | null;
}

function isSpace(ch: string): boolean {
	return ch === " " || ch === "\n" || ch === "\t" || ch === "\r" || ch === "\u00a0" || ch === "\u2009" || ch === "\u202f";
}

function primaryOf(tag: string): string {
	return primaryLanguage(tag || "");
}

/** "Welsh" for "cy"; the tag itself when the platform has no names. */
function languageName(tag: string): string {
	try {
		const names = new Intl.DisplayNames(["en"], { type: "language" });
		return names.of(primaryOf(tag)) ?? tag;
	} catch {
		return tag;
	}
}

export class SystemEngine implements TtsEngine {
	readonly kind = "system" as const;
	private cur: Active | null = null;
	private settle: Settle | null = null;
	private held: PausePoint | null = null;
	private serial = 0;
	private longWait = true;
	private lastOwnEnd = -Infinity;
	private disposed = false;
	/** unlock() has spoken its silent utterance in this window. */
	private unlocked = false;
	private latestToken = -1;
	private voiceWaiters: (() => void)[] = [];
	/** When each primary language without a voice was last mentioned. */
	/** Languages already told "no system voice": once for each language while the plugin runs. */
	private noVoiceSaid = new Set<string>();
	private readonly onVoices = (): void => {
		this.longWait = true;
		for (const w of this.voiceWaiters.splice(0)) w();
	};

	constructor(private readonly env: EngineEnv, private readonly backend: SpeechBackend | null) {
		const synth = backend?.synth;
		if (synth && typeof synth.addEventListener === "function") synth.addEventListener("voiceschanged", this.onVoices);
	}

	prime(): void {
		// Speaking synchronously inside the gesture is what iOS needs; no prime utterance (MOB M4).
	}

	/** WebKit lets speechSynthesis speak outside a gesture only after one speak() inside a gesture.
	 *  Speaks one silent, empty utterance, at most once for this engine. No callbacks, no timers. */
	unlock(): void {
		const backend = this.backend;
		// Not in the settle wait after our own cancel: a speak() that soon may never start.
		if (!backend || this.disposed || this.unlocked || this.cur || this.settle) return;
		if (!unlockWanted(IOS_FALLBACK_UNLOCK, this.env.platform.os)) return;
		try {
			if (backend.synth.speaking || backend.synth.paused) return;
			const utt = backend.createUtterance("");
			utt.volume = 0;
			backend.synth.speak(utt);
			this.unlocked = true;
		} catch {
			// The unlock is a best effort; reading still works inside a tap.
		}
	}

	async availability(): Promise<EngineAvailability> {
		if (!this.backend) return { ok: false, reason: "unsupported", message: MSG_UNSUPPORTED };
		const voices = await this.loadVoices();
		if (!voices.length) return { ok: false, reason: "no-voices", message: MSG_NO_VOICES };
		return { ok: true };
	}

	async listVoices(): Promise<SystemVoiceInfo[]> {
		if (!this.backend) return [];
		return this.loadVoices();
	}

	caps(): EngineCaps {
		const ios = this.env.platform.os === "ios";
		return {
			wordEvents: "exact",
			resumeInPlace: false,
			rate: { min: 0.5, max: ios ? 2 : 3 },
			volume: !ios,
		};
	}

	policy(): ChunkPolicy {
		return { maxChars: 400, mergeUpTo: 0 };
	}

	speak(req: SpeakRequest, cb: SpeakCallbacks): void {
		if (this.disposed) return;
		this.latestToken = req.token;
		this.held = null;
		if (!this.backend) {
			this.later(req.token, () => cb.onError(req.token, { kind: "setup", message: MSG_UNSUPPORTED }));
			return;
		}
		const prev = this.cur;
		if (prev) this.drop(prev);
		const a: Active = {
			token: req.token, req, cb, offset: req.fromChar, utt: null, serial: 0,
			started: false, stalled: false, lastWord: -1, tries: 0, respoken: false, timer: null,
		};
		this.cur = a;
		if (this.settle) return;
		const synth = this.backend.synth;
		if (!prev && (synth.speaking || synth.paused) && this.backend.now() - this.lastOwnEnd > OWN_END_GRACE_MS) {
			// Someone else's speech, or a stuck queue: clear it once before ours.
			this.cancelSynth();
			if (this.env.platform.os === "ios") {
				// iOS needs speak() inside the gesture; the start watchdog covers a lost first utterance.
				this.utter(a);
				return;
			}
			this.beginSettle(null, SETTLE_MIN_MS);
			return;
		}
		this.utter(a);
	}

	pause(): PausePoint | null {
		const a = this.cur;
		if (!a) {
			const h = this.held;
			this.held = null;
			return h;
		}
		const point = { char: a.lastWord >= 0 ? a.lastWord : a.req.fromChar, resumable: false };
		this.drop(a);
		this.cur = null;
		return point;
	}

	resume(): boolean {
		return false;
	}

	stop(): void {
		this.held = null;
		this.latestToken = -1;
		// A later session's first start may again be slow (a voice unloaded while idle).
		this.longWait = true;
		const a = this.cur;
		if (!a) return;
		this.drop(a);
		this.cur = null;
	}

	prefetch(): void {
		// System speech needs no audio ahead of time.
	}

	hasAudio(): boolean {
		return true;
	}

	setRate(): "live" | "restart" {
		return "restart";
	}

	setVolume(): "live" | "restart" {
		return "restart";
	}

	estimateSeconds(chars: number, rate: number): number {
		const r = rate > 0 ? rate : 1;
		return chars / (CHARS_PER_SECOND * r);
	}

	voiceLabel(lang: string): string {
		const infos = this.voices().infos;
		if (!infos.length) return "System voice";
		const v = chooseSystemVoice(infos, lang, this.env.device.get().systemVoices, this.env.platform);
		if (!v) return "System voice (no voice for this language)";
		const want = lang.toLowerCase().split(/[-_]/)[0];
		const have = v.lang.toLowerCase().split(/[-_]/)[0];
		if (want !== "und" && want !== have) return `${v.name} (no voice for this language)`;
		return v.name;
	}

	dispose(): void {
		if (this.disposed) return;
		this.stop();
		this.disposed = true;
		const synth = this.backend?.synth;
		if (synth && typeof synth.removeEventListener === "function") synth.removeEventListener("voiceschanged", this.onVoices);
		this.endSettle();
		for (const w of this.voiceWaiters.splice(0)) w();
	}

	/* ── internals ─────────────────────────────────────────────────────── */

	private voices(): { raw: SpeechSynthesisVoice[]; infos: SystemVoiceInfo[] } {
		if (!this.backend) return { raw: [], infos: [] };
		let raw: SpeechSynthesisVoice[] = [];
		try {
			raw = this.backend.synth.getVoices() || [];
		} catch {
			raw = [];
		}
		return { raw, infos: raw.map(toVoiceInfo) };
	}

	private loadVoices(): Promise<SystemVoiceInfo[]> {
		const now = this.voices().infos;
		if (now.length || !this.backend || this.disposed) return Promise.resolve(now);
		const backend = this.backend;
		return new Promise((resolve) => {
			let done = false;
			const finish = (): void => {
				if (done) return;
				done = true;
				backend.clearTimeout(timer);
				const i = this.voiceWaiters.indexOf(finish);
				if (i >= 0) this.voiceWaiters.splice(i, 1);
				resolve(this.voices().infos);
			};
			const timer = backend.setTimeout(finish, VOICE_WAIT_MS);
			this.voiceWaiters.push(finish);
		});
	}

	/** Deliver a callback outside speak(), and only while this token is still the latest. */
	private later(token: number, fn: () => void): void {
		void Promise.resolve().then(() => {
			if (!this.disposed && this.latestToken === token) fn();
		});
	}

	private platformRate(rate: number): number {
		const { min, max } = this.caps().rate;
		let r = Number.isFinite(rate) ? Math.min(max, Math.max(min, rate)) : 1;
		if (this.env.platform.os === "win") {
			// Chromium truncates 10 * log10(rate) to a SAPI step; aim at the middle of the nearest step (SPE-5).
			const step = Math.round(10 * Math.log10(r));
			r = Math.min(10, Math.max(0.1, Math.pow(10, (step + 0.5 * Math.sign(step)) / 10)));
		}
		return r;
	}

	private utter(a: Active): void {
		const backend = this.backend;
		if (!backend) return;
		const text = a.req.chunk.text;
		let offset = Math.max(0, Math.min(a.offset, text.length));
		while (offset < text.length && isSpace(text.charAt(offset))) offset++;
		a.offset = offset;
		const spoken = text.slice(offset);
		if (!spoken.trim()) {
			// Nothing audible: report it as spoken so the caller moves on.
			const token = a.token;
			this.later(token, () => {
				if (this.cur !== a) return;
				this.cur = null;
				if (!a.started) a.cb.onStart(token);
				a.cb.onEnd(token);
			});
			return;
		}
		const { raw, infos } = this.voices();
		const chunkLang = a.req.chunk.lang;
		const choice = chooseSystemVoice(infos, chunkLang, this.env.device.get().systemVoices, this.env.platform);
		const voice = choice ? raw[infos.indexOf(choice)] : undefined;
		if (infos.length) this.checkVoiceLanguage(chunkLang, choice);
		const utt = backend.createUtterance(spoken);
		utt.lang = chunkLang && chunkLang !== "und" ? chunkLang : (voice ? voice.lang : "");
		if (voice) utt.voice = voice;
		utt.rate = this.platformRate(a.req.rate);
		utt.volume = Math.min(1, Math.max(0, Number.isFinite(a.req.volume) ? a.req.volume : 1));
		const serial = ++this.serial;
		a.serial = serial;
		a.utt = utt;
		const mine = (): boolean => this.cur === a && a.serial === serial && !this.disposed;
		utt.onstart = () => {
			if (mine()) this.handleStart(a);
		};
		utt.onboundary = (e: SpeechSynthesisEvent) => {
			if (mine()) this.handleBoundary(a, e);
		};
		utt.onend = () => {
			this.settleSeen(utt);
			if (mine()) this.handleEnd(a);
		};
		utt.onerror = (e: SpeechSynthesisErrorEvent) => {
			this.settleSeen(utt);
			if (mine()) this.handleError(a, e);
		};
		utt.onpause = () => {
			if (mine()) this.pausedByOs(a);
		};
		this.arm(a, this.longWait ? START_WAIT_LONG_MS : START_WAIT_MS, () => this.startTimedOut(a));
		try {
			backend.synth.speak(utt);
		} catch {
			this.fail(a, { kind: "engine", message: MSG_FAILED });
		}
	}

	/** One Notice when the book's language has no system voice and another voice reads it. */
	private checkVoiceLanguage(lang: string, choice: SystemVoiceInfo | null): void {
		const want = primaryOf(lang);
		if (!want || want === "und" || (choice && primaryOf(choice.lang) === want)) return;
		const backend = this.backend;
		if (!backend?.notify) return;
		if (this.noVoiceSaid.has(want)) return;
		this.noVoiceSaid.add(want);
		backend.notify(`No system voice for ${languageName(lang)}. Reading with the default voice.`);
	}

	private handleStart(a: Active): void {
		this.longWait = false;
		a.tries = 0;
		if (a.stalled) {
			a.stalled = false;
			a.cb.onStalled(a.token, false);
		}
		this.armProgress(a, a.lastWord >= 0 ? a.lastWord : a.offset);
		if (!a.started) {
			a.started = true;
			a.cb.onStart(a.token);
		}
	}

	private handleBoundary(a: Active, e: SpeechSynthesisEvent): void {
		if (e.name !== "word") return;
		// Words prove the utterance is sounding, even when no start event came first.
		if (!a.started || a.stalled) this.handleStart(a);
		const text = a.req.chunk.text;
		let start = a.offset + (e.charIndex || 0);
		while (start < text.length && isSpace(text.charAt(start))) start++;
		if (start >= text.length) return;
		let end: number;
		const len = e.charLength;
		if (typeof len === "number" && len > 0) {
			end = Math.min(text.length, start + len);
		} else {
			end = start;
			while (end < text.length && !isSpace(text.charAt(end))) end++;
		}
		while (end > start + 1 && TRAILING_PUNCT.indexOf(text.charAt(end - 1)) >= 0) end--;
		a.lastWord = start;
		if (a.started) this.armProgress(a, start);
		a.cb.onWord(a.token, start, end);
	}

	private handleEnd(a: Active): void {
		this.clearTimer(a);
		this.cur = null;
		this.lastOwnEnd = this.backend ? this.backend.now() : 0;
		a.cb.onEnd(a.token);
	}

	private handleError(a: Active, e: SpeechSynthesisErrorEvent): void {
		this.clearTimer(a);
		this.cur = null;
		this.lastOwnEnd = this.backend ? this.backend.now() : 0;
		const code = e.error;
		if (code === "interrupted" || code === "canceled") {
			// Not our cancel (ours make the utterance stale first): someone else stopped us.
			this.held = { char: a.lastWord >= 0 ? a.lastWord : a.req.fromChar, resumable: false };
			a.cb.onPaused(a.token, "external");
			return;
		}
		if (code === "not-allowed") {
			a.cb.onError(a.token, { kind: "not-allowed", message: MSG_NOT_ALLOWED });
			return;
		}
		a.cb.onError(a.token, this.noVoicesOr(MSG_FAILED));
	}

	/** With no voices at all (Linux without speech-dispatcher), the source needs setting up. */
	private noVoicesOr(message: string): TtsError {
		return this.voices().raw.length === 0 ? { kind: "setup", message: MSG_NO_VOICES } : { kind: "engine", message };
	}

	/** Someone paused the window-wide synth (another plugin, an OS interruption): report, do not fight it. */
	private pausedByOs(a: Active): void {
		this.held = { char: a.lastWord >= 0 ? a.lastWord : a.req.fromChar, resumable: false };
		this.drop(a);
		if (this.cur === a) this.cur = null;
		a.cb.onPaused(a.token, "os");
	}

	private synthPaused(): boolean {
		try {
			return !!this.backend && this.backend.synth.paused;
		} catch {
			return false;
		}
	}

	private startTimedOut(a: Active): void {
		if (this.cur !== a) return;
		a.tries++;
		if (a.tries >= START_TRIES) {
			this.fail(a, this.noVoicesOr(MSG_NO_START));
			return;
		}
		this.retry(a, a.offset);
	}

	private progressTimedOut(a: Active): void {
		if (this.cur !== a) return;
		if (this.synthPaused()) {
			this.pausedByOs(a);
			return;
		}
		if (a.respoken) {
			this.fail(a, { kind: "engine", message: MSG_STOPPED });
			return;
		}
		a.respoken = true;
		this.retry(a, a.lastWord >= 0 ? a.lastWord : a.offset);
	}

	/** Cancel the current utterance, wait, and speak again from `from`. */
	private retry(a: Active, from: number): void {
		const utt = a.utt;
		this.clearTimer(a);
		a.utt = null;
		a.serial = 0;
		a.offset = from;
		if (!a.stalled) {
			a.stalled = true;
			a.cb.onStalled(a.token, true);
		}
		this.beginSettle(utt, RETRY_WAIT_MS);
		this.cancelSynth();
	}

	private fail(a: Active, err: TtsError): void {
		this.drop(a);
		if (this.cur === a) this.cur = null;
		a.cb.onError(a.token, err);
	}

	/** Make `a` silent: no more callbacks, and its sound is cancelled. */
	private drop(a: Active): void {
		this.clearTimer(a);
		const utt = a.utt;
		a.utt = null;
		a.serial = 0;
		if (utt) {
			this.beginSettle(utt, SETTLE_MIN_MS);
			this.cancelSynth();
		}
	}

	private cancelSynth(): void {
		try {
			this.backend?.synth.cancel();
		} catch {
			// Nothing to cancel.
		}
	}

	private beginSettle(utt: SpeechSynthesisUtterance | null, min: number): void {
		const backend = this.backend;
		if (!backend) return;
		this.endSettle();
		const s: Settle = { utt, terminal: utt === null, at: backend.now(), min, minTimer: null, maxTimer: null };
		this.settle = s;
		s.minTimer = backend.setTimeout(() => {
			s.minTimer = null;
			if (this.settle === s && s.terminal) this.finishSettle();
		}, min);
		s.maxTimer = backend.setTimeout(() => {
			s.maxTimer = null;
			if (this.settle === s) this.finishSettle();
		}, Math.max(min, SETTLE_MAX_MS));
	}

	private settleSeen(utt: SpeechSynthesisUtterance): void {
		const s = this.settle;
		if (!s || s.utt !== utt || s.terminal) return;
		s.terminal = true;
		if (this.backend && this.backend.now() - s.at >= s.min) this.finishSettle();
	}

	private endSettle(): void {
		const s = this.settle;
		if (!s || !this.backend) return;
		if (s.minTimer !== null) this.backend.clearTimeout(s.minTimer);
		if (s.maxTimer !== null) this.backend.clearTimeout(s.maxTimer);
		this.settle = null;
	}

	private finishSettle(): void {
		this.endSettle();
		const a = this.cur;
		if (a && !a.utt && !this.disposed) this.utter(a);
	}

	private arm(a: Active, ms: number, fn: () => void): void {
		const backend = this.backend;
		if (!backend) return;
		this.clearTimer(a);
		a.timer = backend.setTimeout(() => {
			a.timer = null;
			fn();
		}, ms);
	}

	private armProgress(a: Active, from: number): void {
		const remaining = Math.max(0, a.req.chunk.text.length - from);
		const est = this.estimateSeconds(remaining, this.platformRate(a.req.rate));
		const ms = Math.max(6000, (2 * est + 3) * 1000);
		this.arm(a, ms, () => this.progressTimedOut(a));
	}

	private clearTimer(a: Active): void {
		if (a.timer !== null && this.backend) this.backend.clearTimeout(a.timer);
		a.timer = null;
	}
}
