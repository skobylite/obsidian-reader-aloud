// reader-aloud: fakes for tests/controller.test.ts. A book of fake blocks, a fake reader view
// (ReadAloudHost), a fake engine whose callbacks the test fires by hand, a fake device store,
// a recording painter and player UI, and fake fallback hooks whose probes the test resolves by hand.

import type { App, Component } from "obsidian";
import type { ControllerDeps, SetupProblem } from "../../tts/controller";
import type { MediaInfo } from "../../tts/media";
import { clock } from "./controller-env";
import {
	DEFAULT_DEVICE, DEFAULT_READ_ALOUD,
	type BlockDom, type ChunkPolicy, type DeviceSettings, type DeviceStore, type EngineAvailability, type EngineCaps,
	type EngineKind, type FallbackHooks, type HighlightMode, type LastStop, type PausePoint, type PlayerActions,
	type PlayerState, type ProbeResult, type ReadAloudHost, type ReadAloudSettings, type ReaderPlace,
	type SourceProbe, type SpeakCallbacks, type SpeakRequest, type SpeechChunk, type TtsEngine, type TtsError,
	type TtsErrorKind,
} from "../../tts/types";

export type Book = NonNullable<ReturnType<ReadAloudHost["book"]>>;

/* ── Text ─────────────────────────────────────────────────────────────── */

/** Every sentence is exactly 20 characters: "X01a bbbb cccc dddd." Words start at 0, 5, 10, 15. */
export function sentence(spine: number, block: number, half: "a" | "b"): string {
	return `X${spine}${block}${half} bbbb cccc dddd.`;
}

/** Block text: two sentences, the second starts at 21. */
export function blockText(spine: number, block: number): string {
	return `${sentence(spine, block, "a")} ${sentence(spine, block, "b")}`;
}

export function makeBlock(spine: number, index: number, text = blockText(spine, index)): BlockDom {
	return {
		spine, key: "b" + index, text, lang: "en", heading: false, verse: false, skipped: null,
		runs: [], el: { fakeBlock: `${spine}:${index}` } as unknown as HTMLElement,
	};
}

/** Spine items with this many blocks each. */
export function makeSpines(counts: number[]): BlockDom[][] {
	return counts.map((n, spine) => {
		const out: BlockDom[] = [];
		for (let i = 0; i < n; i++) out.push(makeBlock(spine, i));
		return out;
	});
}

/** The chunk id the controller should speak for one sentence. */
export function chunkId(spine: number, block: number, half: "a" | "b"): string {
	return `${spine}:b${block}:${half === "a" ? 0 : 21}:20`;
}

/* ── Ranges ───────────────────────────────────────────────────────────── */

export interface FakeRange {
	fake: true;
	spine: number;
	key: string;
	start: number;
	end: number;
}

export function fakeRange(block: BlockDom, start: number, end: number): Range {
	const r: FakeRange = { fake: true, spine: block.spine, key: block.key, start, end };
	return r as unknown as Range;
}

export function asFake(range: Range | null): FakeRange | null {
	const r = range as unknown as FakeRange | null;
	return r && r.fake ? r : null;
}

/* ── Host ─────────────────────────────────────────────────────────────── */

export const BOOK = { fakeBook: true } as unknown as Book;

export class FakeHost implements ReadAloudHost {
	readonly app = { workspace: { on: (): unknown => ({}) } } as unknown as App;
	settingsValue: ReadAloudSettings = { ...DEFAULT_READ_ALOUD };
	bookValue: Book | null = BOOK;
	path: string | null = "books/test.epub";
	mounted: number[] = [0];
	/** The visible page (place().spread). */
	page = 0;
	placeToken = 7;
	hasPlace = true;
	navSpines = new Set<number>();
	sectionOf: (spine: number) => number = (spine) => spine;
	/** Page of a character. Default: one page for each block; spine N starts at page 10 × N. */
	pageAt: (spine: number, key: string, char: number) => number = (spine, key) => spine * 10 + Number(key.slice(1));
	autoTurnOk = true;
	shown = true;
	selection: Range | null = null;

	turns: Array<[number, number]> = [];
	shows: number[] = [];
	showResolvers: Array<(ok: boolean) => void> = [];
	returnMarks = 0;
	selectionClears = 0;
	persists = 0;
	settingsOpened = 0;

	private readonly roots = new Map<number, HTMLElement>();

	constructor(readonly spines: BlockDom[][]) {}

	root(spine: number): HTMLElement {
		let r = this.roots.get(spine);
		if (!r) {
			r = { fakeRoot: spine } as unknown as HTMLElement;
			this.roots.set(spine, r);
		}
		return r;
	}

	settings(): ReadAloudSettings { return this.settingsValue; }
	persistSettings(): void { this.persists++; }
	openSettings(): void { this.settingsOpened++; }

	book(): Book | null { return this.bookValue; }
	bookPath(): string | null { return this.path; }
	bookTitle(): string { return "Test book"; }
	bookLanguage(): string | null { return "en"; }
	spineCount(): number { return this.spines.length; }
	isNavSpine(spine: number): boolean { return this.navSpines.has(spine); }
	isNonLinearSpine?: (spine: number) => boolean;
	recordVoicePosition?: (path: string, spine: number, range: Range) => void;
	topLevelSection(spine: number): number { return this.sectionOf(spine); }
	chapterLabel(spine: number): string { return `Chapter ${spine + 1}`; }

	contentNode(): HTMLElement | null { return null; }
	mountedSpines(): number[] { return this.mounted.slice(); }
	mountedSpineRoot(spine: number): HTMLElement | null {
		return this.mounted.indexOf(spine) >= 0 ? this.root(spine) : null;
	}
	spineRoot(spine: number, book: Book): Promise<HTMLElement | null> {
		if (book !== this.bookValue || spine < 0 || spine >= this.spines.length) return Promise.resolve(null);
		return Promise.resolve(this.root(spine));
	}

	place(): ReaderPlace | null {
		return this.hasPlace ? { token: this.placeToken, unitKey: "u0", spread: this.page, pages: 100 } : null;
	}
	pageOfRange(range: Range): number {
		const r = asFake(range);
		return r ? this.pageAt(r.spine, r.key, r.start) : -1;
	}

	canAutoTurn(): boolean { return this.autoTurnOk; }
	turnTo(spread: number, token: number): Promise<boolean> {
		this.turns.push([spread, token]);
		if (token === this.placeToken) this.page = spread;
		return Promise.resolve(true);
	}
	showSpine(spine: number, _rectOf: () => DOMRect | undefined, _book: Book): Promise<boolean> {
		this.shows.push(spine);
		return new Promise<boolean>((resolve) => this.showResolvers.push(resolve));
	}
	markReturnPoint(): void { this.returnMarks++; }

	selectionRange(): Range | null { return this.selection; }
	clearSelection(): void {
		this.selectionClears++;
		this.selection = null;
	}
	isShown(): boolean { return this.shown; }
}

/* ── Engine ───────────────────────────────────────────────────────────── */

export class FakeEngine implements TtsEngine {
	speaks: Array<{ req: SpeakRequest; cb: SpeakCallbacks }> = [];
	stops = 0;
	primes = 0;
	pauses = 0;
	resumes = 0;
	prefetched: SpeechChunk[][] = [];
	rates: number[] = [];
	volumes: number[] = [];
	/** pause() reports a point that resume() can continue from. */
	resumable = false;
	/** What resume() returns. */
	resumeOk = true;
	rateMode: "live" | "restart" = "restart";
	volumeMode: "live" | "restart" = "restart";
	capsValue: EngineCaps = { wordEvents: "exact", resumeInPlace: false, rate: { min: 0.5, max: 3 }, volume: true };
	policyValue: ChunkPolicy = { maxChars: 400, mergeUpTo: 0 };
	/** Runs inside speak(), to fire callbacks synchronously. */
	onSpeak: ((req: SpeakRequest, cb: SpeakCallbacks) => void) | null = null;
	audio = new Set<string>();
	hushes = 0;
	/** Optional TtsEngine member: present only when the test asks for it (see withHush()). */
	hush?: () => void;
	availabilityValue: EngineAvailability = { ok: true };
	private sounding = false;
	private lastWord: number | null = null;

	constructor(readonly kind: EngineKind = "system") {}

	prime(): void { this.primes++; }
	availability(): Promise<EngineAvailability> { return Promise.resolve(this.availabilityValue); }
	/** Give this engine hush(), as the server engine has. */
	withHush(): this {
		this.hush = () => {
			this.hushes++;
			this.sounding = false;
		};
		return this;
	}
	caps(): EngineCaps { return this.capsValue; }
	policy(): ChunkPolicy { return this.policyValue; }
	speak(req: SpeakRequest, cb: SpeakCallbacks): void {
		this.speaks.push({ req, cb });
		this.sounding = false;
		this.lastWord = null;
		this.onSpeak?.(req, cb);
	}
	pause(): PausePoint | null {
		this.pauses++;
		if (!this.sounding) return null;
		const point = { char: this.lastWord ?? this.last.req.fromChar, resumable: this.resumable };
		if (!this.resumable) this.sounding = false;
		return point;
	}
	resume(): boolean {
		this.resumes++;
		if (this.resumeOk) this.sounding = true;
		return this.resumeOk;
	}
	stop(): void {
		this.stops++;
		this.sounding = false;
	}
	prefetch(chunks: SpeechChunk[]): void { this.prefetched.push(chunks.slice()); }
	hasAudio(chunkId: string): boolean { return this.audio.has(chunkId); }
	setRate(rate: number): "live" | "restart" {
		this.rates.push(rate);
		return this.rateMode;
	}
	setVolume(volume: number): "live" | "restart" {
		this.volumes.push(volume);
		return this.volumeMode;
	}
	estimateSeconds(chars: number, rate: number): number { return chars / (15 * rate); }
	voiceLabel(_lang: string): string { return "Fake voice"; }
	dispose(): void {}

	/* Test controls. Each fires a callback with the latest token unless told otherwise. */

	get last(): { req: SpeakRequest; cb: SpeakCallbacks } {
		const l = this.speaks[this.speaks.length - 1];
		if (!l) throw new Error("the engine has not been asked to speak");
		return l;
	}
	get token(): number { return this.last.req.token; }
	get spokenIds(): string[] { return this.speaks.map((s) => s.req.chunk.id); }
	start(token = this.token): void {
		this.sounding = true;
		this.last.cb.onStart(token);
	}
	word(start: number, end: number, token = this.token): void {
		this.lastWord = start;
		this.last.cb.onWord(token, start, end);
	}
	end(token = this.token): void {
		this.sounding = false;
		this.last.cb.onEnd(token);
	}
	stall(waiting: boolean, token = this.token): void { this.last.cb.onStalled(token, waiting); }
	externalPause(token = this.token): void { this.last.cb.onPaused(token, "external"); }
	externalResume(token = this.token): void { this.last.cb.onResumed(token); }
	error(kind: TtsErrorKind, message = "", token = this.token): void {
		this.sounding = false;
		this.last.cb.onError(token, { kind, message });
	}
	/** onError with a whole error object (status, daily). */
	fail(err: TtsError, token = this.token): void {
		this.sounding = false;
		this.last.cb.onError(token, err);
	}
}

/* ── Fallback hooks ───────────────────────────────────────────────────── */

/** A probe that the test resolves by hand. */
export interface FakeProbe extends SourceProbe {
	resolve(result: ProbeResult): void;
	/** cancel() was called before it settled. */
	cancelled: boolean;
	settled: boolean;
}

export class FakeFallback {
	/** What online() returns. */
	onlineValue = true;
	/** The system engine of the fallback; null: the device has no speech synthesis. */
	system: FakeEngine | null = null;
	probes: FakeProbe[] = [];
	/** probe() returns null. */
	noProbe = false;
	/** What configKey() returns. */
	config = "key-1";
	unlocks = 0;
	/** Every hook call by name, in order. */
	calls: string[] = [];
	private listeners = new Set<() => void>();

	/** The browser's "online" event. */
	goOnline(): void {
		this.onlineValue = true;
		for (const fn of Array.from(this.listeners)) fn();
	}

	get listenerCount(): number { return this.listeners.size; }
	/** Probes that are neither resolved nor cancelled. */
	get openProbes(): number { return this.probes.filter((p) => !p.settled).length; }
	get lastProbe(): FakeProbe {
		const p = this.probes[this.probes.length - 1];
		if (!p) throw new Error("no probe was started");
		return p;
	}

	hooks(): FallbackHooks {
		return {
			online: () => {
				this.calls.push("online");
				return this.onlineValue;
			},
			onOnline: (fn) => {
				this.calls.push("onOnline");
				this.listeners.add(fn);
				return () => { this.listeners.delete(fn); };
			},
			systemUsable: () => {
				this.calls.push("systemUsable");
				return this.system !== null;
			},
			system: () => {
				this.calls.push("system");
				return this.system;
			},
			probe: () => {
				this.calls.push("probe");
				if (this.noProbe) return null;
				let settle: (result: ProbeResult) => void = () => undefined;
				const done = new Promise<ProbeResult>((resolve) => { settle = resolve; });
				const probe: FakeProbe = {
					done, cancelled: false, settled: false,
					resolve: (result) => {
						if (probe.settled) return;
						probe.settled = true;
						settle(result);
					},
					cancel: () => {
						if (probe.settled) return;
						probe.cancelled = true;
						probe.settled = true;
						settle("down");
					},
				};
				this.probes.push(probe);
				return probe;
			},
			configKey: () => {
				this.calls.push("configKey");
				return this.config;
			},
			unlockSystem: () => {
				this.calls.push("unlockSystem");
				this.unlocks++;
			},
		};
	}
}

/* ── Device store ─────────────────────────────────────────────────────── */

export class FakeDevice implements DeviceStore {
	data: DeviceSettings = { ...DEFAULT_DEVICE, local: { ...DEFAULT_DEVICE.local } };
	stops = new Map<string, LastStop | null>();
	stopWrites: Array<{ path: string; stop: LastStop | null }> = [];
	private listeners = new Set<() => void>();

	get(): DeviceSettings { return this.data; }
	update(patch: Partial<DeviceSettings>): void {
		this.data = { ...this.data, ...patch };
		for (const fn of Array.from(this.listeners)) fn();
	}
	lastStop(bookPath: string): LastStop | null { return this.stops.get(bookPath) ?? null; }
	setLastStop(bookPath: string, stop: LastStop | null): void {
		this.stops.set(bookPath, stop);
		this.stopWrites.push({ path: bookPath, stop });
	}
	cache = new Map<string, unknown>();
	readCache<T>(key: string, _maxAgeMs: number): T | null { return this.cache.has(key) ? this.cache.get(key) as T : null; }
	writeCache<T>(key: string, value: T): void { this.cache.set(key, value); }
	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
}

/* ── Painter and UI ───────────────────────────────────────────────────── */

export type PaintCall =
	| { kind: "paint"; owner: object; sentence: FakeRange | null; word: FakeRange | null }
	| { kind: "clear"; owner: object };

export class FakePainter {
	supported = true;
	mode: HighlightMode | null = null;
	colourRoots: HTMLElement[] = [];
	calls: PaintCall[] = [];
	setMode(mode: HighlightMode): void { this.mode = mode; }
	setColours(root: HTMLElement): void { this.colourRoots.push(root); }
	paint(owner: object, sentence: Range | null, word: Range | null): void {
		this.calls.push({ kind: "paint", owner, sentence: asFake(sentence), word: asFake(word) });
	}
	clear(owner: object): void { this.calls.push({ kind: "clear", owner }); }
	get lastCall(): PaintCall | null { return this.calls[this.calls.length - 1] ?? null; }
}

export class FakeUi {
	actions: PlayerActions | null = null;
	states: PlayerState[] = [];
	mounts = 0;
	/** What pillRect() returns. */
	pill: DOMRect | null = null;
	make = (actions: PlayerActions): {
		mount(root: HTMLElement, shell: Component): void; update(state: PlayerState): void; pillRect(): DOMRect | null;
	} => {
		this.actions = actions;
		return {
			mount: () => { this.mounts++; },
			update: (state) => { this.states.push(state); },
			pillRect: () => this.pill,
		};
	};
	get state(): PlayerState | null { return this.states[this.states.length - 1] ?? null; }
	get act(): PlayerActions {
		if (!this.actions) throw new Error("no player actions");
		return this.actions;
	}
}

/* ── Wiring ───────────────────────────────────────────────────────────── */

export interface Rig {
	host: FakeHost;
	engine: FakeEngine;
	device: FakeDevice;
	painter: FakePainter;
	ui: FakeUi;
	notes: string[];
	/** What deps.resolveEngine returns; null simulates a source that is not set up. */
	engineRef: { current: TtsEngine | null };
	deps: Partial<ControllerDeps>;
	/** Problems sent to deps.setup (the setup modal). */
	setups: SetupProblem[];
	/** Every deps.media.update() call. */
	media: MediaInfo[];
	/** deps.voicePicker calls. */
	pickers: Array<{ lang: string; onChanged: () => void }>;
	/** What deps.wakeLock() returns. */
	wake: { ok: boolean };
	/** deps.stopSample() calls. */
	sampleStops: { count: number };
	/** The fallback hooks. Without `system` the device has no speech synthesis, so nothing falls back. */
	fb: FakeFallback;
	/** deps.resolveEngine() calls. */
	resolves: { count: number };
}

export function makeRig(opts: {
	spines?: BlockDom[][];
	host?: FakeHost;
	engine?: FakeEngine;
	device?: FakeDevice;
	painter?: FakePainter;
	notes?: string[];
	mobile?: boolean;
	os?: "mac" | "ios";
	/** Give the fallback hooks a system engine. */
	system?: FakeEngine;
} = {}): Rig {
	const host = opts.host ?? new FakeHost(opts.spines ?? makeSpines([4, 1]));
	const engine = opts.engine ?? new FakeEngine();
	const device = opts.device ?? new FakeDevice();
	const painter = opts.painter ?? new FakePainter();
	const ui = new FakeUi();
	const notes = opts.notes ?? [];
	const engineRef: { current: TtsEngine | null } = { current: engine };
	const setups: SetupProblem[] = [];
	const media: MediaInfo[] = [];
	const pickers: Array<{ lang: string; onChanged: () => void }> = [];
	const wake = { ok: true };
	const sampleStops = { count: 0 };
	const fb = new FakeFallback();
	fb.system = opts.system ?? null;
	const resolves = { count: 0 };
	const deps: Partial<ControllerDeps> = {
		resolveEngine: () => {
			resolves.count++;
			return engineRef.current;
		},
		device,
		platform: { os: opts.os ?? (opts.mobile ? "ios" : "mac"), mobile: !!opts.mobile, phone: !!opts.mobile },
		painter,
		notify: (text) => { notes.push(text); },
		blocks: (_root, spine) => host.spines[spine] ?? [],
		rangeOf: (block, start, end) => fakeRange(block, start, end),
		positionOf: () => null,
		firstRect: () => null,
		ui: ui.make,
		setup: (problem) => { setups.push(problem); },
		media: { update: (info) => { media.push({ ...info }); } },
		voicePicker: (_env, lang, onChanged) => { pickers.push({ lang, onChanged }); },
		wakeLock: () => wake.ok,
		stopSample: () => { sampleStops.count++; },
		// The manual clock: listening time counts elapsed time, not ticks.
		now: () => clock.now,
		fallback: fb.hooks(),
	};
	return {
		host, engine, device, painter, ui, notes, engineRef, deps, setups, media, pickers, wake, sampleStops, fb, resolves,
	};
}

/* ── Keys ─────────────────────────────────────────────────────────────── */

export interface FakeKey {
	key: string;
	code: string;
	shiftKey: boolean;
	ctrlKey: boolean;
	metaKey: boolean;
	altKey: boolean;
	repeat: boolean;
	isComposing: boolean;
	prevented: number;
	stopped: number;
	preventDefault(): void;
	stopPropagation(): void;
}

export function keyEvent(key: string, o: Partial<Omit<FakeKey, "key" | "prevented" | "stopped" | "preventDefault" | "stopPropagation">> = {}): KeyboardEvent & FakeKey {
	const e: FakeKey = {
		key,
		code: o.code ?? "",
		shiftKey: o.shiftKey ?? false,
		ctrlKey: o.ctrlKey ?? false,
		metaKey: o.metaKey ?? false,
		altKey: o.altKey ?? false,
		repeat: o.repeat ?? false,
		isComposing: o.isComposing ?? false,
		prevented: 0,
		stopped: 0,
		preventDefault(): void { e.prevented++; },
		stopPropagation(): void { e.stopped++; },
	};
	return e as unknown as KeyboardEvent & FakeKey;
}

const immediate = (fn: () => void): void => {
	(globalThis as unknown as { setImmediate: (cb: () => void) => unknown }).setImmediate(fn);
};

/** Let pending promise callbacks run. setImmediate is not replaced by the manual clock. */
export async function flush(): Promise<void> {
	for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => immediate(resolve));
}
