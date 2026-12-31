// reader-aloud: audio sinks for server voices. Each plays clips one after the other on one <audio> element.
// No obsidian import: the window comes in by injection, and only its own constructors are used.

import type { ClipSink, PlatformInfo, SinkClip, SinkEvents } from "./types";
import { mp3Duration, parseWav, silentWav } from "./wav";

type Win = Window & { Audio: typeof Audio; URL: typeof URL; Blob: typeof Blob; MediaSource?: MediaSourceClass };

interface MediaSourceClass {
	new (): MediaSource;
	isTypeSupported(type: string): boolean;
}

/** ManagedMediaSource (iOS 17.1+) is not in the TypeScript DOM library. */
interface ManagedSource extends MediaSource {
	readonly streaming?: boolean;
}

/** A clip whose bytes do not decode: a content problem, not a stream failure (HttpEngine tells them apart). */
function decodeError(): Error {
	const e = new Error("The audio could not be decoded.");
	e.name = "DecodeError";
	return e;
}

const TICK_MS = 50;
const SOURCE_OPEN_MS = 4000;
const STUCK_MS = 3000;
const EVICTED_MS = 1000;
const RESET_GAP = 2;
const LAST_END_SLACK = 0.3;
/** After endOfStream() the tail plays and the element ends; past this, the last clip counts as over anyway. */
const EOS_WAIT_MS = 1000;
const HOLD_AHEAD = 10;
const WAIT_REPORT_MS = 150;
/** More than this between two checks is a sleep (suspended app, frozen page); a hidden page still checks about once a second. */
const CHECK_GAP_MS = 2000;

function managedSourceClass(win: Window): MediaSourceClass | null {
	const c = (win as unknown as Record<string, unknown>).ManagedMediaSource;
	return typeof c === "function" ? (c as unknown as MediaSourceClass) : null;
}

function sourceClass(win: Window): { cls: MediaSourceClass; managed: boolean } | null {
	const managed = managedSourceClass(win);
	if (managed) return { cls: managed, managed: true };
	const plain = (win as Win).MediaSource;
	return typeof plain === "function" ? { cls: plain, managed: false } : null;
}

/** A continuous MP3 stream is possible in this window. */
export function streamSupported(win: Window): boolean {
	try {
		const found = sourceClass(win);
		return !!found && typeof found.cls.isTypeSupported === "function" && found.cls.isTypeSupported("audio/mpeg");
	} catch {
		return false;
	}
}

function wavDuration(bytes: ArrayBuffer): number | null {
	const info = parseWav(bytes);
	return info && Number.isFinite(info.duration) && info.duration > 0 ? info.duration : null;
}

function errorName(e: unknown): string {
	return e && typeof e === "object" && "name" in e ? String(e.name) : "";
}

/* ── Shared element handling ─────────────────────────────────────────────── */

abstract class BaseSink implements ClipSink {
	abstract readonly kind: "swap" | "stream";
	protected readonly w: Win;
	protected readonly audio: HTMLAudioElement;
	protected wantPlaying = false;
	protected disposed = false;
	protected rate = 1;
	private volume = 1;
	/** Pause and play events the sink caused itself and has not seen yet. */
	private ownPause = 0;
	private ownPlay = 0;
	private timer: number | null = null;
	private readonly listeners: { target: EventTarget; type: string; fn: EventListener }[] = [];

	constructor(win: Window, protected readonly events: SinkEvents, protected readonly platform: PlatformInfo) {
		this.w = win as Win;
		this.audio = new this.w.Audio();
		this.audio.preload = "auto";
		this.audio.preservesPitch = true;
		(this.audio as unknown as Record<string, unknown>).webkitPreservesPitch = true;
		this.on(this.audio, "pause", () => this.onPauseEvent());
		this.on(this.audio, "play", () => this.onPlayEvent());
		this.on(this.audio, "timeupdate", () => this.tick());
	}

	abstract prime(): void;
	abstract reset(): void;
	abstract append(clip: SinkClip): Promise<number>;
	abstract play(): Promise<void>;
	abstract position(): { clipId: string; time: number } | null;
	abstract seek(clipId: string, time: number): boolean;
	abstract trimBefore(clipId: string): void;
	protected abstract check(): void;

	/** Every handler is wrapped: nothing throws out of an event, and nothing runs after dispose. */
	protected on(target: EventTarget, type: string, fn: (e: Event) => void): void {
		const wrapped: EventListener = (e) => {
			if (this.disposed) return;
			try {
				fn(e);
			} catch {
				// A sink must never break the page's event loop.
			}
		};
		target.addEventListener(type, wrapped);
		this.listeners.push({ target, type, fn: wrapped });
	}

	protected offAll(target?: EventTarget): void {
		for (let i = this.listeners.length - 1; i >= 0; i--) {
			const l = this.listeners[i];
			if (target && l.target !== target) continue;
			l.target.removeEventListener(l.type, l.fn);
			this.listeners.splice(i, 1);
		}
	}

	pause(): void {
		if (this.disposed) return;
		this.wantPlaying = false;
		this.stopTimer();
		this.elementPause();
	}

	setRate(rate: number): void {
		if (!Number.isFinite(rate) || rate <= 0) return;
		this.rate = rate;
		this.applyRate();
	}

	setVolume(volume: number): void {
		if (!Number.isFinite(volume)) return;
		this.volume = Math.min(1, Math.max(0, volume));
		try {
			this.audio.volume = this.volume;
		} catch {
			// Some platforms (iOS) ignore or refuse element volume.
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.wantPlaying = false;
		this.stopTimer();
		this.offAll();
		try {
			this.audio.pause();
			this.audio.srcObject = null;
			this.audio.removeAttribute("src");
			this.audio.load();
		} catch {
			// Already released.
		}
		this.release();
	}

	protected abstract release(): void;

	protected applyRate(): void {
		try {
			this.audio.defaultPlaybackRate = this.rate;
			this.audio.playbackRate = this.rate;
		} catch {
			// Out of the platform's range: keep the last rate that worked.
		}
	}

	/** Pause the element for the sink's own reasons. The pause event that follows is not external. */
	protected elementPause(): void {
		if (this.audio.paused) return;
		this.audio.pause();
		// The element fires pause exactly when paused flips.
		if (this.audio.paused) this.ownPause++;
	}

	/** Start the element for the sink's own reasons. The play event that follows is not external. */
	protected elementPlay(): Promise<void> {
		if (!this.audio.paused) return Promise.resolve();
		let p: Promise<void> | undefined;
		try {
			p = this.audio.play();
		} catch (e) {
			return Promise.reject(e instanceof Error ? e : new Error("The audio element could not play."));
		}
		// The element fires play exactly when paused flips; a refused play() leaves it paused.
		if (!this.audio.paused) this.ownPlay++;
		return p ?? Promise.resolve();
	}

	/** A start the listener did not just ask for: failures go out as events. */
	protected autoPlay(): void {
		this.elementPlay().catch((e: unknown) => this.reportPlayError(e));
	}

	protected reportPlayError(e: unknown): void {
		if (this.disposed) return;
		const name = errorName(e);
		if (name === "AbortError") return;
		if (name === "NotAllowedError") this.events.onError("not-allowed", "Audio is blocked until you press play.");
		else this.events.onError("failed", "The audio element could not play.");
	}

	/** play() for the public API: resolves when started, AbortError (a pause came first) is not a failure. */
	protected startNow(): Promise<void> {
		return this.elementPlay().catch((e: unknown) => {
			if (errorName(e) === "AbortError") return;
			throw e;
		});
	}

	protected startTimer(): void {
		if (this.timer !== null || this.disposed) return;
		this.timer = this.w.setInterval(() => {
			if (this.disposed) return;
			try {
				this.tick();
			} catch {
				// See on().
			}
		}, TICK_MS);
	}

	protected stopTimer(): void {
		if (this.timer === null) return;
		this.w.clearInterval(this.timer);
		this.timer = null;
	}

	protected tick(): void {
		this.check();
		if (!this.disposed) this.events.onTick();
	}

	private onPauseEvent(): void {
		if (this.ownPause > 0) {
			this.ownPause--;
			return;
		}
		// Every natural end fires pause first, with ended already true.
		if (this.audio.ended) return;
		this.wantPlaying = false;
		this.stopTimer();
		this.onExternalPaused();
		this.events.onExternalPause();
	}

	private onPlayEvent(): void {
		if (this.ownPlay > 0) {
			this.ownPlay--;
			return;
		}
		this.wantPlaying = true;
		this.onExternalPlayed();
		this.startTimer();
		this.events.onExternalPlay();
	}

	protected onExternalPaused(): void {}

	/** A headset, lock screen or OS resume: the audio device may take a moment to start. */
	protected onExternalPlayed(): void {}

	/** A new source drops the element's queued events, our own pause and play among them. */
	protected sourceChanged(): void {
		this.ownPause = 0;
		this.ownPlay = 0;
	}
}

/* ── SwapSink ────────────────────────────────────────────────────────────── */

interface SwapClip {
	id: string;
	url: string;
	duration: number;
}

/** One blob URL for each clip. Works for every format the element can play. */
export class SwapSink extends BaseSink {
	readonly kind = "swap" as const;
	private clips: SwapClip[] = [];
	/** Index of the clip loaded in the element, -1 for none (or the prime sound). */
	private cur = -1;
	private curEnded = false;
	private pendingSeek: number | null = null;
	private primeUrl: string | null = null;
	private failedSent = false;

	constructor(win: Window, events: SinkEvents, platform: PlatformInfo) {
		super(win, events, platform);
		this.on(this.audio, "ended", () => this.onEnded());
		this.on(this.audio, "loadedmetadata", () => this.onMetadata());
		this.on(this.audio, "error", () => this.onElementError());
	}

	prime(): void {
		if (this.disposed || this.cur >= 0 || !this.audio.paused) return;
		try {
			const bytes = silentWav(0.05);
			if (bytes.byteLength <= 44) return;
			if (this.primeUrl) this.w.URL.revokeObjectURL(this.primeUrl);
			this.primeUrl = this.w.URL.createObjectURL(new this.w.Blob([bytes], { type: "audio/wav" }));
			this.audio.src = this.primeUrl;
			this.sourceChanged();
			this.applyRate();
			// Played inside the gesture so later play() calls are allowed on iOS.
			this.elementPlay().catch(() => undefined);
		} catch {
			// Priming is best effort.
		}
	}

	reset(): void {
		if (this.disposed) return;
		this.elementPause();
		for (const c of this.clips) this.w.URL.revokeObjectURL(c.url);
		this.clips = [];
		this.cur = -1;
		this.curEnded = false;
		this.pendingSeek = null;
		this.clearSrc();
	}

	append(clip: SinkClip): Promise<number> {
		if (this.disposed) return Promise.reject(new Error("The sink is closed."));
		const duration = clip.format === "wav" ? wavDuration(clip.bytes) : mp3Duration(clip.bytes);
		if (duration === null) return Promise.reject(decodeError());
		const url = this.w.URL.createObjectURL(new this.w.Blob([clip.bytes], { type: clip.format === "wav" ? "audio/wav" : "audio/mpeg" }));
		this.clips.push({ id: clip.id, url, duration });
		const idx = this.clips.length - 1;
		// The listener is still listening: a clip that arrives after the others ended starts by itself.
		if (this.wantPlaying && (this.cur < 0 || (this.curEnded && this.cur === idx - 1))) {
			this.load(idx);
			this.autoPlay();
		}
		return Promise.resolve(duration);
	}

	play(): Promise<void> {
		if (this.disposed) return Promise.resolve();
		this.wantPlaying = true;
		this.startTimer();
		if (this.cur < 0) {
			if (!this.clips.length) return Promise.resolve();
			this.load(0);
		} else if (this.curEnded) {
			if (this.cur + 1 >= this.clips.length) return Promise.resolve();
			this.load(this.cur + 1);
		}
		return this.startNow();
	}

	position(): { clipId: string; time: number } | null {
		// A queued clip that is not loaded yet starts at 0.
		if (this.cur < 0) return this.clips.length ? { clipId: this.clips[0].id, time: 0 } : null;
		if (this.curEnded) return this.cur + 1 < this.clips.length ? { clipId: this.clips[this.cur + 1].id, time: 0 } : null;
		const c = this.clips[this.cur];
		if (!c) return null;
		const t = this.pendingSeek ?? this.audio.currentTime;
		return { clipId: c.id, time: Math.min(Number.isFinite(t) ? t : 0, c.duration) };
	}

	seek(clipId: string, time: number): boolean {
		if (this.disposed) return false;
		const idx = this.clips.findIndex((c) => c.id === clipId);
		if (idx < 0) return false;
		const target = Math.max(0, Math.min(Number.isFinite(time) ? time : 0, Math.max(0, this.clips[idx].duration - 0.05)));
		if (idx === this.cur && !this.curEnded) {
			if (this.audio.readyState >= 1) this.audio.currentTime = target;
			else this.pendingSeek = target;
			return true;
		}
		this.load(idx);
		this.pendingSeek = target;
		if (this.wantPlaying) this.autoPlay();
		return true;
	}

	trimBefore(clipId: string): void {
		const idx = this.clips.findIndex((c) => c.id === clipId);
		// Never drop the clip in the element.
		const cut = this.cur >= 0 ? Math.min(idx, this.cur) : idx;
		if (cut <= 0) return;
		for (let i = 0; i < cut; i++) this.w.URL.revokeObjectURL(this.clips[i].url);
		this.clips.splice(0, cut);
		if (this.cur >= 0) this.cur -= cut;
	}

	protected check(): void {
		// The element's own ended event drives clip ends; nothing to poll.
	}

	protected release(): void {
		for (const c of this.clips) this.w.URL.revokeObjectURL(c.url);
		this.clips = [];
		if (this.primeUrl) this.w.URL.revokeObjectURL(this.primeUrl);
		this.primeUrl = null;
		this.cur = -1;
	}

	private load(idx: number): void {
		this.elementPause();
		this.cur = idx;
		this.curEnded = false;
		this.pendingSeek = null;
		this.failedSent = false;
		this.audio.src = this.clips[idx].url;
		this.sourceChanged();
		this.applyRate();
	}

	private clearSrc(): void {
		if (!this.audio.getAttribute("src")) return;
		this.audio.removeAttribute("src");
		this.audio.load();
		this.sourceChanged();
	}

	private currentIs(url: string): boolean {
		return this.audio.currentSrc === url || this.audio.src === url;
	}

	private onEnded(): void {
		if (this.cur < 0) {
			// The prime sound ended. A clip may be waiting for it.
			if (this.wantPlaying && this.clips.length) {
				this.load(0);
				this.autoPlay();
			}
			return;
		}
		const c = this.clips[this.cur];
		if (!c || this.curEnded || !this.currentIs(c.url)) return;
		this.curEnded = true;
		this.events.onClipEnd(c.id);
		if (this.disposed || this.cur < 0) return;
		if (this.curEnded && this.wantPlaying && this.cur + 1 < this.clips.length) {
			this.load(this.cur + 1);
			this.autoPlay();
		}
	}

	private onMetadata(): void {
		if (this.pendingSeek === null) return;
		const t = this.pendingSeek;
		this.pendingSeek = null;
		if (t > 0) this.audio.currentTime = t;
	}

	private onElementError(): void {
		if (this.cur < 0 || this.failedSent || !this.audio.getAttribute("src")) return;
		this.failedSent = true;
		this.events.onError("failed", "The audio element could not play this clip.");
	}
}

/* ── StreamSink ──────────────────────────────────────────────────────────── */

interface StreamClip {
	id: string;
	start: number;
	end: number;
	endSent: boolean;
}

/** One continuous MP3 stream (MediaSource or ManagedMediaSource). */
export class StreamSink extends BaseSink {
	readonly kind = "stream" as const;
	private ms: ManagedSource | null = null;
	private managed = false;
	private sb: SourceBuffer | null = null;
	private sourceUrl: string | null = null;
	private opened: Promise<void> | null = null;
	private chain: Promise<unknown> = Promise.resolve();
	private update: { resolve: () => void; reject: (e: Error) => void } | null = null;
	private streaming = true;
	private clips: StreamClip[] = [];
	/** Bumped by reset(): work queued for an older run is dropped. */
	private gen = 0;
	/** The next append starts a new run at `base`. */
	private fresh = true;
	private base = 0;
	private maxEnd = 0;
	private waiting = false;
	private waitingAt = 0;
	/** performance.now() when the current wait began. */
	private waitingSince = 0;
	private waitReported = false;
	private waitTimer: number | null = null;
	private failedSent = false;
	private lastT = -1;
	private lastMove = 0;
	private evictedSince = 0;
	/** performance.now() of the previous check while playing; 0 after a pause, a seek or a new source. */
	private lastCheck = 0;
	/** Operations queued on the source buffer and not yet finished. */
	private queued = 0;
	/** performance.now() of the endOfStream() that flushes the last clip's tail; null when none. */
	private eosAt: number | null = null;
	/** The element ended at the flushed end of the stream; play() would start again from 0. */
	private endedAtEos = false;

	constructor(win: Window, events: SinkEvents, platform: PlatformInfo) {
		super(win, events, platform);
		this.audio.disableRemotePlayback = true;
		this.on(this.audio, "ended", () => this.onStreamEnded());
		this.on(this.audio, "waiting", () => this.onWaitingEvent());
		this.on(this.audio, "playing", () => this.setWaiting(false));
		this.on(this.audio, "seeked", () => {
			this.audio.muted = false;
			this.lastMove = this.w.performance.now();
		});
		this.on(this.audio, "error", () => this.fail("The audio stream stopped with an error."));
	}

	prime(): void {
		if (this.disposed) return;
		try {
			this.ensureSource();
			// Inside the gesture: unlocks the element. With no intent to play yet, stop it again.
			this.elementPlay().catch(() => undefined);
			if (!this.wantPlaying) this.elementPause();
		} catch {
			// Priming is best effort.
		}
	}

	reset(): void {
		if (this.disposed) return;
		this.gen++;
		this.clips = [];
		this.fresh = true;
		this.setWaiting(false);
		this.evictedSince = 0;
		this.lastCheck = 0;
		this.eosAt = null;
		this.endedAtEos = false;
		if (this.maxEnd > 0) {
			this.base = this.maxEnd + RESET_GAP;
			// Silence whatever the decoder still holds until the new run's first seek lands.
			this.audio.muted = true;
		}
		const sb = this.sb;
		if (!sb) return;
		void this.enqueue(async () => {
			if (!this.isOpen() || this.sb !== sb) return;
			// abort() is refused on an ended source; nothing is mid-parse there.
			if (this.ms?.readyState === "open") sb.abort();
			// The media source duration can stay NaN with MP3 in sequence mode: use the buffered end.
			const b = sb.buffered;
			if (b.length) await this.removeRange(0, b.end(b.length - 1) + 1);
		}).catch(() => undefined);
	}

	append(clip: SinkClip): Promise<number> {
		if (this.disposed) return Promise.reject(new Error("The sink is closed."));
		if (clip.format !== "mp3") return Promise.reject(new Error("The stream plays MP3 only."));
		if (mp3Duration(clip.bytes) === null) return Promise.reject(decodeError());
		const gen = this.gen;
		try {
			this.ensureSource();
		} catch {
			this.fail("The audio stream could not start.");
			return Promise.reject(new Error("The audio stream could not start."));
		}
		return this.enqueue(async () => {
			await this.opened;
			await this.holdWhileNotStreaming(gen);
			const sb = this.sb;
			if (gen !== this.gen || this.disposed || !sb) throw new Error("The sink was reset.");
			const fresh = this.fresh;
			let start: number;
			// More data after the tail was flushed: the append reopens the source.
			this.eosAt = null;
			if (fresh) {
				if (this.ms?.readyState === "open") sb.abort();
				sb.timestampOffset = this.base;
				start = this.base;
			} else {
				start = this.clips.length ? this.clips[this.clips.length - 1].end : this.base;
			}
			try {
				await this.waitUpdate(() => sb.appendBuffer(clip.bytes));
			} catch (e) {
				if (gen === this.gen) this.fail("The audio stream refused a clip.");
				throw e instanceof Error ? e : new Error("The audio stream refused a clip.");
			}
			if (gen !== this.gen || this.disposed) throw new Error("The sink was reset.");
			const end = this.rangeEndFrom(start);
			// The bytes passed the MP3 frame walk: nothing buffered is the stream's fault, so the engine falls back to the swap sink.
			if (!(end > start)) throw new Error("The audio stream buffered nothing.");
			this.clips.push({ id: clip.id, start, end, endSent: false });
			this.maxEnd = Math.max(this.maxEnd, end);
			// New data after an underrun: the element needs a moment to move again, so the stuck clock starts over.
			this.lastMove = this.w.performance.now();
			if (fresh) {
				this.fresh = false;
				if (Math.abs(this.audio.currentTime - start) > 0.001) this.audio.currentTime = start;
				else this.audio.muted = false;
			} else if (this.endedAtEos) {
				// An ended element replays from the start on play(): place it at the new clip first.
				this.audio.currentTime = start;
			}
			this.endedAtEos = false;
			// The listener is still listening: the element resumes by itself, unless it was stopped.
			if (this.wantPlaying && this.audio.paused) this.autoPlay();
			return end - start;
		});
	}

	play(): Promise<void> {
		if (this.disposed) return Promise.resolve();
		this.wantPlaying = true;
		this.lastMove = this.w.performance.now();
		this.startTimer();
		try {
			this.ensureSource();
		} catch {
			return Promise.reject(new Error("The audio stream could not start."));
		}
		// Ended at the end of everything buffered: play() would replay from 0. The next append starts it.
		if (this.endedAtEos) return Promise.resolve();
		if (this.position() === null) {
			// Nothing to hear yet: leave the element running so the next clip starts by itself.
			this.autoPlay();
			return Promise.resolve();
		}
		return this.startNow().catch((e: unknown) => {
			if (errorName(e) !== "NotAllowedError") this.fail("The audio element could not play.");
			throw e;
		});
	}

	pause(): void {
		super.pause();
		this.setWaiting(false);
	}

	position(): { clipId: string; time: number } | null {
		const n = this.clips.length;
		if (!n || this.fresh) return null;
		// The last clip counts as over once its end was sent (the element waits about 0.1 s short of it).
		if (this.clips[n - 1].endSent) return null;
		const t = this.audio.currentTime;
		for (let i = 0; i < n; i++) {
			const c = this.clips[i];
			if (t < c.end || (i === n - 1 && t <= c.end)) {
				if (t < c.start) return i === 0 ? { clipId: c.id, time: 0 } : null;
				return { clipId: c.id, time: Math.min(t, c.end) - c.start };
			}
		}
		return null;
	}

	seek(clipId: string, time: number): boolean {
		if (this.disposed || this.fresh) return false;
		const idx = this.clips.findIndex((c) => c.id === clipId);
		if (idx < 0) return false;
		const c = this.clips[idx];
		const offset = Math.max(0, Math.min(Number.isFinite(time) ? time : 0, Math.max(0, c.end - c.start - 0.05)));
		for (let i = 0; i < this.clips.length; i++) this.clips[i].endSent = i < idx;
		this.setWaiting(false);
		this.lastMove = this.w.performance.now();
		this.lastCheck = 0;
		this.audio.currentTime = c.start + offset;
		// Inside the buffered sound again: the element is no longer at its end.
		this.endedAtEos = false;
		return true;
	}

	trimBefore(clipId: string): void {
		const idx = this.clips.findIndex((c) => c.id === clipId);
		if (idx < 0) return;
		const cut = this.clips[idx].start - 1;
		this.clips.splice(0, idx);
		const sb = this.sb;
		if (!sb || cut <= 0) return;
		void this.enqueue(async () => {
			if (!this.isOpen() || this.sb !== sb || !sb.buffered.length) return;
			if (sb.buffered.start(0) >= cut) return;
			await this.removeRange(0, cut);
		}).catch(() => undefined);
	}

	setRate(rate: number): void {
		super.setRate(rate);
		this.lastMove = this.w.performance.now();
	}

	protected check(): void {
		if (this.audio.paused || this.fresh || this.disposed) {
			this.lastCheck = 0;
			return;
		}
		const t = this.audio.currentTime;
		const now = this.w.performance.now();
		const slept = this.lastCheck > 0 && now - this.lastCheck > CHECK_GAP_MS;
		this.lastCheck = now;
		if (this.waiting && t > this.waitingAt + 0.05) this.setWaiting(false);
		for (let i = 0; i < this.clips.length && !this.disposed; i++) {
			const c = this.clips[i];
			if (c.endSent) continue;
			const next = this.clips[i + 1];
			let done: boolean;
			if (next) done = t >= next.start - 0.01;
			else if (t >= c.end - 0.02) done = true;
			// The element waits about 0.1 s short of the buffered end. With nothing appended after it,
			// endOfStream() lets that tail play; the clip ends on "ended" (or after EOS_WAIT_MS).
			else if (this.waiting && t >= c.end - LAST_END_SLACK) done = !this.flushTail(now);
			else done = false;
			if (!done) break;
			c.endSent = true;
			this.events.onClipEnd(c.id);
		}
		if (this.disposed || this.fresh) return;
		// The checker slept: the element had no chance to move, so the three measurements start over from now.
		if (slept) {
			this.lastMove = now;
			this.evictedSince = 0;
			if (this.waiting) this.waitingSince = now;
		}
		// A clock that stands still while sound is buffered ahead.
		if (t !== this.lastT) {
			this.lastT = t;
			this.lastMove = now;
		} else if (this.wantPlaying && !this.audio.seeking && this.bufferedAhead(t) > 0.5 && now - this.lastMove > STUCK_MS) {
			this.fail("The audio stream stopped moving.");
		}
		// The play head inside one of our clips whose data the platform dropped.
		const inClip = this.clips.some((c) => t >= c.start && t < c.end - 0.05);
		if (inClip && !this.isBuffered(t)) {
			if (!this.evictedSince) this.evictedSince = now;
			else if (now - this.evictedSince > EVICTED_MS) this.fail("The audio stream lost its buffered sound.");
		} else {
			this.evictedSince = 0;
		}
		// The platform dropped sound ahead of the play head (ManagedMediaSource eviction): the element waits
		// short of a hole that no later append fills. Waiting inside a clip that should run on past the data.
		if (this.waiting && now - this.waitingSince > EVICTED_MS) {
			const c = this.clips.find((x) => t >= x.start && t < x.end);
			const end = this.bufferedEnd(t);
			if (c && end !== null && c.end > end + 0.2) this.fail("The audio stream lost its buffered sound.");
		}
	}

	/** End of the buffered range that holds `t`, or null. */
	private bufferedEnd(t: number): number | null {
		const b = this.sb?.buffered;
		if (!b) return null;
		for (let i = 0; i < b.length; i++) if (t >= b.start(i) - 0.05 && t < b.end(i) + 0.05) return b.end(i);
		return null;
	}

	protected onExternalPaused(): void {
		this.setWaiting(false);
	}

	protected onExternalPlayed(): void {
		this.lastMove = this.w.performance.now();
	}

	protected release(): void {
		if (this.waitTimer !== null) this.w.clearTimeout(this.waitTimer);
		this.waitTimer = null;
		const pending = this.update;
		this.update = null;
		pending?.reject(new Error("The sink is closed."));
		if (this.sourceUrl) this.w.URL.revokeObjectURL(this.sourceUrl);
		this.sourceUrl = null;
		this.sb = null;
		this.ms = null;
		this.clips = [];
	}

	private ensureSource(): void {
		if (this.ms) return;
		const found = sourceClass(this.w);
		if (!found) throw new Error("No media source.");
		const ms = new found.cls() as ManagedSource;
		this.ms = ms;
		this.managed = found.managed;
		this.streaming = found.managed ? ms.streaming !== false : true;
		if (found.managed) {
			this.on(ms, "startstreaming", () => {
				this.streaming = true;
			});
			this.on(ms, "endstreaming", () => {
				this.streaming = false;
			});
		}
		this.opened = new Promise<void>((resolve, reject) => {
			const timer = this.w.setTimeout(() => {
				this.fail("The audio stream did not open.");
				reject(new Error("The audio stream did not open."));
			}, SOURCE_OPEN_MS);
			this.on(ms, "sourceopen", () => {
				this.w.clearTimeout(timer);
				if (this.sb) return resolve();
				try {
					const sb = ms.addSourceBuffer("audio/mpeg");
					sb.mode = "sequence";
					this.sb = sb;
					this.on(sb, "updateend", () => {
						const u = this.update;
						this.update = null;
						u?.resolve();
					});
					this.on(sb, "error", () => {
						const u = this.update;
						this.update = null;
						u?.reject(new Error("The audio stream refused a clip."));
					});
					resolve();
				} catch (e) {
					reject(e instanceof Error ? e : new Error("The audio stream could not start."));
				}
			});
		});
		this.opened.catch(() => undefined);
		let attached = false;
		if (found.managed) {
			try {
				this.audio.srcObject = ms;
				attached = this.audio.srcObject === ms;
			} catch {
				attached = false;
			}
		}
		if (!attached) {
			this.sourceUrl = this.w.URL.createObjectURL(ms);
			this.audio.src = this.sourceUrl;
		}
		this.lastCheck = 0;
		this.sourceChanged();
		this.applyRate();
	}

	private enqueue<T>(op: () => Promise<T>): Promise<T> {
		this.queued++;
		const p = this.chain.then(async () => {
			try {
				return await op();
			} finally {
				this.queued--;
			}
		});
		this.chain = p.catch(() => undefined);
		return p;
	}

	private waitUpdate(start: () => void): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			this.update = { resolve, reject };
			try {
				start();
			} catch (e) {
				this.update = null;
				reject(e instanceof Error ? e : new Error("The audio stream refused a clip."));
			}
		});
	}

	private removeRange(from: number, to: number): Promise<void> {
		const sb = this.sb;
		if (!sb || !(to > from)) return Promise.resolve();
		return this.waitUpdate(() => sb.remove(from, to));
	}

	/** ManagedMediaSource asks the page to stop feeding it; keep at least 10 s ahead regardless. */
	private async holdWhileNotStreaming(gen: number): Promise<void> {
		while (this.managed && !this.streaming && !this.disposed && gen === this.gen && this.bufferedAhead(this.audio.currentTime) >= HOLD_AHEAD) {
			await new Promise<void>((r) => this.w.setTimeout(r, 250));
		}
	}

	/** Open, or ended by flushTail (the next append or remove reopens it). */
	private isOpen(): boolean {
		return !!this.ms && (this.ms.readyState === "open" || this.ms.readyState === "ended");
	}

	/** True while the last clip's tail is being flushed; false when its end should be sent now. */
	private flushTail(now: number): boolean {
		if (this.eosAt !== null) return now - this.eosAt < EOS_WAIT_MS;
		const ms = this.ms;
		if (!ms || ms.readyState !== "open" || this.queued > 0 || this.sb?.updating) return false;
		try {
			ms.endOfStream();
		} catch {
			return false;
		}
		this.eosAt = now;
		return true;
	}

	/** Everything buffered has played: every clip not yet ended is over. */
	private onStreamEnded(): void {
		if (this.disposed || this.fresh) return;
		this.endedAtEos = true;
		this.setWaiting(false);
		for (const c of this.clips) {
			if (this.disposed) return;
			if (c.endSent) continue;
			c.endSent = true;
			this.events.onClipEnd(c.id);
		}
	}

	private rangeEndFrom(start: number): number {
		const b = this.sb?.buffered;
		if (!b) return start;
		let end = start;
		for (let i = 0; i < b.length; i++) {
			if (b.end(i) > start && b.start(i) <= start + 0.1) end = Math.max(end, b.end(i));
		}
		return end;
	}

	private isBuffered(t: number): boolean {
		const b = this.sb?.buffered;
		if (!b) return false;
		for (let i = 0; i < b.length; i++) if (t >= b.start(i) - 0.05 && t < b.end(i) + 0.05) return true;
		return false;
	}

	private bufferedAhead(t: number): number {
		const b = this.sb?.buffered;
		if (!b) return 0;
		for (let i = 0; i < b.length; i++) if (t >= b.start(i) - 0.05 && t < b.end(i)) return b.end(i) - t;
		return 0;
	}

	private onWaitingEvent(): void {
		this.waitingAt = this.audio.currentTime;
		this.setWaiting(true);
		this.check();
	}

	private setWaiting(waiting: boolean): void {
		if (waiting && !this.waiting) this.waitingSince = this.w.performance.now();
		this.waiting = waiting;
		if (!waiting) {
			if (this.waitTimer !== null) this.w.clearTimeout(this.waitTimer);
			this.waitTimer = null;
			if (this.waitReported) {
				this.waitReported = false;
				if (!this.disposed) this.events.onWaiting(false);
			}
			return;
		}
		if (this.waitReported || this.waitTimer !== null) return;
		// Seeks and starts wait for a few milliseconds: only a wait that lasts is a stalled state.
		this.waitTimer = this.w.setTimeout(() => {
			this.waitTimer = null;
			if (this.disposed || !this.waiting || this.audio.seeking || this.audio.paused) return;
			this.waitReported = true;
			try {
				this.events.onWaiting(true);
			} catch {
				// See on().
			}
		}, WAIT_REPORT_MS);
	}

	private fail(message: string): void {
		if (this.failedSent || this.disposed) return;
		this.failedSent = true;
		this.events.onError("failed", message);
	}
}
