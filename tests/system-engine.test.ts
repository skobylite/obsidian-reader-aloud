import assert from "node:assert/strict";
import { test } from "node:test";
import { SystemEngine, unlockWanted, type SpeechBackend } from "../tts/system-engine";
import type { DeviceSettings, DeviceStore, EngineEnv, PlatformInfo, SpeakCallbacks, SpeechChunk, TtsError } from "../tts/types";
import { DEFAULT_DEVICE, DEFAULT_READ_ALOUD } from "../tts/types";

/* ── fakes ─────────────────────────────────────────────────────────────── */

class Clock {
	t = 0;
	private seq = 0;
	timers = new Map<number, { at: number; fn: () => void }>();
	setTimeout(fn: () => void, ms: number): number {
		const id = ++this.seq;
		this.timers.set(id, { at: this.t + ms, fn });
		return id;
	}
	clearTimeout(id: number): void {
		this.timers.delete(id);
	}
	advance(ms: number): void {
		const end = this.t + ms;
		for (;;) {
			let next: [number, { at: number; fn: () => void }] | null = null;
			for (const e of this.timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
			if (!next) break;
			this.timers.delete(next[0]);
			this.t = next[1].at;
			next[1].fn();
		}
		this.t = end;
	}
}

interface FakeUtt {
	text: string;
	lang: string;
	voice: SpeechSynthesisVoice | null;
	rate: number;
	volume: number;
	onstart: ((e: unknown) => void) | null;
	onend: ((e: unknown) => void) | null;
	onerror: ((e: unknown) => void) | null;
	onboundary: ((e: unknown) => void) | null;
	onpause?: ((e: unknown) => void) | null;
}

class FakeSynth {
	speaking = false;
	paused = false;
	pending = false;
	spoken: FakeUtt[] = [];
	cancels = 0;
	queue: FakeUtt[] = [];
	voices: SpeechSynthesisVoice[] = [];
	listeners: (() => void)[] = [];
	/** Blink and shipped WebKit deliver the cancelled utterance's error later, not inside cancel(). */
	asyncCancel = false;
	late: Array<() => void> = [];
	getVoices(): SpeechSynthesisVoice[] {
		return this.voices;
	}
	speak(u: FakeUtt): void {
		this.spoken.push(u);
		this.queue.push(u);
		this.speaking = true;
	}
	cancel(): void {
		this.cancels++;
		const q = this.queue.splice(0);
		this.speaking = false;
		this.paused = false;
		const fire = (): void => q.forEach((u, i) => u.onerror?.({ error: i === 0 ? "interrupted" : "canceled" }));
		if (this.asyncCancel) this.late.push(fire);
		else fire();
	}
	/** Deliver the queued late cancel errors. */
	deliverLate(): void {
		for (const fn of this.late.splice(0)) fn();
	}
	addEventListener(_type: string, fn: () => void): void {
		this.listeners.push(fn);
	}
	removeEventListener(_type: string, fn: () => void): void {
		this.listeners = this.listeners.filter((f) => f !== fn);
	}
	get last(): FakeUtt {
		return this.spoken[this.spoken.length - 1];
	}
	start(u = this.last): void {
		u.onstart?.({});
	}
	word(charIndex: number, charLength?: number, u = this.last, name = "word"): void {
		u.onboundary?.({ name, charIndex, charLength });
	}
	end(u = this.last): void {
		this.queue = this.queue.filter((x) => x !== u);
		this.speaking = this.queue.length > 0;
		u.onend?.({});
	}
	error(code: string, u = this.last): void {
		this.queue = this.queue.filter((x) => x !== u);
		this.speaking = this.queue.length > 0;
		u.onerror?.({ error: code });
	}
}

function voice(name: string, lang: string, isDefault = false): SpeechSynthesisVoice {
	return { name, lang, voiceURI: name, localService: true, default: isDefault };
}

function setup(platform: PlatformInfo = { os: "mac", mobile: false, phone: false }, systemVoices: DeviceSettings["systemVoices"] = {}) {
	const clock = new Clock();
	const notices: string[] = [];
	const synth = new FakeSynth();
	synth.voices = [voice("Daniel", "en-GB", true), voice("Samantha", "en-US"), voice("Thomas", "fr-FR")];
	const backend: SpeechBackend = {
		synth: synth as unknown as SpeechSynthesis,
		createUtterance: (text) => ({ text, lang: "", voice: null, rate: 1, volume: 1, onstart: null, onend: null, onerror: null, onboundary: null }) as unknown as SpeechSynthesisUtterance,
		setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
		clearTimeout: (id) => clock.clearTimeout(id),
		now: () => clock.t,
		notify: (text) => notices.push(text),
	};
	const settings: DeviceSettings = { ...DEFAULT_DEVICE, systemVoices };
	const device: DeviceStore = {
		get: () => settings,
		update: () => undefined,
		lastStop: () => null,
		setLastStop: () => undefined,
		readCache: () => null,
		writeCache: () => undefined,
		onChange: () => () => undefined,
	};
	const env: EngineEnv = { app: {} as EngineEnv["app"], settings: () => DEFAULT_READ_ALOUD, device, platform };
	const engine = new SystemEngine(env, backend);
	return { clock, synth, engine, notices };
}

type Ev = [string, number, ...unknown[]];

function recorder(): { cb: SpeakCallbacks; events: Ev[] } {
	const events: Ev[] = [];
	return {
		events,
		cb: {
			onStart: (t) => events.push(["start", t]),
			onWord: (t, s, e) => events.push(["word", t, s, e]),
			onEnd: (t) => events.push(["end", t]),
			onStalled: (t, w) => events.push(["stalled", t, w]),
			onPaused: (t, c) => events.push(["paused", t, c]),
			onResumed: (t) => events.push(["resumed", t]),
			onError: (t, err: TtsError) => events.push(["error", t, err.kind, err.message]),
		},
	};
}

function chunk(text: string, lang = "en-GB"): SpeechChunk {
	return { id: `0:b0:0:${text.length}`, spine: 0, text, lang, pieces: [{ blockKey: "b0", blockStart: 0, start: 0, end: text.length }], sentenceStarts: [0], heading: false };
}

const TEXT = "Speech test one. Dr. Marlowe spoke.";

/* ── tests ─────────────────────────────────────────────────────────────── */

test("first speak calls synth.speak synchronously and sets lang, voice, rate, volume", () => {
	const { synth, engine } = setup();
	const { cb } = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1.5, volume: 0, token: 1 }, cb);
	assert.equal(synth.spoken.length, 1);
	const u = synth.last;
	assert.equal(u.text, TEXT);
	assert.equal(u.lang, "en-GB");
	assert.equal(u.voice?.name, "Daniel");
	assert.equal(u.rate, 1.5);
	assert.equal(u.volume, 0);
});

test("normal start, words, end", () => {
	const { synth, engine } = setup();
	const { cb, events } = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 7 }, cb);
	synth.start();
	synth.word(0, 6);
	synth.word(7, 4);
	synth.word(12, 4); // "one." comes with its full stop
	synth.word(21); // no charLength: taken from the text
	synth.end();
	assert.deepEqual(events, [
		["start", 7], ["word", 7, 0, 6], ["word", 7, 7, 11], ["word", 7, 12, 15], ["word", 7, 21, 28], ["end", 7],
	]);
});

test("word offsets include fromChar and skip leading spaces", () => {
	const { synth, engine } = setup();
	const { cb, events } = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 16, rate: 1, volume: 1, token: 2 }, cb);
	assert.equal(synth.last.text, "Dr. Marlowe spoke.");
	synth.start();
	synth.word(0, 3);
	synth.word(4, 7);
	assert.deepEqual(events.slice(1), [["word", 2, 17, 19], ["word", 2, 21, 28]]);
});

test("boundary events named sentence are ignored", () => {
	const { synth, engine } = setup();
	const { cb, events } = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 3 }, cb);
	synth.start();
	synth.word(0, 6);
	synth.word(0, 0, synth.last, "sentence");
	assert.deepEqual(events, [["start", 3], ["word", 3, 0, 6]]);
	assert.equal(engine.pause()?.char, 0);
});

test("pause returns the last word, cancels, and silences callbacks", () => {
	const { synth, engine } = setup();
	const { cb, events } = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 4 }, cb);
	const u = synth.last;
	synth.start();
	synth.word(7, 4);
	assert.deepEqual(engine.pause(), { char: 7, resumable: false });
	assert.equal(synth.cancels, 1);
	u.onend?.({});
	u.onboundary?.({ name: "word", charIndex: 12, charLength: 4 });
	assert.deepEqual(events, [["start", 4], ["word", 4, 7, 11]]);
	assert.equal(engine.pause(), null);
	assert.equal(engine.resume(), false);
});

test("pause before any word gives fromChar", () => {
	const { engine } = setup();
	const { cb } = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 16, rate: 1, volume: 1, token: 5 }, cb);
	assert.deepEqual(engine.pause(), { char: 16, resumable: false });
});

test("stop silences every token and its own cancel error is dropped", () => {
	const { clock, synth, engine } = setup();
	const { cb, events } = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 6 }, cb);
	synth.start();
	engine.stop();
	assert.equal(synth.cancels, 1);
	clock.advance(20000);
	assert.deepEqual(events, [["start", 6]]);
});

test("a foreign interrupted error pauses with cause external", () => {
	const { synth, engine } = setup();
	const { cb, events } = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 8 }, cb);
	synth.start();
	synth.word(17, 3);
	synth.error("interrupted");
	assert.deepEqual(events.slice(-1), [["paused", 8, "external"]]);
	assert.deepEqual(engine.pause(), { char: 17, resumable: false });
	assert.equal(engine.pause(), null);
});

test("a real error gives onError; not-allowed has its own kind", () => {
	const a = setup();
	const r1 = recorder();
	a.engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 9 }, r1.cb);
	a.synth.error("synthesis-failed");
	assert.equal(r1.events[0][0], "error");
	assert.equal(r1.events[0][2], "engine");
	const b = setup({ os: "ios", mobile: true, phone: true });
	const r2 = recorder();
	b.engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 10 }, r2.cb);
	b.synth.error("not-allowed");
	assert.equal(r2.events[0][2], "not-allowed");
});

test("after our own cancel, the next speak waits at least 80 ms for the cancelled utterance to settle", () => {
	const { clock, synth, engine } = setup();
	const { cb } = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 11 }, cb);
	synth.start();
	engine.pause();
	engine.speak({ chunk: chunk(TEXT), fromChar: 7, rate: 1, volume: 1, token: 12 }, cb);
	assert.equal(synth.spoken.length, 1);
	clock.advance(79);
	assert.equal(synth.spoken.length, 1);
	clock.advance(1);
	assert.equal(synth.spoken.length, 2);
	assert.equal(synth.last.text, "test one. Dr. Marlowe spoke.");
});

test("the settle wait ends at 300 ms when the cancelled utterance never reports", () => {
	const { clock, synth, engine } = setup();
	const { cb } = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 13 }, cb);
	synth.start();
	synth.cancel = function (): void {
		this.cancels++;
	}; // WebKit-style: no event for the cancelled utterance
	engine.pause();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 14 }, cb);
	clock.advance(299);
	assert.equal(synth.spoken.length, 1);
	clock.advance(1);
	assert.equal(synth.spoken.length, 2);
});

test("a newer speak or a stop abandons the waiting speak", () => {
	const { clock, synth, engine } = setup();
	const r = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 15 }, r.cb);
	engine.pause();
	engine.speak({ chunk: chunk(TEXT), fromChar: 7, rate: 1, volume: 1, token: 16 }, r.cb);
	engine.speak({ chunk: chunk(TEXT), fromChar: 17, rate: 1, volume: 1, token: 17 }, r.cb);
	clock.advance(100);
	assert.equal(synth.spoken.length, 2);
	assert.equal(synth.last.text, "Dr. Marlowe spoke.");
	synth.start();
	assert.deepEqual(r.events, [["start", 17]]);
	engine.pause();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 18 }, r.cb);
	engine.stop();
	clock.advance(1000);
	assert.equal(synth.spoken.length, 2);
});

test("speak replacing a speaking utterance cancels it and drops its events", () => {
	const { clock, synth, engine } = setup();
	const r = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 19 }, r.cb);
	const first = synth.last;
	synth.start();
	engine.speak({ chunk: chunk("Next sentence."), fromChar: 0, rate: 1, volume: 1, token: 20 }, r.cb);
	assert.equal(synth.cancels, 1);
	first.onend?.({});
	clock.advance(80);
	assert.equal(synth.spoken.length, 2);
	synth.start();
	synth.end();
	assert.deepEqual(r.events, [["start", 19], ["start", 20], ["end", 20]]);
});

test("speak from onEnd goes out synchronously (no settle needed)", () => {
	const { synth, engine } = setup();
	const r = recorder();
	let next = 22;
	const cb: SpeakCallbacks = {
		...r.cb,
		onEnd: (t) => {
			r.cb.onEnd(t);
			if (next < 24) engine.speak({ chunk: chunk("Another one."), fromChar: 0, rate: 1, volume: 1, token: next++ }, cb);
		},
	};
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 21 }, cb);
	synth.start();
	synth.speaking = true; // Chromium may still say speaking inside the end handler
	synth.end();
	assert.equal(synth.spoken.length, 2);
	assert.equal(synth.cancels, 0);
});

test("foreign speech in progress is cancelled once before our first utterance", () => {
	const { clock, synth, engine } = setup();
	const r = recorder();
	synth.speaking = true;
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 25 }, r.cb);
	assert.equal(synth.cancels, 1);
	assert.equal(synth.spoken.length, 0);
	clock.advance(80);
	assert.equal(synth.spoken.length, 1);
});

test("start watchdog: 8 s on the first speak, retries after 150 ms, errors after 3 tries", () => {
	const { clock, synth, engine } = setup();
	const r = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 26 }, r.cb);
	clock.advance(7999);
	assert.equal(synth.cancels, 0);
	clock.advance(1);
	assert.equal(synth.cancels, 1);
	assert.deepEqual(r.events, [["stalled", 26, true]]);
	clock.advance(150);
	assert.equal(synth.spoken.length, 2);
	clock.advance(8000); // still the long wait: no start yet
	assert.equal(synth.spoken.length, 2);
	assert.equal(synth.cancels, 2);
	clock.advance(150);
	assert.equal(synth.spoken.length, 3);
	clock.advance(8000);
	assert.equal(r.events.length, 2);
	assert.deepEqual(r.events[1].slice(0, 3), ["error", 26, "engine"]);
	assert.match(String(r.events[1][3]), /did not start/);
	clock.advance(10000);
	assert.equal(synth.spoken.length, 3);
});

test("start watchdog: a retry that starts clears the stall and sends one onStart", () => {
	const { clock, synth, engine } = setup();
	const r = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 27 }, r.cb);
	synth.start();
	synth.end();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 28 }, r.cb);
	clock.advance(4000); // after a start the wait is 4 s
	assert.equal(synth.cancels, 1);
	clock.advance(150);
	synth.start();
	assert.deepEqual(r.events.slice(2), [["stalled", 28, true], ["stalled", 28, false], ["start", 28]]);
});

test("voiceschanged brings back the long start wait", () => {
	const { clock, synth, engine } = setup();
	const r = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 29 }, r.cb);
	synth.start();
	synth.end();
	for (const fn of synth.listeners) fn();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 30 }, r.cb);
	clock.advance(4000);
	assert.equal(synth.cancels, 0);
	clock.advance(4000);
	assert.equal(synth.cancels, 1);
});

test("progress watchdog: re-speaks once from the last word, then errors", () => {
	const { clock, synth, engine } = setup();
	const r = recorder();
	const text = "Short words only.";
	engine.speak({ chunk: chunk(text), fromChar: 0, rate: 1, volume: 1, token: 31 }, r.cb);
	synth.start();
	synth.word(6, 5);
	// max(6 s, 2 * 11 / 15 + 3 s) = 6 s, counted from the last word.
	clock.advance(5999);
	assert.equal(synth.cancels, 0);
	synth.word(12, 5); // a word extends the deadline
	clock.advance(5999);
	assert.equal(synth.cancels, 0);
	clock.advance(1);
	assert.equal(synth.cancels, 1);
	clock.advance(150);
	assert.equal(synth.spoken.length, 2);
	assert.equal(synth.last.text, "only.");
	synth.start();
	synth.word(0, 5);
	assert.deepEqual(r.events.slice(-3), [["stalled", 31, true], ["stalled", 31, false], ["word", 31, 12, 16]]);
	assert.equal(r.events.filter((e) => e[0] === "start").length, 1);
	clock.advance(6000);
	assert.deepEqual(r.events[r.events.length - 1].slice(0, 3), ["error", 31, "engine"]);
});

test("progress deadline grows with the text", () => {
	const { clock, synth, engine } = setup();
	const r = recorder();
	const text = "x".repeat(300); // 20 s at rate 1: deadline 43 s
	engine.speak({ chunk: chunk(text), fromChar: 0, rate: 1, volume: 1, token: 32 }, r.cb);
	synth.start();
	clock.advance(42999);
	assert.equal(synth.cancels, 0);
	clock.advance(1);
	assert.equal(synth.cancels, 1);
});

test("caps, policy, rate and the Windows quantising", () => {
	const mac = setup();
	assert.deepEqual(mac.engine.caps(), { wordEvents: "exact", resumeInPlace: false, rate: { min: 0.5, max: 3 }, volume: true });
	assert.deepEqual(mac.engine.policy(), { maxChars: 400, mergeUpTo: 0 });
	assert.equal(mac.engine.setRate(), "restart");
	assert.equal(mac.engine.setVolume(), "restart");
	assert.equal(mac.engine.hasAudio(), true);
	assert.equal(mac.engine.estimateSeconds(150, 2), 5);
	mac.engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 5, volume: 1, token: 1 }, recorder().cb);
	assert.equal(mac.synth.last.rate, 3);

	const ios = setup({ os: "ios", mobile: true, phone: true });
	assert.deepEqual(ios.engine.caps().rate, { min: 0.5, max: 2 });
	assert.equal(ios.engine.caps().volume, false);
	ios.engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 3, volume: 1, token: 1 }, recorder().cb);
	assert.equal(ios.synth.last.rate, 2);

	const win = setup({ os: "win", mobile: false, phone: false });
	const sapiStep = (r: number): number => Math.trunc(10 * Math.log10(r));
	for (const [want, step] of [[1, 0], [1.1, 0], [1.5, 2], [2, 3], [3, 5], [0.5, -3], [0.75, -1]] as const) {
		win.engine.stop();
		win.clock.advance(1000);
		win.engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: want, volume: 1, token: 1 }, recorder().cb);
		win.clock.advance(1000);
		assert.equal(sapiStep(win.synth.last.rate), step, `rate ${want}`);
	}
});

test("voice choice uses the stored voice and labels", () => {
	const { synth, engine } = setup(undefined, { en: { name: "Samantha", lang: "en-US" } });
	assert.equal(engine.voiceLabel("en-GB"), "Samantha");
	assert.equal(engine.voiceLabel("fr-FR"), "Thomas");
	assert.equal(engine.voiceLabel("de-DE"), "Daniel (no voice for this language)");
	engine.speak({ chunk: chunk(TEXT, "en-GB"), fromChar: 0, rate: 1, volume: 1, token: 1 }, recorder().cb);
	assert.equal(synth.last.voice?.name, "Samantha");
	assert.equal(synth.last.lang, "en-GB");
	synth.voices = [];
	assert.equal(engine.voiceLabel("en-GB"), "System voice");
});

test("availability and listVoices wait for voiceschanged up to 2 s", async () => {
	const { clock, synth, engine } = setup();
	assert.deepEqual(await engine.availability(), { ok: true });
	synth.voices = [];
	const p = engine.availability();
	clock.advance(2000);
	const res = await p;
	assert.equal(res.ok, false);
	if (!res.ok) assert.equal(res.reason, "no-voices");
	const q = engine.listVoices();
	synth.voices = [voice("Daniel", "en-GB", true)];
	for (const fn of synth.listeners) fn();
	assert.equal((await q).length, 1);
	const none = new SystemEngine(
		{ app: {} as EngineEnv["app"], settings: () => DEFAULT_READ_ALOUD, device: {} as DeviceStore, platform: { os: "linux", mobile: false, phone: false } },
		null,
	);
	const un = await none.availability();
	assert.equal(un.ok, false);
	if (!un.ok) assert.equal(un.reason, "unsupported");
	const r = recorder();
	none.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 3 }, r.cb);
	await Promise.resolve();
	assert.equal(r.events[0][2], "setup");
});

test("dispose cancels, removes the listener and clears timers", () => {
	const { clock, synth, engine } = setup();
	const r = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 40 }, r.cb);
	synth.start();
	engine.dispose();
	assert.equal(synth.cancels, 1);
	assert.equal(synth.listeners.length, 0);
	assert.equal(clock.timers.size, 0);
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 41 }, r.cb);
	assert.equal(synth.spoken.length, 1);
	assert.deepEqual(r.events, [["start", 40]]);
});

test("a chunk with nothing audible from fromChar reports start and end", async () => {
	const { synth, engine } = setup();
	const r = recorder();
	engine.speak({ chunk: chunk("Hi.  "), fromChar: 3, rate: 1, volume: 1, token: 42 }, r.cb);
	assert.equal(synth.spoken.length, 0);
	await Promise.resolve();
	assert.deepEqual(r.events, [["start", 42], ["end", 42]]);
});

/* ── review regressions ────────────────────────────────────────────────── */

test("an OS or foreign synth pause reports onPaused os, without a retry or an error", () => {
	const { clock, synth, engine } = setup();
	const r = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 50 }, r.cb);
	synth.start();
	synth.word(7, 4);
	synth.paused = true;
	synth.last.onpause?.({});
	assert.deepEqual(r.events.slice(-1), [["paused", 50, "os"]]);
	assert.deepEqual(engine.pause(), { char: 7, resumable: false });
	clock.advance(30000);
	assert.equal(r.events.filter((e) => e[0] === "error" || e[0] === "stalled").length, 0);
	assert.equal(synth.spoken.length, 1);
});

test("progress watchdog: a paused synth without a pause event is reported as a pause, not an error", () => {
	const { clock, synth, engine } = setup();
	const r = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 51 }, r.cb);
	synth.start();
	synth.paused = true;
	clock.advance(20000);
	assert.deepEqual(r.events.slice(-1), [["paused", 51, "os"]]);
	assert.equal(synth.spoken.length, 1);
	clock.advance(30000);
	assert.equal(r.events.filter((e) => e[0] === "error").length, 0);
});

test("word events without a start event count as a start", () => {
	const { clock, synth, engine } = setup();
	const r = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 52 }, r.cb);
	synth.word(0, 6);
	assert.deepEqual(r.events, [["start", 52], ["word", 52, 0, 6]]);
	for (let i = 0; i < 16; i++) {
		clock.advance(500);
		synth.word(7, 4);
	}
	assert.equal(synth.cancels, 0);
	assert.equal(r.events.filter((e) => e[0] === "start").length, 1);
});

test("iOS: a stuck speaking flag is cleared and our utterance still goes out inside the call", () => {
	const { synth, engine } = setup({ os: "ios", mobile: true, phone: true });
	synth.speaking = true;
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 53 }, recorder().cb);
	assert.equal(synth.cancels, 1);
	assert.equal(synth.spoken.length, 1);
});

test("a paused synth with nothing of ours active is cancelled once", () => {
	const { clock, synth, engine } = setup();
	synth.paused = true;
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 54 }, recorder().cb);
	assert.equal(synth.cancels, 1);
	clock.advance(80);
	assert.equal(synth.spoken.length, 1);
	assert.equal(synth.cancels, 1);
});

test("the long first start wait comes back after stop()", () => {
	const { clock, synth, engine } = setup();
	const r = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 55 }, r.cb);
	synth.start();
	synth.end();
	engine.stop();
	clock.advance(1000);
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 56 }, r.cb);
	clock.advance(4000);
	assert.equal(synth.cancels, 0);
	clock.advance(4000);
	assert.equal(synth.cancels, 1);
});

test("async cancel errors: a late interrupted error from our own cancel is not a foreign pause", () => {
	const { clock, synth, engine } = setup();
	synth.asyncCancel = true;
	const r = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 57 }, r.cb);
	synth.start();
	engine.speak({ chunk: chunk("Next one."), fromChar: 0, rate: 1, volume: 1, token: 58 }, r.cb);
	clock.advance(300);
	assert.equal(synth.spoken.length, 2);
	synth.start();
	synth.deliverLate();
	assert.deepEqual(r.events, [["start", 57], ["start", 58]]);
});

test("the settle wait ends early when the cancelled utterance reports after the minimum", () => {
	const { clock, synth, engine } = setup();
	synth.asyncCancel = true;
	const r = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 59 }, r.cb);
	synth.start();
	engine.pause();
	engine.speak({ chunk: chunk(TEXT), fromChar: 7, rate: 1, volume: 1, token: 60 }, r.cb);
	clock.advance(120);
	assert.equal(synth.spoken.length, 1);
	synth.deliverLate();
	assert.equal(synth.spoken.length, 2, "the speak goes out at 120 ms, not at 300 ms");
});

test("the voice is chosen from a fresh getVoices() at every speak", () => {
	const { synth, engine } = setup();
	const r = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 61 }, r.cb);
	assert.equal(synth.last.voice?.name, "Daniel");
	synth.start();
	synth.end();
	synth.voices = [voice("Samantha", "en-US", true)];
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 62 }, r.cb);
	assert.equal(synth.last.voice?.name, "Samantha");
});

test("after the own-end grace, a speaking synth is cleared before our utterance", () => {
	const { clock, synth, engine } = setup();
	const r = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 63 }, r.cb);
	synth.start();
	synth.end();
	clock.advance(251);
	synth.speaking = true;
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 64 }, r.cb);
	assert.equal(synth.cancels, 1);
	assert.equal(synth.spoken.length, 1);
	clock.advance(80);
	assert.equal(synth.spoken.length, 2);
});

test("a language with no system voice gets one Notice, not one per sentence", () => {
	// Harden: a Welsh chapter was read by an English voice with no word to the user.
	const { clock, synth, engine, notices } = setup();
	const { cb } = recorder();
	engine.speak({ chunk: chunk("Bore da.", "cy"), fromChar: 0, rate: 1, volume: 0, token: 1 }, cb);
	assert.equal(synth.last.lang, "cy");
	synth.start();
	synth.end();
	engine.speak({ chunk: chunk("Sut mae.", "cy"), fromChar: 0, rate: 1, volume: 0, token: 2 }, cb);
	engine.speak({ chunk: chunk(TEXT, "en-GB"), fromChar: 0, rate: 1, volume: 0, token: 3 }, cb);
	engine.speak({ chunk: chunk("Bonjour.", "fr"), fromChar: 0, rate: 1, volume: 0, token: 4 }, cb);
	engine.speak({ chunk: chunk("Hello.", "und"), fromChar: 0, rate: 1, volume: 0, token: 5 }, cb);
	assert.deepEqual(notices, ["No system voice for Welsh. Reading with the default voice."]);
	clock.advance(31 * 60 * 1000);
	engine.speak({ chunk: chunk("Nos da.", "cy"), fromChar: 0, rate: 1, volume: 0, token: 6 }, cb);
	assert.equal(notices.length, 1, "TXT-8: not again half an hour later in the same app session");
});

test("TST-11: a foreign canceled error (Safari, iOS) pauses with cause external too", () => {
	const { synth, engine } = setup();
	const { cb, events } = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 81 }, cb);
	synth.start();
	synth.word(17, 3);
	synth.error("canceled");
	assert.deepEqual(events.slice(-1), [["paused", 81, "external"]]);
	assert.deepEqual(engine.pause(), { char: 17, resumable: false });
});

test("no voices (Linux without speech-dispatcher): a speech that never starts reports setup, not engine", () => {
	const { clock, synth, engine } = setup({ os: "linux", mobile: false, phone: false });
	synth.voices = [];
	const r = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 0, token: 90 }, r.cb);
	clock.advance(30000);
	const last = r.events[r.events.length - 1];
	assert.deepEqual(last.slice(0, 3), ["error", 90, "setup"]);
	assert.match(String(last[3]), /No system voices/);
});

test("no voices: a synthesis error reports setup, not engine", () => {
	const { synth, engine } = setup({ os: "linux", mobile: false, phone: false });
	synth.voices = [];
	const r = recorder();
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 0, token: 91 }, r.cb);
	synth.error("synthesis-failed");
	assert.deepEqual(r.events[r.events.length - 1].slice(0, 3), ["error", 91, "setup"]);
});

/* ── R1: unlock for the fallback on iPhone and iPad ───────────────────── */

const IOS: PlatformInfo = { os: "ios", mobile: true, phone: true };

test("R1: unlock on iOS speaks one silent empty utterance with no callbacks and sets no timer", () => {
	const { synth, engine, clock } = setup(IOS);
	engine.unlock();
	assert.equal(synth.spoken.length, 1);
	const u = synth.last;
	assert.equal(u.text, "");
	assert.equal(u.volume, 0);
	assert.equal(u.onstart, null);
	assert.equal(u.onend, null);
	assert.equal(u.onerror, null);
	assert.equal(u.onboundary, null);
	assert.equal(synth.cancels, 0);
	assert.equal(clock.timers.size, 0);
});

test("R1: a second unlock does nothing", () => {
	const { synth, engine } = setup(IOS);
	engine.unlock();
	synth.end();
	engine.unlock();
	assert.equal(synth.spoken.length, 1);
});

test("R1: unlock does nothing on macOS, Windows, Linux or Android", () => {
	for (const os of ["mac", "win", "linux", "android"] as const) {
		const { synth, engine } = setup({ os, mobile: os === "android", phone: os === "android" });
		engine.unlock();
		assert.equal(synth.spoken.length, 0, os);
	}
});

test("R1: the gate needs the feature on and iOS", () => {
	assert.equal(unlockWanted(true, "ios"), true);
	assert.equal(unlockWanted(false, "ios"), false);
	for (const os of ["mac", "win", "linux", "android"] as const) assert.equal(unlockWanted(true, os), false, os);
});

test("R1: unlock does nothing while an utterance is current or the synth is speaking or paused", () => {
	const a = setup(IOS);
	a.engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 1 }, recorder().cb);
	a.engine.unlock();
	assert.equal(a.synth.spoken.length, 1);
	assert.equal(a.synth.last.text, TEXT);

	const b = setup(IOS);
	b.synth.speaking = true;
	b.engine.unlock();
	assert.equal(b.synth.spoken.length, 0);
	b.synth.speaking = false;
	b.synth.paused = true;
	b.engine.unlock();
	assert.equal(b.synth.spoken.length, 0);
	b.synth.paused = false;
	b.engine.unlock();
	assert.equal(b.synth.spoken.length, 1);
});

test("R1: unlock does nothing after dispose, and a synth that throws is ignored", () => {
	const a = setup(IOS);
	a.engine.dispose();
	a.engine.unlock();
	assert.equal(a.synth.spoken.length, 0);

	const b = setup(IOS);
	b.synth.speak = () => { throw new Error("refused"); };
	assert.doesNotThrow(() => b.engine.unlock());
});

test("R1: speak right after an unlock speaks normally", () => {
	for (const ended of [true, false]) {
		const { synth, engine } = setup(IOS);
		engine.unlock();
		if (ended) synth.end();
		const { cb, events } = recorder();
		engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 3 }, cb);
		assert.equal(synth.spoken.length, 2);
		assert.equal(synth.last.text, TEXT);
		assert.equal(synth.cancels, ended ? 0 : 1);
		synth.start();
		synth.word(0, 6);
		synth.end();
		assert.deepEqual(events, [["start", 3], ["word", 3, 0, 6], ["end", 3]]);
	}
});

test("R1: unlock does nothing while an utterance is current and the synth is idle (the settle wait after a cancel)", () => {
	const { synth, engine } = setup(IOS);
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 1 }, recorder().cb);
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 2 }, recorder().cb);
	assert.equal(synth.speaking, false, "our cancel left the synth idle");
	assert.equal(synth.paused, false);
	const spoken = synth.spoken.length;
	engine.unlock();
	assert.equal(synth.spoken.length, spoken, "no empty utterance over the settle wait");
});

test("TEST-U4: unlock does nothing while an utterance is current, even with the synth idle and no settle wait open", () => {
	const { synth, engine, clock } = setup(IOS);
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 1 }, recorder().cb);
	// iOS may ignore a speak() outside a tap with no event: the utterance stays ours while the synth is idle.
	synth.speaking = false;
	synth.paused = false;
	assert.equal(clock.timers.size > 0, true, "the start watchdog runs, no settle wait");
	engine.unlock();
	assert.equal(synth.spoken.length, 1, "no empty utterance over our own");
	assert.equal(synth.cancels, 0);
});

test("SAFE-U1: unlock does nothing while the settle wait after a stop is open, and unlocks once it has ended", () => {
	const { synth, engine, clock } = setup(IOS);
	synth.asyncCancel = true;
	engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 1 }, recorder().cb);
	synth.start();
	engine.stop();
	assert.equal(synth.speaking, false, "our cancel left the synth idle");
	engine.unlock();
	assert.equal(synth.spoken.length, 1, "no empty utterance right after our cancel");
	clock.advance(300);
	engine.unlock();
	assert.equal(synth.spoken.length, 2);
	assert.equal(synth.last.text, "");
});

test("LIFE-U2: after stop(), the stopped utterance's late end, words and errors give no callback", async () => {
	for (const late of ["end", "error", "word", "cancel"] as const) {
		const { clock, synth, engine } = setup();
		synth.asyncCancel = true;
		const { cb, events } = recorder();
		engine.speak({ chunk: chunk(TEXT), fromChar: 0, rate: 1, volume: 1, token: 8 }, cb);
		const u = synth.last;
		synth.start();
		engine.stop();
		if (late === "end") u.onend?.({});
		else if (late === "error") u.onerror?.({ error: "network" });
		else if (late === "word") u.onboundary?.({ name: "word", charIndex: 7, charLength: 4 });
		else synth.deliverLate();
		clock.advance(20000);
		assert.deepEqual(events, [["start", 8]], late);
	}
	// A chunk with nothing audible reports its end outside speak(): a stop before that drops it too.
	const { engine } = setup();
	const { cb, events } = recorder();
	engine.speak({ chunk: chunk("Hi.  "), fromChar: 3, rate: 1, volume: 1, token: 9 }, cb);
	engine.stop();
	await Promise.resolve();
	assert.deepEqual(events, []);
});
