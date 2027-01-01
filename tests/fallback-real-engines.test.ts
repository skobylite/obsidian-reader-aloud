import "./helpers/controller-env";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { describe, test } from "node:test";
import type { App } from "obsidian";
import { ReadAloudController } from "../tts/controller";
import { HttpEngine, type EngineClock } from "../tts/http-engine";
import { SystemEngine, type SpeechBackend } from "../tts/system-engine";
import type { EngineEnv, HttpRequest, HttpResponse, VoiceSource } from "../tts/types";
import { clock, fakeDocument } from "./helpers/controller-env";
import { flush, makeRig, makeSpines, sentence, type Rig } from "./helpers/controller-world";
import { FakeSink, FakeSynth, mp3, voice } from "./helpers/engine-fakes";

// L7 of lead-rulings-3: the fallback with the real ReadAloudController, the real HttpEngine (fake transport and
// sinks) and the real SystemEngine (fake speechSynthesis), on one manual clock. No request, no timer, no sound.

const KEY_VALUE = "test-key-not-real";
const BLOCKS = 30;
/** Every sentence of the book, in reading order. */
const SENTENCES: string[] = [];
for (let b = 0; b < BLOCKS; b++) SENTENCES.push(sentence(0, b, "a"), sentence(0, b, "b"));

const NOTICE_NETWORK = "Can't reach the OpenRouter voice. Reading with the system voice.";
const NOTICE_KEY = "OpenRouter refused the API key. Reading with the system voice.";
const NOTICE_DAILY = "The free daily limit for this OpenRouter model is used up. Reading with the system voice.";
const NOTICE_BUSY = "OpenRouter is busy. Reading with the system voice.";

/** L5: 9 s plus 10 ms for each character awaited. The first chunk of a play is one sentence of 20 characters. */
const STALL_LIMIT = 9000 + 10 * 20;

/* ── World ────────────────────────────────────────────────────────────── */

type Answer = (req: HttpRequest) => Promise<HttpResponse>;

interface World {
	rig: Rig;
	c: ReadAloudController;
	http: HttpEngine;
	sys: SystemEngine;
	synth: FakeSynth;
	sinks: FakeSink[];
	/** Speech requests the HttpEngine sent. */
	calls: HttpRequest[];
	answer: { fn: Answer };
}

function bytes(text: string): ArrayBuffer {
	const u8 = new TextEncoder().encode(text);
	return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
}

function reply(value: unknown, status = 200): HttpResponse {
	return { status, headers: { "content-type": "application/json" }, bytes: bytes(JSON.stringify(value)) };
}

/** What OpenRouter sends for the default model: MP3 of about the length of the text, and word times. */
function speech(req: HttpRequest): HttpResponse {
	const input = String((JSON.parse(req.body ?? "{}") as { input?: unknown }).input);
	const audio = Buffer.from(new Uint8Array(mp3(Math.max(1, input.length / 15)))).toString("base64");
	return reply({ audio, media_type: "audio/mpeg", words: [] });
}

const never: Answer = () => new Promise<HttpResponse>(() => undefined);

interface Hung {
	answer: Answer;
	resolve(res: HttpResponse): void;
}

/** A transport that holds the one request until the test answers it. */
function hung(): Hung {
	let resolve: (res: HttpResponse) => void = () => undefined;
	let req: HttpRequest | null = null;
	return {
		answer: (r) => {
			req = r;
			return new Promise<HttpResponse>((res) => { resolve = res; });
		},
		resolve: (res) => {
			if (!req) throw new Error("no request was sent");
			resolve(res);
		},
	};
}

const made: World[] = [];

function world(opts: { source?: VoiceSource; answer?: Answer; ios?: boolean } = {}): World {
	const rig = makeRig({ spines: makeSpines([BLOCKS]), mobile: !!opts.ios });
	const d = rig.device.data;
	d.source = opts.source ?? "openrouter";
	d.openrouterKeyId = "or-key";
	d.priceNoticeShown = true;
	if (d.source === "local") d.local = { ...d.local, preset: "custom", endpoint: "http://127.0.0.1:8899/v1", model: "m", format: "mp3" };
	const app = { secretStorage: { getSecret: (id: string) => (id === "or-key" ? KEY_VALUE : null) } } as unknown as App;
	const env: EngineEnv = {
		app, settings: () => rig.host.settings(), device: rig.device,
		platform: opts.ios ? { os: "ios", mobile: true, phone: true } : { os: "mac", mobile: false, phone: false },
	};
	// The one-time screen-lock Notice for system voices on phones is not under test here.
	if (opts.ios) rig.device.writeCache("notice:screen-lock", true);

	// One clock for all: the engines' timers are the window's, which the manual clock replaces.
	const engineClock: EngineClock = {
		setTimeout: (fn, ms) => window.setTimeout(fn, ms),
		clearTimeout: (id) => window.clearTimeout(id),
		now: () => clock.now,
	};
	const calls: HttpRequest[] = [];
	const answer: { fn: Answer } = { fn: opts.answer ?? ((req) => Promise.resolve(speech(req))) };
	const sinks: FakeSink[] = [];
	const http = new HttpEngine(env, (req) => {
		calls.push(req);
		return answer.fn(req);
	}, (kind, events) => {
		const s = new FakeSink(kind, events);
		sinks.push(s);
		return s;
	}, () => false, engineClock);

	const synth = new FakeSynth();
	synth.voices = [voice("Daniel", "en-GB", true)];
	const backend: SpeechBackend = {
		synth: synth as unknown as SpeechSynthesis,
		createUtterance: (text) => ({
			text, lang: "", voice: null, rate: 1, volume: 1, onstart: null, onend: null, onerror: null, onboundary: null,
		}) as unknown as SpeechSynthesisUtterance,
		setTimeout: (fn, ms) => window.setTimeout(fn, ms),
		clearTimeout: (id) => window.clearTimeout(id),
		now: () => clock.now,
	};
	const sys = new SystemEngine(env, backend);

	rig.engineRef.current = http;
	rig.deps.fallback = { ...rig.fb.hooks(), systemUsable: () => true, system: () => sys };
	const c = new ReadAloudController(rig.host, rig.deps);
	c.load();
	const w: World = { rig, c, http, sys, synth, sinks, calls, answer };
	made.push(w);
	return w;
}

/** Let promises and the engines' zero-delay work run. */
async function settle(): Promise<void> {
	await flush();
	clock.tick(0);
	await flush();
}

/** The system voice reads for `ms` of listening time, one sentence every 2 s. */
async function systemReads(w: World, ms: number): Promise<void> {
	const until = clock.now + ms;
	while (clock.now < until) {
		const u = w.synth.last;
		u.onstart?.({});
		clock.tick(Math.min(2000, until - clock.now));
		if (clock.now >= until) return;
		w.synth.end(u);
		await settle();
		if (w.synth.last === u) return;
	}
}

/** The server voice plays the clip it was asked for: the sink's play head moves into it. */
async function serverPlays(w: World): Promise<void> {
	await settle();
	const sink = w.sinks[w.sinks.length - 1];
	const clip = sink.clips[sink.clips.length - 1];
	sink.pos = { clipId: clip.id, time: 0.2 };
	sink.events.onTick();
	await settle();
}

function input(req: HttpRequest): string {
	return String((JSON.parse(req.body ?? "{}") as { input?: unknown }).input);
}

function speechCalls(w: World): HttpRequest[] {
	return w.calls.filter((r) => r.url.endsWith("/audio/speech"));
}

/** Stop and check that nothing is left: no timer once the engines' short settles end, no open probe. */
async function stopClean(w: World): Promise<void> {
	w.c.userStop();
	await settle();
	clock.tick(1000);
	assert.equal(w.c.snapshot().status, "idle");
	assert.equal(clock.pending, 0, "no timer may outlive the session");
	assert.equal(w.rig.fb.openProbes, 0, "no probe may be left uncancelled");
}

function t(name: string, fn: () => Promise<void>): void {
	test(name, async () => {
		clock.install();
		fakeDocument.reset();
		try {
			await fn();
		} finally {
			for (const w of made.splice(0)) {
				w.c.unload();
				w.http.dispose();
				w.sys.dispose();
			}
			clock.uninstall();
			fakeDocument.reset();
		}
	});
}

/* ── Cases ────────────────────────────────────────────────────────────── */

describe("fallback with the real engines", () => {
	t("RE1 the transport never answers: the system voice speaks at the stall limit; the hung request is abandoned", async () => {
		const h = hung();
		const w = world({ answer: h.answer });
		w.c.userToggle();
		await settle();
		assert.equal(speechCalls(w).length, 1);
		assert.equal(input(w.calls[0]), SENTENCES[0]);
		clock.tick(STALL_LIMIT - 1);
		await settle();
		assert.equal(w.synth.spoken.length, 0, "no system speech before the limit");
		clock.tick(1);
		await settle();
		assert.equal(w.synth.spoken.length, 1, "the system voice at the limit");
		assert.equal(w.synth.last.text, SENTENCES[0]);
		w.synth.start();
		assert.deepEqual(w.rig.notes, [NOTICE_NETWORK]);
		assert.equal(w.c.snapshot().engine, "system");
		assert.equal(w.c.snapshot().fallback, true);
		// The late answer is dropped: nothing reaches a sink, the system voice reads on.
		h.resolve(speech(w.calls[0]));
		await settle();
		clock.tick(500);
		await settle();
		assert.equal(w.sinks.reduce((n, s) => n + s.clips.length, 0), 0, "the abandoned clip never reaches a sink");
		assert.equal(w.synth.cancels, 0, "the system voice is not interrupted");
		assert.equal(w.c.snapshot().engine, "system");
		await stopClean(w);
	});

	t("RE2 the transport rejects: the system voice speaks at once, with no stall wait", async () => {
		const w = world({ answer: () => Promise.reject(new Error("The Internet connection appears to be offline.")) });
		w.c.userToggle();
		await settle();
		assert.equal(speechCalls(w).length, 1);
		assert.equal(clock.now, 0, "no time has passed");
		assert.equal(w.synth.spoken.length, 1);
		assert.equal(w.synth.last.text, SENTENCES[0]);
		w.synth.start();
		assert.deepEqual(w.rig.notes, [NOTICE_NETWORK]);
		await stopClean(w);
	});

	t("RE3 status 401: the system voice speaks, the API key Notice, and no probe ever", async () => {
		const w = world({ answer: () => Promise.resolve(reply({ error: { message: "No auth credentials found" } }, 401)) });
		w.c.userToggle();
		await settle();
		assert.equal(w.synth.spoken.length, 1);
		w.synth.start();
		assert.deepEqual(w.rig.notes, [NOTICE_KEY]);
		await systemReads(w, 100_000);
		assert.ok(w.synth.spoken.length > 40, "the system voice read on");
		assert.equal(w.rig.fb.probes.length, 0, "no probe after a refused key");
		assert.equal(speechCalls(w).length, 1, "no second speech request");
		await stopClean(w);
	});

	t("RE4 status 429 with a daily limit: the error carries daily; the daily Notice; no probe", async () => {
		const w = world({ answer: () => Promise.resolve(reply({ error: { message: "Rate limit exceeded: free-models-per-day" } }, 429)) });
		w.c.userToggle();
		await settle();
		assert.equal(speechCalls(w).length, 1, "a daily limit is not retried");
		assert.equal(w.synth.spoken.length, 1);
		w.synth.start();
		assert.deepEqual(w.rig.notes, [NOTICE_DAILY], "only an error with daily gives this text");
		await systemReads(w, 100_000);
		assert.equal(w.rig.fb.probes.length, 0, "no return after a daily limit");
		await stopClean(w);
	});

	t("RE5 status 429 twice with no daily words: the busy Notice, no probe before 60 s, then a probe", async () => {
		const w = world({ answer: () => Promise.resolve(reply({ error: { message: "Rate limit exceeded" } }, 429)) });
		w.c.userToggle();
		await settle();
		assert.equal(speechCalls(w).length, 1);
		assert.equal(w.synth.spoken.length, 0, "the engine waits to retry once");
		clock.tick(1000);
		await settle();
		assert.equal(speechCalls(w).length, 2, "the retry");
		assert.equal(w.synth.spoken.length, 1);
		w.synth.start();
		assert.deepEqual(w.rig.notes, [NOTICE_BUSY]);
		await systemReads(w, 59_000);
		assert.equal(w.rig.fb.probes.length, 0, "no probe before the 60 s hold ends");
		await systemReads(w, 2000);
		assert.equal(w.rig.fb.probes.length, 1, "a probe after the hold");
		await stopClean(w);
	});

	t("RE6 a fallback, then a probe ok: the real HttpEngine reads the next chunk at the end of the system sentence", async () => {
		let offline = true;
		const w = world({ answer: (req) => (offline ? Promise.reject(new Error("offline")) : Promise.resolve(speech(req))) });
		w.c.userToggle();
		await settle();
		assert.equal(w.synth.spoken.length, 1);
		await systemReads(w, 61_000);
		assert.equal(w.rig.fb.probes.length, 1, "a probe after 60 s of listening");
		offline = false;
		w.rig.fb.lastProbe.resolve("ok");
		await settle();
		const heard = w.synth.spoken.length;
		const u = w.synth.last;
		const before = speechCalls(w).length;
		w.synth.end(u);
		await settle();
		const asked = speechCalls(w);
		assert.ok(asked.length > before, "speech requests at the chunk end");
		const next = SENTENCES[SENTENCES.indexOf(u.text) + 1];
		assert.ok(input(asked[before]).startsWith(next), "the first is for the next chunk");
		await serverPlays(w);
		const snap = w.c.snapshot();
		assert.equal(snap.engine, "server");
		assert.equal(snap.fallback, false);
		assert.equal(snap.status, "playing");
		clock.tick(5000);
		await settle();
		assert.equal(w.synth.spoken.length, heard, "the system voice says nothing more");
		await stopClean(w);
	});

	t("RE7 offline at play start with nothing cached: the system voice speaks inside the tap; no speech request", async () => {
		const w = world();
		w.rig.fb.onlineValue = false;
		w.c.userToggle();
		assert.equal(w.synth.spoken.length, 1, "spoken inside the tap");
		assert.equal(w.synth.last.text, SENTENCES[0]);
		await settle();
		assert.equal(speechCalls(w).length, 0);
		w.synth.start();
		assert.deepEqual(w.rig.notes, [NOTICE_NETWORK]);
		await stopClean(w);
	});

	t("RE8 audio that arrives 1 s before the stall limit: no fallback, the server voice reads", async () => {
		const h = hung();
		const w = world({ answer: h.answer });
		w.c.userToggle();
		await settle();
		clock.tick(STALL_LIMIT - 1000);
		await settle();
		h.resolve(speech(w.calls[0]));
		await serverPlays(w);
		clock.tick(2000);
		await settle();
		assert.equal(w.synth.spoken.length, 0);
		assert.deepEqual(w.rig.notes, []);
		const snap = w.c.snapshot();
		assert.equal(snap.engine, "server");
		assert.equal(snap.fallback, false);
		assert.equal(snap.status, "playing");
		await stopClean(w);
	});

	t("RE9 source local with a transport that never answers: no fallback and no system utterance", async () => {
		const w = world({ source: "local", answer: never });
		w.c.userToggle();
		await settle();
		assert.equal(speechCalls(w).length, 1);
		assert.equal(w.calls[0].url, "http://127.0.0.1:8899/v1/audio/speech");
		clock.tick(60_000);
		await settle();
		assert.equal(w.synth.spoken.length, 0);
		assert.deepEqual(w.rig.notes, []);
		assert.equal(w.c.snapshot().fallback, false);
		assert.equal(w.c.snapshot().engine, "server");
		assert.equal(w.rig.fb.probes.length, 0);
		await stopClean(w);
	});
});

describe("fallback with the real engines: review r2 repairs, batch 5", () => {
	/** Requests that the test answers by hand, in the order they were sent. */
	function held(): { answer: Answer; waiting: Array<{ req: HttpRequest; resolve(res: HttpResponse): void }> } {
		const waiting: Array<{ req: HttpRequest; resolve(res: HttpResponse): void }> = [];
		return {
			waiting,
			answer: (req) => new Promise<HttpResponse>((resolve) => { waiting.push({ req, resolve }); }),
		};
	}

	/** Utterances with text: the silent unlock of R1 is not one. */
	function heard(w: World): string[] {
		return w.synth.spoken.map((u) => u.text).filter((text) => text !== "");
	}

	t("r2-TEST-U12 RE5 the 60 s hold of a busy OpenRouter voice holds against the online event and a play tap", async () => {
		const w = world({ answer: () => Promise.resolve(reply({ error: { message: "Rate limit exceeded" } }, 429)) });
		w.c.userToggle();
		await settle();
		clock.tick(1000);
		await settle();
		assert.equal(w.synth.spoken.length, 1, "the system voice after the retried 429");
		w.synth.start();
		assert.deepEqual(w.rig.notes, [NOTICE_BUSY]);
		await systemReads(w, 30_000);
		w.rig.fb.goOnline();
		await settle();
		assert.equal(w.rig.fb.probes.length, 0, "the online event sends no probe inside the hold");
		w.c.userToggle();
		w.c.userToggle();
		await settle();
		assert.equal(w.c.snapshot().engine, "system");
		assert.equal(w.rig.fb.probes.length, 0, "a play tap sends no probe inside the hold");
		await systemReads(w, 35_000);
		assert.equal(w.rig.fb.probes.length, 1, "a probe once the hold has passed");
		await stopClean(w);
	});

	t("r2-OWNER-U2 a return on a weak link asks first for one sentence; if it needs longer than that sentence's limit, the system voice reads it", async () => {
		let down = true;
		const h = held();
		const w = world({ answer: (req) => (down ? Promise.reject(new Error("offline")) : h.answer(req)) });
		w.c.userToggle();
		await settle();
		await systemReads(w, 61_000);
		assert.equal(w.rig.fb.probes.length, 1);
		down = false;
		w.rig.fb.lastProbe.resolve("ok");
		await settle();
		const u = w.synth.last;
		const next = SENTENCES[SENTENCES.indexOf(u.text) + 1];
		w.synth.end(u);
		await settle();
		assert.ok(h.waiting.length >= 1, "the return asks for speech at the chunk end");
		assert.equal(input(h.waiting[0].req), next, "the first request of a return is the next sentence alone");
		assert.equal(w.c.snapshot().engine, "server");
		const spoken = w.synth.spoken.length;
		const limit = 9000 + 10 * next.length;
		clock.tick(limit - 1);
		await settle();
		assert.equal(w.synth.spoken.length, spoken, "no system speech before that sentence's limit");
		clock.tick(1);
		await settle();
		assert.equal(w.synth.spoken.length, spoken + 1, "the system voice at the limit");
		assert.equal(w.synth.last.text, next, "it reads the sentence the return asked for");
		assert.equal(w.c.snapshot().engine, "system");
		// The answer at 12 s comes too late: the system voice reads on.
		clock.tick(12_000 - limit);
		for (const x of h.waiting.splice(0)) x.resolve(speech(x.req));
		await settle();
		assert.equal(w.c.snapshot().engine, "system");
		await stopClean(w);
	});

	t("r2-OWNER-U1 M1 a locked iPhone and a clip that takes 12 s to arrive: at the stall limit reading waits on, and the late clip plays with the server voice", async () => {
		let n = 0;
		const h = held();
		const w = world({ ios: true, answer: (req) => (++n === 1 ? Promise.resolve(speech(req)) : h.answer(req)) });
		w.c.userToggle();
		await serverPlays(w);
		assert.equal(w.c.snapshot().engine, "server");
		assert.equal(w.c.snapshot().status, "playing");
		fakeDocument.hidden = true;
		fakeDocument.dispatch("visibilitychange");
		const sink = w.sinks[w.sinks.length - 1];
		sink.events.onClipEnd(sink.clips[0].id);
		await settle();
		assert.equal(h.waiting.length, 1, "the second chunk is still on its way");
		const limit = 9000 + 10 * input(h.waiting[0].req).length;
		const start = clock.now;
		clock.tick(limit - 1);
		await settle();
		assert.equal(w.c.snapshot().status, "playing", "before the limit the server voice still waits");
		clock.tick(1);
		await settle();
		let snap = w.c.snapshot();
		assert.equal(snap.status, "playing", "at the limit the server voice still waits: a system voice cannot speak on a locked phone");
		assert.equal(snap.fallbackPending, false);
		assert.deepEqual(heard(w), [], "no system utterance while the page is hidden");
		clock.tick(12_000 - (clock.now - start));
		h.waiting[0].resolve(speech(h.waiting[0].req));
		await serverPlays(w);
		clock.tick(2000);
		await settle();
		snap = w.c.snapshot();
		assert.equal(snap.status, "playing", "the clip that arrives at 12 s is played");
		assert.equal(snap.engine, "server", "by the server voice");
		assert.equal(snap.fallback, false);
		assert.equal(snap.fallbackPending, false);
		assert.deepEqual(heard(w), []);
		assert.deepEqual(w.rig.notes, []);
		const last = w.sinks[w.sinks.length - 1];
		assert.ok(last.clips.length > 0 && last.pos !== null, "the late clip reached the sink");
		await stopClean(w);
	});

	t("M1-f a locked iPhone and a transport that never answers: nothing at the stall limit; at the engine's own timeout a pause with the fallback pending; the tap on the shown page reads with the system voice", async () => {
		const w = world({
			ios: true,
			// The app's transport rejects with a TimeoutError once the engine's timeout has passed.
			answer: (req) => new Promise<HttpResponse>((_resolve, reject) => {
				window.setTimeout(() => reject(Object.assign(new Error("slow"), { name: "TimeoutError" })), req.timeoutMs);
			}),
		});
		w.c.userToggle();
		await settle();
		fakeDocument.hidden = true;
		fakeDocument.dispatch("visibilitychange");
		assert.equal(speechCalls(w).length, 1);
		const timeout = speechCalls(w)[0].timeoutMs;
		assert.equal(timeout, 20_000 + 30 * SENTENCES[0].length, "the engine's own timeout");
		const waiting = w.c.snapshot().status;
		assert.equal(waiting, "loading", "the first clip is awaited");
		clock.tick(STALL_LIMIT);
		await settle();
		let snap = w.c.snapshot();
		assert.equal(snap.status, waiting, "nothing at the stall limit");
		assert.equal(snap.fallbackPending, false);
		assert.deepEqual(heard(w), []);
		clock.tick(timeout - STALL_LIMIT - 1);
		await settle();
		assert.equal(w.c.snapshot().status, waiting, "1 ms before the engine's timeout it still waits");
		clock.tick(1);
		await settle();
		snap = w.c.snapshot();
		assert.equal(snap.status, "paused", "the engine's timeout pauses the session");
		assert.equal(snap.fallbackPending, true);
		assert.deepEqual(heard(w), [], "no system utterance while the page is hidden");
		fakeDocument.hidden = false;
		fakeDocument.dispatch("visibilitychange");
		w.c.userToggle();
		assert.equal(w.c.snapshot().engine, "system", "the tap on the shown page reads with the system voice");
		assert.deepEqual(heard(w), [SENTENCES[0]], "spoken inside the tap");
		await stopClean(w);
	});

	t("r2-TEST-U15 R1 a play tap inside the settle wait after a stop loses the unlock; a later fallback outside a tap asks for a tap, and the tap reads", async () => {
		const w = world({ ios: true, answer: () => Promise.reject(new Error("The Internet connection appears to be offline.")) });
		w.rig.fb.onlineValue = false;
		w.c.userToggle();
		assert.deepEqual(heard(w), [SENTENCES[0]], "offline: the system voice inside the tap");
		// The default hook: unlock the shared real SystemEngine.
		const hooks = w.rig.deps.fallback;
		if (!hooks) throw new Error("no fallback hooks");
		let asked = 0;
		hooks.unlockSystem = (): void => {
			asked++;
			w.sys.unlock();
		};
		w.c.userStop();
		w.rig.fb.onlineValue = true;
		w.c.userToggle();
		assert.equal(asked, 1, "R1: the play tap asks for the unlock");
		assert.equal(w.synth.spoken.filter((u) => u.text === "").length, 0, "K7: no unlock inside the settle wait");
		await settle();
		assert.equal(speechCalls(w).length, 1, "the OpenRouter voice is asked");
		// The network fails outside the tap. This phone ignores speech outside a gesture: nothing starts.
		clock.tick(60_000);
		await settle();
		assert.deepEqual(w.rig.notes, ["Read aloud paused. Tap play to try again."]);
		assert.equal(w.c.snapshot().status, "paused");
		const before = heard(w).length;
		assert.ok(before > 1, "the system voice was tried");
		w.c.userToggle();
		assert.equal(w.c.snapshot().engine, "system");
		assert.equal(heard(w).length, before + 1, "the tap reads with the system voice, inside the tap");
		await stopClean(w);
	});
});

describe("fallback with the real engines: review r2 repairs, batch 6", () => {
	/** Utterances with text: the silent unlock of R1 is not one. */
	function heard(w: World): string[] {
		return w.synth.spoken.map((u) => u.text).filter((text) => text !== "");
	}

	/** The clip of the first chunk asked for plays (the clips after it are prefetched). */
	async function firstClipPlays(w: World): Promise<FakeSink> {
		await settle();
		const sink = w.sinks[w.sinks.length - 1];
		sink.pos = { clipId: sink.clips[0].id, time: 0.2 };
		sink.events.onTick();
		await settle();
		return sink;
	}

	/** The default unlockSystem hook: unlock the shared real SystemEngine. */
	function realUnlock(w: World): { asked: number; requestsBefore: number } {
		const hooks = w.rig.deps.fallback;
		if (!hooks) throw new Error("no fallback hooks");
		const count = { asked: 0, requestsBefore: -1 };
		hooks.unlockSystem = (): void => {
			count.asked++;
			if (count.requestsBefore < 0) count.requestsBefore = speechCalls(w).length;
			w.sys.unlock();
		};
		return count;
	}

	t("r2-OWNER-U6 a reload in place during a fallback: the new session asks the real HttpEngine first; still down, the system voice with no second Notice; back up, the server voice", async () => {
		let offline = true;
		const w = world({ answer: (req) => (offline ? Promise.reject(new Error("offline")) : Promise.resolve(speech(req))) });
		w.c.userToggle();
		await settle();
		assert.equal(heard(w).length, 1);
		w.synth.start();
		assert.deepEqual(w.rig.notes, [NOTICE_NETWORK]);
		let asked = speechCalls(w).length;
		w.c.suspend();
		w.c.resume();
		await settle();
		clock.tick(500);
		await settle();
		assert.equal(speechCalls(w).length, asked + 1, "the reloaded session asks the OpenRouter voice first");
		assert.equal(w.c.snapshot().engine, "system", "the link is still down: the system voice");
		assert.equal(heard(w).length, 2);
		w.synth.start();
		assert.deepEqual(w.rig.notes, [NOTICE_NETWORK], "no second Notice after the reload");
		offline = false;
		asked = speechCalls(w).length;
		w.c.suspend();
		w.c.resume();
		await settle();
		assert.ok(speechCalls(w).length > asked);
		const sink = await firstClipPlays(w);
		assert.ok(sink.clips[0].id.startsWith("0:b0:0:"), "the reload reads on from the sentence it stood in");
		const snap = w.c.snapshot();
		assert.equal(snap.engine, "server", "the link is back: the reloaded session reads with the server voice");
		assert.equal(snap.fallback, false);
		assert.equal(snap.status, "playing");
		await stopClean(w);
	});

	t("r2-OWNER-U8 iPhone, first play after Obsidian opens: one silent unlock before the OpenRouter clip, which plays on; Now Playing shows the OpenRouter voice", async () => {
		const w = world({ ios: true });
		const count = realUnlock(w);
		w.c.userToggle();
		assert.equal(count.asked, 1);
		assert.equal(count.requestsBefore, 0, "the unlock comes before the OpenRouter request");
		const silent = w.synth.spoken.filter((u) => u.text === "");
		assert.equal(silent.length, 1, "one empty utterance inside the tap");
		assert.equal(silent[0].volume, 0);
		const sink = await firstClipPlays(w);
		const from = sink.calls.length;
		// The silent utterance starts and ends while the clip plays: it reaches no session.
		silent[0].onstart?.({});
		w.synth.end(silent[0]);
		await settle();
		clock.tick(2000);
		await settle();
		assert.deepEqual(sink.calls.slice(from).filter((c) => c === "pause" || c === "reset"), [], "nothing stops the OpenRouter audio");
		const snap = w.c.snapshot();
		assert.equal(snap.engine, "server");
		assert.equal(snap.status, "playing");
		assert.equal(snap.fallback, false);
		assert.deepEqual(heard(w), []);
		assert.deepEqual(w.rig.notes, []);
		const m = w.rig.media[w.rig.media.length - 1];
		assert.equal(m.engine, "server", "Now Playing shows the OpenRouter voice");
		assert.equal(m.status, "playing");
		await stopClean(w);
	});

	t("r2-OWNER-U9 iPhone, mobile data drops while onLine still says true: the next request fails and the system voice reads the next sentence at once, outside the tap", async () => {
		let n = 0;
		const w = world({
			ios: true,
			answer: (req) => (++n === 1 ? Promise.resolve(speech(req)) : Promise.reject(new Error("The network connection was lost."))),
		});
		realUnlock(w);
		w.c.userToggle();
		await serverPlays(w);
		assert.equal(w.c.snapshot().engine, "server");
		const sink = w.sinks[w.sinks.length - 1];
		const start = clock.now;
		sink.events.onClipEnd(sink.clips[0].id);
		await settle();
		assert.equal(clock.now, start, "no wait: a rejected request falls back at once");
		assert.deepEqual(heard(w), [SENTENCES[1]], "the system voice reads the next sentence without a tap");
		w.synth.start();
		assert.deepEqual(w.rig.notes, [NOTICE_NETWORK]);
		const snap = w.c.snapshot();
		assert.equal(snap.engine, "system");
		assert.equal(snap.status, "playing");
		assert.equal(snap.fallback, true);
		await stopClean(w);
	});
});

/* ── Review r3 repairs, batch 3 ───────────────────────────────────────── */

describe("speed presses with the real system engine (review r3, batch 3)", () => {
	/** Source system on an iPhone, the real SystemEngine reading the first sentence at a saved 2.5. */
	async function systemAt25(): Promise<World> {
		const w = world({ source: "system", ios: true });
		w.rig.engineRef.current = w.sys;
		w.rig.device.data.rate = 2.5;
		w.c.userToggle();
		await settle();
		assert.equal(w.c.snapshot().engine, "system");
		assert.equal(w.synth.last.text, SENTENCES[0]);
		w.synth.start();
		return w;
	}

	t("r3-OWNER-U4 M3 the real SystemEngine on an iPhone reads 0.5 to 2, saved 2.5: Speed up saves nothing; one Slow down saves 1.9, heard at 1.9", async () => {
		const w = await systemAt25();
		assert.deepEqual(w.sys.caps().rate, { min: 0.5, max: 2 });
		assert.equal(w.synth.last.rate, 2, "the saved 2.5 is read at 2");
		const spoken = w.synth.spoken.length;
		w.c.userNudgeRate(1);
		clock.tick(250);
		await settle();
		assert.equal(w.rig.device.data.rate, 2.5, "Speed up at the heard top saves nothing");
		assert.equal(w.synth.spoken.length, spoken, "and restarts nothing");
		assert.equal(w.synth.cancels, 0);
		w.c.userNudgeRate(-1);
		clock.tick(250);
		await settle();
		// The restart cancels the utterance; the real engine speaks again once the cancel has settled.
		clock.tick(300);
		await settle();
		assert.equal(w.rig.device.data.rate, 1.9, "the first Slow down steps down from the heard 2");
		assert.equal(w.synth.last.rate, 1.9, "the sentence is read again at 1.9");
		assert.equal(w.synth.last.text, SENTENCES[0]);
		assert.equal(w.c.snapshot().fallback, false);
		await stopClean(w);
	});
});
