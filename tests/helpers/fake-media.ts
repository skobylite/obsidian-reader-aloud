// reader-aloud: a fake window for tests/sinks.test.ts and tests/media.test.ts. An audio element, MediaSource,
// SourceBuffer, blob URLs and timers on one manual clock. Under the test's control: the element's clock
// (currentTime), its paused state and the buffered ranges. Events fire on a microtask, as in a browser.

import { setImmediate } from "node:timers";

type Listener = (e: { type: string }) => void;

export class FakeEvents {
	private l = new Map<string, Listener[]>();
	addEventListener(type: string, fn: Listener): void {
		const list = this.l.get(type) ?? [];
		list.push(fn);
		this.l.set(type, list);
	}
	removeEventListener(type: string, fn: Listener): void {
		this.l.set(type, (this.l.get(type) ?? []).filter((x) => x !== fn));
	}
	fire(type: string): void {
		for (const fn of (this.l.get(type) ?? []).slice()) fn({ type });
	}
	count(type: string): number {
		return (this.l.get(type) ?? []).length;
	}
}

export class FakeRanges {
	constructor(readonly r: Array<[number, number]>) {}
	get length(): number { return this.r.length; }
	start(i: number): number { return this.r[i][0]; }
	end(i: number): number { return this.r[i][1]; }
}

/** Sequence mode: each append adds `seconds(bytes)` after the previous one, or at timestampOffset after abort(). */
export class FakeSourceBuffer extends FakeEvents {
	mode = "segments";
	private offset = 0;
	updating = false;
	ranges: Array<[number, number]> = [];
	private next: number | null = null;
	/** Set to make the next appendBuffer fire "error" instead of "updateend". */
	failNext = false;
	appends = 0;
	constructor(readonly seconds: (bytes: ArrayBuffer) => number, private readonly parent: FakeMediaSource) { super(); }
	get buffered(): FakeRanges { return new FakeRanges(this.ranges.map((r) => [r[0], r[1]])); }
	get timestampOffset(): number { return this.offset; }
	set timestampOffset(v: number) {
		this.refuseWhileBusy();
		this.parent.reopen();
		this.offset = v;
	}
	appendBuffer(bytes: ArrayBuffer): void {
		this.refuseWhileBusy();
		this.parent.reopen();
		this.appends++;
		const start = this.next ?? this.timestampOffset;
		const end = start + this.seconds(bytes);
		this.next = end;
		const last = this.ranges[this.ranges.length - 1];
		if (last && Math.abs(last[1] - start) < 1e-6) last[1] = end;
		else this.ranges.push([start, end]);
		this.ranges.sort((a, b) => a[0] - b[0]);
		this.finish();
	}
	abort(): void {
		if (this.parent.readyState !== "open") throw new Error("InvalidStateError");
		this.next = null;
	}
	remove(from: number, to: number): void {
		this.refuseWhileBusy();
		this.parent.reopen();
		this.evict(from, to);
		this.finish();
	}
	/** Media Source Extensions refuse these while an operation runs or once the source is closed. */
	private refuseWhileBusy(): void {
		if (this.updating || this.parent.readyState === "closed") {
			const e = new Error("InvalidStateError");
			e.name = "InvalidStateError";
			throw e;
		}
	}
	/** Drop [from, to) from the buffered ranges, as a platform eviction does. */
	evict(from: number, to: number): void {
		const out: Array<[number, number]> = [];
		for (const [a, b] of this.ranges) {
			if (b <= from || a >= to) out.push([a, b]);
			else {
				if (a < from) out.push([a, from]);
				if (b > to) out.push([to, b]);
			}
		}
		this.ranges = out;
	}
	private finish(): void {
		this.updating = true;
		const fail = this.failNext;
		this.failNext = false;
		queueMicrotask(() => {
			this.updating = false;
			this.fire(fail ? "error" : "updateend");
		});
	}
}

export class FakeMediaSource extends FakeEvents {
	static made: FakeMediaSource[] = [];
	static isTypeSupported(type: string): boolean { return type === "audio/mpeg"; }
	readyState = "closed";
	sb: FakeSourceBuffer | null = null;
	constructor(readonly seconds: (bytes: ArrayBuffer) => number) {
		super();
		FakeMediaSource.made.push(this);
	}
	eosCalls = 0;
	addSourceBuffer(_type: string): FakeSourceBuffer {
		this.sb = new FakeSourceBuffer(this.seconds, this);
		return this.sb;
	}
	open(): void {
		this.readyState = "open";
		this.fire("sourceopen");
	}
	endOfStream(): void {
		if (this.readyState !== "open" || this.sb?.updating) throw new Error("InvalidStateError");
		this.eosCalls++;
		this.readyState = "ended";
		this.fire("sourceended");
	}
	/** An append, remove or new offset on an ended source opens it again. */
	reopen(): void {
		if (this.readyState !== "ended") return;
		this.readyState = "open";
		this.fire("sourceopen");
	}
}

export class FakeAudio extends FakeEvents {
	paused = true;
	ended = false;
	private time = 0;
	seeking = false;
	seeks = 0;
	muted = false;
	readyState = 4;
	volume = 1;
	playbackRate = 1;
	defaultPlaybackRate = 1;
	preservesPitch = true;
	disableRemotePlayback = false;
	preload = "";
	srcObject: unknown = null;
	plays = 0;
	private srcValue = "";
	/** What play() returns; the element is already playing when it resolves. */
	playResult: () => Promise<void> = () => Promise.resolve();
	set src(v: string) { this.srcValue = v; }
	get src(): string { return this.srcValue; }
	get currentSrc(): string { return this.srcValue; }
	getAttribute(name: string): string | null { return name === "src" && this.srcValue ? this.srcValue : null; }
	removeAttribute(name: string): void { if (name === "src") this.srcValue = ""; }
	load(): void {}
	get currentTime(): number { return this.time; }
	/** A seek, as in a browser: seeking now, "seeked" on a microtask. Use playTo() for time that plays. */
	set currentTime(v: number) {
		this.time = v;
		// A seek leaves the end, so the element is no longer ended.
		this.ended = false;
		this.seeks++;
		this.seeking = true;
		this.fire("seeking");
		queueMicrotask(() => {
			this.seeking = false;
			this.fire("seeked");
		});
	}
	/** The element's clock moves as it plays: no seek. */
	playTo(t: number): void {
		this.time = t;
	}
	play(): Promise<void> {
		this.plays++;
		// An ended element starts again from its earliest position.
		if (this.ended) this.currentTime = 0;
		if (this.paused) {
			this.paused = false;
			this.ended = false;
			queueMicrotask(() => this.fire("play"));
		}
		return this.playResult();
	}
	pause(): void {
		if (this.paused) return;
		this.paused = true;
		queueMicrotask(() => this.fire("pause"));
	}
	/** The OS pauses or resumes the element (headset, lock screen). */
	externalPause(): void {
		this.paused = true;
		this.fire("pause");
	}
	externalPlay(): void {
		this.paused = false;
		this.fire("play");
	}
	/** The clip in a swap sink played to its end. */
	finish(): void {
		this.ended = true;
		this.paused = true;
		this.fire("pause");
		this.fire("ended");
	}
}

interface Timer { at: number; fn: () => void; every: number | null }

export interface FakeWindow {
	win: Window;
	now: { t: number };
	tick(ms: number): void;
	/** The page sleeps for `ms` (suspended or frozen): the clock moves, no timer fires; overdue timers fire on the next tick. */
	sleep(ms: number): void;
	audios: FakeAudio[];
	urls: { made: number; revoked: string[] };
	mediaSources: FakeMediaSource[];
}

/** MPEG-1 layer III, 128 kbps, 44.1 kHz: 417 bytes and 1152 samples a frame. */
export const MP3_FRAME = 417;
export const MP3_FRAME_SECONDS = 1152 / 44100;

export function mp3(seconds: number): ArrayBuffer {
	const frames = Math.max(2, Math.round(seconds / MP3_FRAME_SECONDS));
	const out = new Uint8Array(frames * MP3_FRAME);
	for (let i = 0; i < frames; i++) {
		out[i * MP3_FRAME] = 0xff;
		out[i * MP3_FRAME + 1] = 0xfb;
		out[i * MP3_FRAME + 2] = 0x90;
		out[i * MP3_FRAME + 3] = 0x64;
	}
	return out.buffer;
}

export function fakeWindow(opts: { mediaSource?: boolean; managed?: boolean } = {}): FakeWindow {
	const now = { t: 0 };
	let seq = 0;
	const timers = new Map<number, Timer>();
	const audios: FakeAudio[] = [];
	const urls = { made: 0, revoked: [] as string[] };
	const mediaSources: FakeMediaSource[] = [];
	const seconds = (bytes: ArrayBuffer): number => (bytes.byteLength / MP3_FRAME) * MP3_FRAME_SECONDS;
	class Audio extends FakeAudio {
		constructor() {
			super();
			audios.push(this);
		}
	}
	class MediaSource extends FakeMediaSource {
		constructor() {
			super(seconds);
			mediaSources.push(this);
		}
	}
	const add = (fn: () => void, ms: number, every: boolean): number => {
		const id = ++seq;
		timers.set(id, { at: now.t + Math.max(0, ms), fn, every: every ? Math.max(1, ms) : null });
		return id;
	};
	const w: Record<string, unknown> = {
		Audio,
		Blob: class { constructor(readonly parts: unknown[], readonly opts: unknown) {} },
		URL: {
			createObjectURL: () => `blob:${++urls.made}`,
			revokeObjectURL: (u: string) => { urls.revoked.push(u); },
		},
		setTimeout: (fn: () => void, ms: number) => add(fn, ms, false),
		setInterval: (fn: () => void, ms: number) => add(fn, ms, true),
		clearTimeout: (id: number) => { timers.delete(id); },
		clearInterval: (id: number) => { timers.delete(id); },
		performance: { now: () => now.t },
	};
	if (opts.mediaSource !== false) w[opts.managed ? "ManagedMediaSource" : "MediaSource"] = MediaSource;
	const tick = (ms: number): void => {
		const end = now.t + ms;
		for (;;) {
			let id = -1;
			let next: Timer | null = null;
			for (const [k, v] of timers) if (v.at <= end && (!next || v.at < next.at)) { id = k; next = v; }
			if (!next) break;
			now.t = next.at;
			if (next.every !== null) next.at += next.every;
			else timers.delete(id);
			next.fn();
		}
		now.t = end;
	};
	const sleep = (ms: number): void => {
		now.t += ms;
		for (const v of timers.values()) if (v.at < now.t) v.at = now.t;
	};
	return { win: w as unknown as Window, now, tick, sleep, audios, urls, mediaSources };
}

/** Let queued microtasks and promise chains run. */
export async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r));
}
