import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import { setImmediate } from "node:timers";
import type { App } from "obsidian";
import { HttpEngine } from "../tts/http-engine";
import type { EngineClock, SinkFactory } from "../tts/http-engine";
import { DEFAULT_DEVICE, DEFAULT_READ_ALOUD } from "../tts/types";
import type {
	ClipSink, DeviceSettings, DeviceStore, EngineEnv, HttpRequest, HttpResponse, LocalServerSettings, ModelInfo,
	PlatformInfo, ReadAloudSettings, SinkClip, SinkEvents, SpeakCallbacks, SpeechChunk, TtsError,
} from "../tts/types";
import { parseWav, pcmToWav } from "../tts/wav";

/* ── Audio fixtures ───────────────────────────────────────────────────────── */

const FRAME = 417;
const FRAME_SECONDS = 1152 / 44100;
const KEY_VALUE = "test-key-not-real";

/** MPEG-1 layer III frames, 128 kbps, 44.1 kHz. */
function mp3(seconds: number): ArrayBuffer {
	const frames = Math.max(2, Math.round(seconds / FRAME_SECONDS));
	const out = new Uint8Array(frames * FRAME);
	for (let i = 0; i < frames; i++) {
		out[i * FRAME] = 0xff;
		out[i * FRAME + 1] = 0xfb;
		out[i * FRAME + 2] = 0x90;
		out[i * FRAME + 3] = 0x64;
	}
	return out.buffer;
}

function wav(seconds: number, rate = 8000): ArrayBuffer {
	return pcmToWav(new ArrayBuffer(Math.round(seconds * rate) * 2), rate);
}

function placeholderWav(seconds: number): ArrayBuffer {
	const bytes = wav(seconds).slice(0);
	const view = new DataView(bytes);
	view.setUint32(4, 0xffffffff, true);
	view.setUint32(40, 0xffffffff, true);
	return bytes;
}

function toBase64(bytes: ArrayBuffer): string {
	return Buffer.from(new Uint8Array(bytes)).toString("base64");
}

function textBytes(text: string): ArrayBuffer {
	const u8 = new TextEncoder().encode(text);
	return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
}

function audio(bytes: ArrayBuffer, type = "audio/mpeg"): HttpResponse {
	return { status: 200, headers: { "Content-Type": type }, bytes };
}

function json(value: unknown, status = 200, headers: Record<string, string> = {}): HttpResponse {
	return { status, headers: { "content-type": "application/json", ...headers }, bytes: textBytes(JSON.stringify(value)) };
}

function chunk(n: number, text: string, lang = "en"): SpeechChunk {
	return {
		id: `0:b${n}:0:${text.length}`,
		spine: 0,
		text,
		lang,
		pieces: [{ blockKey: `b${n}`, blockStart: 0, start: 0, end: text.length }],
		sentenceStarts: [0],
		heading: false,
	};
}

const T0 = "Hello brave new world.";
const T1 = "The second chunk follows.";
const T2 = "A third one ends it.";
const T3 = "And a fourth for good measure.";
const LONG = "This sentence is long enough to need a real clip of sound, because it runs past eighty characters in all.";

/* ── Fakes ────────────────────────────────────────────────────────────────── */

const MAC: PlatformInfo = { os: "mac", mobile: false, phone: false };
const IPHONE: PlatformInfo = { os: "ios", mobile: true, phone: true };

class FakeClock implements EngineClock {
	t = 0;
	private seq = 0;
	private timers = new Map<number, { at: number; fn: () => void }>();
	setTimeout(fn: () => void, ms: number): number {
		const id = ++this.seq;
		this.timers.set(id, { at: this.t + Math.max(0, ms), fn });
		return id;
	}
	clearTimeout(id: number): void {
		this.timers.delete(id);
	}
	now(): number {
		return this.t;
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

class FakeSink implements ClipSink {
	calls: string[] = [];
	clips: SinkClip[] = [];
	pos: { clipId: string; time: number } | null = null;
	playResult: () => Promise<void> = () => Promise.resolve();
	appendResult: ((clip: SinkClip) => Promise<number>) | null = null;
	constructor(readonly kind: "swap" | "stream", readonly events: SinkEvents) {}
	prime(): void {
		this.calls.push("prime");
	}
	reset(): void {
		this.calls.push("reset");
		this.clips = [];
	}
	append(clip: SinkClip): Promise<number> {
		this.calls.push(`append:${clip.id}`);
		this.clips.push(clip);
		if (this.appendResult) return this.appendResult(clip);
		const d = clip.format === "wav" ? (parseWav(clip.bytes)?.duration ?? 0) : (clip.bytes.byteLength / FRAME) * FRAME_SECONDS;
		return Promise.resolve(d);
	}
	play(): Promise<void> {
		this.calls.push("play");
		return this.playResult();
	}
	pause(): void {
		this.calls.push("pause");
	}
	position(): { clipId: string; time: number } | null {
		return this.pos;
	}
	seek(clipId: string, time: number): boolean {
		this.calls.push(`seek:${clipId}:${time.toFixed(2)}`);
		this.pos = { clipId, time };
		return true;
	}
	setRate(rate: number): void {
		this.calls.push(`rate:${rate}`);
	}
	setVolume(volume: number): void {
		this.calls.push(`volume:${volume}`);
	}
	trimBefore(clipId: string): void {
		this.calls.push(`trim:${clipId}`);
	}
	dispose(): void {
		this.calls.push("dispose");
	}
	/** Calls other than rate and volume. */
	actions(): string[] {
		return this.calls.filter((c) => !c.startsWith("rate:") && !c.startsWith("volume:"));
	}
}

interface Call {
	req: HttpRequest;
	body: Record<string, unknown>;
}

type Answer = (req: HttpRequest, body: Record<string, unknown>, n: number) => Promise<HttpResponse> | HttpResponse;

interface Deferred {
	promise: Promise<HttpResponse>;
	resolve(res: HttpResponse): void;
	reject(err: Error): void;
}

function deferred(): Deferred {
	let resolve: (res: HttpResponse) => void = () => undefined;
	let reject: (err: Error) => void = () => undefined;
	const promise = new Promise<HttpResponse>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

interface WorldOpts {
	device?: Partial<DeviceSettings>;
	local?: Partial<LocalServerSettings>;
	settings?: Partial<ReadAloudSettings>;
	platform?: PlatformInfo;
	stream?: boolean;
	models?: ModelInfo[];
	secrets?: Record<string, string | null>;
	answer?: Answer;
}

interface World {
	engine: HttpEngine;
	calls: Call[];
	sinks: FakeSink[];
	clock: FakeClock;
	device: DeviceSettings;
	settings: ReadAloudSettings;
	secretReads: string[];
	setAnswer(a: Answer): void;
	sink(): FakeSink;
}

function clone<T>(v: T): T {
	return JSON.parse(JSON.stringify(v)) as T;
}

function world(opts: WorldOpts = {}): World {
	const device: DeviceSettings = { ...clone(DEFAULT_DEVICE), source: "openrouter", openrouterKeyId: "or-key", ...(opts.device ?? {}) };
	if (opts.local) device.local = { ...device.local, ...opts.local };
	const settings: ReadAloudSettings = { ...clone(DEFAULT_READ_ALOUD), ...(opts.settings ?? {}) };
	const cache = new Map<string, { at: number; value: unknown }>();
	if (opts.models) cache.set("openrouter-models", { at: Date.now(), value: clone(opts.models) });
	const store: DeviceStore = {
		get: () => device,
		update: (p) => { Object.assign(device, p); },
		lastStop: () => null,
		setLastStop: () => undefined,
		readCache<T>(key: string, maxAgeMs: number): T | null {
			const e = cache.get(key);
			return e && Date.now() - e.at <= maxAgeMs ? (clone(e.value) as T) : null;
		},
		writeCache<T>(key: string, value: T): void {
			cache.set(key, { at: Date.now(), value: clone(value) });
		},
		onChange: () => () => undefined,
	};
	const secrets = opts.secrets ?? { "or-key": KEY_VALUE, "local-key": KEY_VALUE };
	const secretReads: string[] = [];
	const app = {
		secretStorage: {
			getSecret(id: string): string | null {
				secretReads.push(id);
				return id in secrets ? secrets[id] : null;
			},
		},
	} as unknown as App;
	const env: EngineEnv = { app, settings: () => settings, device: store, platform: opts.platform ?? MAC };
	const calls: Call[] = [];
	let answer: Answer = opts.answer ?? ((_req, body) => audio(mp3(Math.max(0.5, String(body.input).length / 15))));
	const sinks: FakeSink[] = [];
	const makeSink: SinkFactory = (kind, events) => {
		const s = new FakeSink(kind, events);
		sinks.push(s);
		return s;
	};
	const clock = new FakeClock();
	const engine = new HttpEngine(env, (req) => {
		const body = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
		calls.push({ req, body });
		try {
			return Promise.resolve(answer(req, body, calls.length));
		} catch (e) {
			return Promise.reject(e instanceof Error ? e : new Error("failed"));
		}
	}, makeSink, () => opts.stream === true, clock);
	return {
		engine, calls, sinks, clock, device, settings, secretReads,
		setAnswer: (a) => { answer = a; },
		sink: () => sinks[sinks.length - 1],
	};
}

async function flush(): Promise<void> {
	for (let i = 0; i < 30; i++) await new Promise<void>((r) => setImmediate(r));
}

/** Records callbacks and, like the controller, speaks the next chunk at each onEnd. */
class Driver {
	log: string[] = [];
	errors: TtsError[] = [];
	token = 0;
	index = 0;
	auto = true;
	rate = 1;
	constructor(readonly w: World, readonly chunks: SpeechChunk[]) {}
	readonly cb: SpeakCallbacks = {
		onStart: (t) => this.log.push(`start:${t}`),
		onWord: (t, s, e) => this.log.push(`word:${t}:${s}-${e}`),
		onEnd: (t) => {
			this.log.push(`end:${t}`);
			if (this.auto && t === this.token && this.index + 1 < this.chunks.length) this.speak(this.index + 1);
		},
		onStalled: (t, waiting) => this.log.push(`stalled:${t}:${waiting}`),
		onPaused: (t, cause) => this.log.push(`paused:${t}:${cause}`),
		onResumed: (t) => this.log.push(`resumed:${t}`),
		onError: (t, err) => {
			this.log.push(`error:${t}:${err.kind}`);
			this.errors.push(err);
		},
	};
	speak(index: number, fromChar = 0, prefetch = true): number {
		this.index = index;
		const token = ++this.token;
		this.w.engine.speak({ chunk: this.chunks[index], fromChar, rate: this.rate, volume: 0, token }, this.cb);
		if (prefetch && this.token === token) this.w.engine.prefetch(this.chunks.slice(index + 1, index + 3));
		return token;
	}
	kinds(): string[] {
		return this.log.map((l) => l.split(":")[0]);
	}
}

const CHUNKS = [chunk(0, T0), chunk(1, T1), chunk(2, T2), chunk(3, T3)];

function heygen(pcmRate: number | null): ModelInfo {
	return {
		id: "heygen/heygen-voice-1-turbo",
		name: "HeyGen: Voice 1 Turbo",
		formats: ["pcm"],
		pcmRate,
		wordTimestamps: false,
		maxChars: 10000,
		voiceRule: "required",
		voices: [{ id: "v1", name: "V1", lang: "en" }],
		bracketTags: true,
		pricing: { hourlyUsd: 0.24, free: false },
		expires: null,
	};
}

/* ── 1. Requests: body, headers and keys ──────────────────────────────────── */

test("OpenRouter with word timestamps: body, headers and the key", async () => {
	const w = world({ answer: () => json({ audio: toBase64(mp3(1.5)), media_type: "audio/mpeg", words: [] }) });
	const d = new Driver(w, CHUNKS);
	d.speak(0, 0, false);
	await flush();
	assert.equal(w.calls.length, 1);
	const { req, body } = w.calls[0];
	assert.equal(req.url, "https://openrouter.ai/api/v1/audio/speech");
	assert.equal(req.method, "POST");
	assert.deepEqual(Object.keys(body), ["model", "input", "voice", "response_format", "timestamp_granularities"]);
	assert.equal(body.model, "hexgrad/kokoro-82m");
	assert.equal(body.input, T0);
	assert.equal(body.voice, "af_heart");
	assert.equal(body.response_format, "mp3");
	assert.deepEqual(body.timestamp_granularities, ["word"]);
	assert.deepEqual(req.headers, { Authorization: `Bearer ${KEY_VALUE}` });
	assert.equal(req.timeoutMs, 20000 + 30 * T0.length);
	assert.deepEqual(w.secretReads, ["or-key"]);
});

test("OpenRouter without word timestamps: no granularities, brackets swapped", async () => {
	const w = world({ settings: { openrouterModel: "fish-audio/s3-pro" } });
	const d = new Driver(w, [chunk(0, "He said [sic] it twice.")]);
	d.speak(0, 0, false);
	await flush();
	const body = w.calls[0].body;
	assert.deepEqual(Object.keys(body), ["model", "input", "response_format"]);
	assert.equal(body.input, "He said (sic) it twice.");
	assert.equal(w.engine.caps().wordEvents, "estimated");
});

test("Kokoro-FastAPI posts to the caption address with timestamps", async () => {
	const w = world({
		device: { source: "local" },
		local: { preset: "kokoro", endpoint: "http://127.0.0.1:8880/v1", model: "kokoro", apiKeyId: "" },
		answer: () => json({ audio: toBase64(mp3(1.5)), audio_format: "audio/mpeg", timestamps: [] }),
	});
	new Driver(w, CHUNKS).speak(0, 0, false);
	await flush();
	const { req, body } = w.calls[0];
	assert.equal(req.url, "http://127.0.0.1:8880/dev/captioned_speech");
	assert.deepEqual(Object.keys(body), ["model", "input", "voice", "response_format", "stream", "lang_code", "return_timestamps"]);
	assert.equal(body.stream, false);
	assert.equal(body.lang_code, "a");
	assert.equal(body.return_timestamps, true);
	assert.deepEqual(req.headers, {});
	assert.equal(req.timeoutMs, 60000, "first request to a local server");
	assert.equal(w.engine.caps().wordEvents, "exact");
});

test("Kokoro caption 404 falls back to the speech address once and remembers it", async () => {
	const w = world({
		device: { source: "local" },
		local: { preset: "kokoro", endpoint: "http://127.0.0.1:8880/v1", model: "kokoro" },
		answer: (req) => (req.url.endsWith("/dev/captioned_speech") ? json({ detail: "Not Found" }, 404) : audio(mp3(1.5))),
	});
	const d = new Driver(w, CHUNKS);
	d.speak(0);
	await flush();
	assert.deepEqual(w.calls.map((c) => c.req.url.replace("http://127.0.0.1:8880", "")), ["/dev/captioned_speech", "/v1/audio/speech", "/v1/audio/speech", "/v1/audio/speech"]);
	assert.equal(w.calls[1].body.return_timestamps, undefined);
	assert.equal(w.calls[1].body.stream, false);
	assert.equal(w.calls[2].req.timeoutMs, 20000 + 30 * T1.length, "later requests use the normal timeout");
	assert.equal(w.engine.caps().wordEvents, "estimated");
	assert.equal(d.errors.length, 0);
});

test("Ollama: wav, no voice, no timestamps", async () => {
	const w = world({
		device: { source: "local" },
		local: { preset: "ollama", endpoint: "http://localhost:11434/v1", model: "phonon" },
		answer: () => audio(placeholderWav(1), "audio/wav"),
	});
	new Driver(w, CHUNKS).speak(0, 0, false);
	await flush();
	const { req, body } = w.calls[0];
	assert.equal(req.url, "http://localhost:11434/v1/audio/speech");
	assert.deepEqual(body, { model: "phonon", input: T0, response_format: "wav" });
	assert.equal(w.sink().kind, "swap");
});

for (const format of ["mp3", "wav", "pcm"] as const) {
	test(`Custom server with ${format}`, async () => {
		const w = world({
			device: { source: "local" },
			local: { preset: "custom", endpoint: "http://127.0.0.1:8899/v1/", model: "m", format, voices: { en: "alto" } },
			stream: true,
			answer: () => (format === "mp3" ? audio(mp3(1)) : format === "wav" ? audio(wav(1), "audio/wav") : audio(new ArrayBuffer(48000), "audio/pcm")),
		});
		new Driver(w, CHUNKS).speak(0, 0, false);
		await flush();
		const { req, body } = w.calls[0];
		assert.equal(req.url, "http://127.0.0.1:8899/v1/audio/speech");
		assert.deepEqual(body, { model: "m", input: T0, voice: "alto", response_format: format });
		assert.equal(w.sink().kind, format === "mp3" ? "stream" : "swap");
		assert.equal(w.sink().clips[0].format, format === "mp3" ? "mp3" : "wav");
		if (format === "pcm") assert.ok(Math.abs((parseWav(w.sink().clips[0].bytes)?.duration ?? 0) - 1) < 0.001, "24 kHz by default");
	});
}

test("forbidden fields are never sent, even from profile extras", async () => {
	for (const model of ["hexgrad/kokoro-82m", "fish-audio/s3-pro"]) {
		const w = world({ settings: { openrouterModel: model } });
		new Driver(w, CHUNKS).speak(0, 0, false);
		await flush();
		const body = w.calls[0].body;
		for (const k of ["speed", "instructions", "output_delivery", "stream_format", "user", "session_id", "provider"]) assert.ok(!(k in body), k);
		const names = Object.keys(w.calls[0].req.headers ?? {}).map((h) => h.toLowerCase());
		for (const h of names) assert.ok(h === "authorization", h);
	}
});

test("key rules: no key id sends no header, a missing secret is a setup error, plain http never gets a key", async () => {
	const local = world({ device: { source: "local" }, local: { preset: "custom", endpoint: "http://192.168.1.5:8000/v1", model: "m", apiKeyId: "" } });
	new Driver(local, CHUNKS).speak(0, 0, false);
	await flush();
	assert.deepEqual(local.calls[0].req.headers, {});
	assert.deepEqual(local.secretReads, []);

	const withKey = world({ device: { source: "local" }, local: { preset: "custom", endpoint: "http://192.168.1.5:8000/v1", model: "m", apiKeyId: "local-key" } });
	new Driver(withKey, CHUNKS).speak(0, 0, false);
	await flush();
	assert.deepEqual(withKey.calls[0].req.headers, { Authorization: `Bearer ${KEY_VALUE}` });
	assert.deepEqual(withKey.secretReads, ["local-key"], "the OpenRouter key is never read for a local server");

	const missing = world({ secrets: { "or-key": null } });
	const d = new Driver(missing, CHUNKS);
	d.speak(0, 0, false);
	await flush();
	assert.equal(missing.calls.length, 0);
	assert.deepEqual(d.log.filter((l) => !l.startsWith("stalled:")), ["error:1:setup"]);
	assert.equal(d.errors[0].message, "To use this voice, add an OpenRouter API key in Read aloud settings.");

	const publicHttp = world({ device: { source: "local" }, local: { preset: "custom", endpoint: "http://speech.example.com/v1", model: "m", apiKeyId: "local-key" } });
	const d2 = new Driver(publicHttp, CHUNKS);
	d2.speak(0, 0, false);
	assert.equal(d2.log.length, 0, "a setup error is never reported inside speak()");
	await flush();
	assert.equal(publicHttp.calls.length, 0);
	assert.deepEqual(publicHttp.secretReads, []);
	assert.deepEqual(d2.log.filter((l) => !l.startsWith("stalled:")), ["error:1:setup"]);
});

/* ── 2. Response shapes ───────────────────────────────────────────────────── */

async function oneClip(w: World): Promise<{ d: Driver; clip: SinkClip | undefined }> {
	const d = new Driver(w, CHUNKS);
	d.speak(0, 0, false);
	await flush();
	return { d, clip: w.sinks.length ? w.sink().clips[0] : undefined };
}

test("binary mp3 with a wrong content type is sniffed", async () => {
	const w = world({ answer: () => audio(mp3(1), "application/octet-stream") });
	const { clip, d } = await oneClip(w);
	assert.equal(clip?.format, "mp3");
	assert.equal(d.errors.length, 0);
});

test("wav with placeholder sizes is repaired", async () => {
	const w = world({ device: { source: "local" }, local: { preset: "ollama", endpoint: "http://localhost:11434/v1", model: "phonon" }, answer: () => audio(placeholderWav(1), "audio/wav") });
	const { clip } = await oneClip(w);
	assert.ok(clip);
	const view = new DataView(clip.bytes);
	assert.equal(view.getUint32(4, true), clip.bytes.byteLength - 8);
	assert.equal(view.getUint32(40, true), clip.bytes.byteLength - 44);
});

test("pcm: rate from the content type, else the profile, else an error", async () => {
	const custom = { device: { source: "local" as const }, local: { preset: "custom" as const, endpoint: "http://127.0.0.1:8899/v1", model: "m", format: "pcm" as const } };
	const w1 = world({ ...custom, answer: () => audio(new ArrayBuffer(32000), "audio/pcm;rate=16000") });
	const c1 = (await oneClip(w1)).clip;
	assert.equal(parseWav(c1?.bytes ?? new ArrayBuffer(0))?.rate, 16000);
	const w2 = world({ ...custom, answer: () => audio(new ArrayBuffer(48000), "application/octet-stream") });
	assert.equal(parseWav((await oneClip(w2)).clip?.bytes ?? new ArrayBuffer(0))?.rate, 24000);

	const w3 = world({ settings: { openrouterModel: "heygen/heygen-voice-1-turbo" }, models: [heygen(null)], answer: () => audio(new ArrayBuffer(48000), "application/octet-stream") });
	const r3 = await oneClip(w3);
	assert.equal(w3.calls[0].body.response_format, "pcm");
	assert.equal(w3.calls[0].body.input, T0);
	assert.equal(r3.d.errors[0].kind, "request");
	assert.match(r3.d.errors[0].message, /no sample rate/);
	assert.equal(w3.calls.length, 1);

	const w4 = world({ settings: { openrouterModel: "heygen/heygen-voice-1-turbo" }, models: [heygen(44100)], answer: () => audio(new ArrayBuffer(88200), "application/octet-stream") });
	assert.equal(parseWav((await oneClip(w4)).clip?.bytes ?? new ArrayBuffer(0))?.rate, 44100);
});

test("JSON with audio and words gives exact word times", async () => {
	const words = [
		{ text: "Hello", start: 0, end: 0.3 }, { text: "brave", start: 0.35, end: 0.6 },
		{ text: "new", start: 0.65, end: 0.8 }, { text: "world.", start: 0.85, end: 1.2 },
	];
	const w = world({ answer: () => json({ audio: toBase64(mp3(1.3)), media_type: "audio/mpeg", words }) });
	const d = new Driver(w, CHUNKS);
	d.speak(0, 0, false);
	await flush();
	const s = w.sink();
	s.pos = { clipId: CHUNKS[0].id, time: 0.4 };
	s.events.onTick();
	s.pos = { clipId: CHUNKS[0].id, time: 0.9 };
	s.events.onTick();
	assert.deepEqual(d.log, ["stalled:1:true", "stalled:1:false", "start:1", "word:1:6-11", "word:1:16-21"]);
	assert.equal(w.engine.caps().wordEvents, "exact");
});

test("Kokoro JSON with timestamps", async () => {
	const w = world({
		device: { source: "local" },
		local: { preset: "kokoro", endpoint: "http://127.0.0.1:8880/v1", model: "kokoro" },
		answer: () => json({ audio: toBase64(mp3(1.3)), audio_format: "audio/mpeg", timestamps: [{ word: "Hello", start_time: 0, end_time: 0.3 }, { word: "brave", start_time: 0.4, end_time: 0.7 }] }),
	});
	const d = new Driver(w, CHUNKS);
	d.speak(0, 0, false);
	await flush();
	w.sink().pos = { clipId: CHUNKS[0].id, time: 0.45 };
	w.sink().events.onTick();
	assert.deepEqual(d.log, ["stalled:1:true", "stalled:1:false", "start:1", "word:1:6-11"]);
});

test("JSON error with status 200 is an error, by its code", async () => {
	const w = world({ answer: () => json({ error: { code: 402, message: "Insufficient credits" } }) });
	const { d } = await oneClip(w);
	assert.equal(d.errors[0].kind, "credit");
	assert.equal(d.errors[0].status, 402);
	assert.match(d.errors[0].message, /Insufficient credits/);
	assert.equal(w.calls.length, 1);

	const w2 = world({ answer: (_r, _b, n) => (n === 1 ? json({ error: { message: "Provider failed" } }) : audio(mp3(1))) });
	const d2 = new Driver(w2, CHUNKS);
	d2.speak(0, 0, false);
	await flush();
	assert.equal(w2.calls.length, 1);
	w2.clock.advance(1000);
	await flush();
	assert.equal(w2.calls.length, 2, "no code: a server error, retried once");
	assert.equal(d2.errors.length, 0);
});

test("JSON with a url and no audio is an error", async () => {
	const w = world({ answer: () => json({ url: "https://example.com/a.mp3" }) });
	const { d } = await oneClip(w);
	assert.equal(d.errors[0].kind, "request");
	assert.equal(w.calls.length, 1);
	assert.ok(!d.errors[0].message.includes("example.com"));
});

test("an empty body is retried once, then reported", async () => {
	const w = world({ answer: () => ({ status: 200, headers: {}, bytes: new ArrayBuffer(0) }) });
	const { d } = await oneClip(w);
	assert.equal(w.calls.length, 2);
	assert.equal(d.errors[0].kind, "server");
	assert.equal(d.errors[0].message, "The speech server sent incomplete audio.");
});

test("truncated audio: the duration floor retries once", async () => {
	const long = [chunk(9, LONG)];
	const w = world({ answer: (_r, _b, n) => audio(mp3(n === 1 ? 0.5 : 3)) });
	const d = new Driver(w, long);
	d.speak(0, 0, false);
	await flush();
	assert.equal(w.calls.length, 2);
	assert.equal(d.errors.length, 0);
	assert.equal(w.sink().clips.length, 1);

	const always = world({ answer: () => audio(mp3(0.5)) });
	const d2 = new Driver(always, long);
	d2.speak(0, 0, false);
	await flush();
	assert.equal(always.calls.length, 2);
	assert.equal(d2.errors[0].kind, "server");
	assert.equal(always.sink().clips.length, 0, "nothing reaches the sink");
});

/* ── 3. Status codes and retries ──────────────────────────────────────────── */

const NO_RETRY: Array<[number, string]> = [[400, "request"], [401, "auth"], [402, "credit"], [403, "blocked"], [408, "timeout"], [413, "request"], [422, "request"]];

for (const [status, kind] of NO_RETRY) {
	test(`status ${status} is ${kind}, with no retry`, async () => {
		const w = world({ settings: { openrouterModel: "fish-audio/s3-pro" }, answer: () => json({ error: { message: "Nope" } }, status) });
		const { d } = await oneClip(w);
		w.clock.advance(15000);
		await flush();
		assert.equal(w.calls.length, 1);
		assert.equal(d.errors[0].kind, kind);
		assert.equal(d.errors[0].status, status);
		assert.match(d.errors[0].message, /Nope$/);
		assert.deepEqual(w.sink().actions().slice(-2), ["pause", "reset"], "the sink is paused before the final error");
	});
}

for (const status of [500, 502, 504]) {
	test(`status ${status} is retried once after 1 s`, async () => {
		const w = world({ answer: (_r, _b, n) => (n === 1 ? json({ error: { message: "Oops" } }, status) : audio(mp3(1))) });
		const d = new Driver(w, CHUNKS);
		d.speak(0, 0, false);
		await flush();
		w.clock.advance(999);
		await flush();
		assert.equal(w.calls.length, 1);
		w.clock.advance(1);
		await flush();
		assert.equal(w.calls.length, 2);
		assert.equal(d.errors.length, 0);

		const twice = world({ answer: () => json({ error: { message: "Oops" } }, status) });
		const d2 = new Driver(twice, CHUNKS);
		d2.speak(0, 0, false);
		await flush();
		twice.clock.advance(1000);
		await flush();
		assert.equal(twice.calls.length, 2);
		assert.equal(d2.errors[0].kind, "server");
	});
}

test("429 waits for Retry-After (at most 10 s), then retries once", async () => {
	const w = world({ answer: (_r, _b, n) => (n === 1 ? json({ error: { message: "Slow down" } }, 429, { "Retry-After": "3" }) : audio(mp3(1))) });
	const d = new Driver(w, CHUNKS);
	d.speak(0, 0, false);
	await flush();
	assert.deepEqual(d.log, ["stalled:1:true"]);
	w.clock.advance(2999);
	await flush();
	assert.equal(w.calls.length, 1);
	w.clock.advance(1);
	await flush();
	assert.equal(w.calls.length, 2);
	assert.equal(d.errors.length, 0);
	assert.deepEqual(d.log, ["stalled:1:true", "stalled:1:false"]);

	const capped = world({ answer: () => json({ error: { message: "Slow down" } }, 429, { "retry-after": "120" }) });
	const d2 = new Driver(capped, CHUNKS);
	d2.speak(0, 0, false);
	await flush();
	capped.clock.advance(10000);
	await flush();
	assert.equal(capped.calls.length, 2);
	assert.equal(d2.errors[0].kind, "rate");
});

test("429 for a daily or free limit is not retried", async () => {
	const w = world({ answer: () => json({ error: { message: "Rate limit exceeded: free-models-per-day" } }, 429, { "Retry-After": "1" }) });
	const { d } = await oneClip(w);
	w.clock.advance(5000);
	await flush();
	assert.equal(w.calls.length, 1);
	assert.equal(d.errors[0].kind, "rate");
	assert.match(d.errors[0].message, /^The free daily limit/);
});

test("404 with timestamps: retry once without, then estimated timing for that model", async () => {
	const w = world({ answer: (_r, body) => (body.timestamp_granularities ? json({ error: { message: "No endpoint" } }, 404) : audio(mp3(1.5))) });
	assert.equal(w.engine.caps().wordEvents, "exact");
	const d = new Driver(w, CHUNKS);
	d.speak(0);
	await flush();
	assert.equal(w.calls.length, 4);
	assert.ok(w.calls[0].body.timestamp_granularities);
	for (const c of w.calls.slice(1)) assert.equal(c.body.timestamp_granularities, undefined);
	assert.equal(d.errors.length, 0);
	assert.equal(w.engine.caps().wordEvents, "estimated");
	assert.deepEqual(w.engine.policy(), { maxChars: 1000, mergeUpTo: 400 });
	assert.equal(w.engine.hasAudio(CHUNKS[0].id), true);
});

test("404 without timestamps is a capability error", async () => {
	const w = world({ settings: { openrouterModel: "fish-audio/s3-pro" }, answer: () => json({ error: { message: "Model not found" } }, 404) });
	const { d } = await oneClip(w);
	assert.equal(w.calls.length, 1);
	assert.equal(d.errors[0].kind, "capability");
});

test("503 with timestamps retries once without; without timestamps it is a routing error", async () => {
	const w = world({ answer: (_r, body) => (body.timestamp_granularities ? json({ error: { message: "No provider" } }, 503) : audio(mp3(1.5))) });
	const d = new Driver(w, CHUNKS);
	d.speak(0, 0, false);
	await flush();
	assert.equal(w.calls.length, 2);
	assert.equal(d.errors.length, 0);
	// NET-3: the model is asked without timestamps for a while, and the timing is no longer called exact.
	assert.equal(w.engine.caps().wordEvents, "estimated", "a 503 turns timestamps off for a while");
	// RL-4: the chunk policy does not change with the window, so fetched clips are not re-chunked away.
	assert.equal(w.engine.policy().mergeUpTo, 700);
	assert.equal(w.engine.hasAudio(CHUNKS[0].id), true);
	d.speak(1, 0, false);
	await flush();
	assert.equal(w.calls.length, 3, "one request for the next chunk, not two");
	assert.equal(w.calls[2].body.timestamp_granularities, undefined);
	w.clock.advance(5 * 60 * 1000);
	assert.equal(w.engine.caps().wordEvents, "exact", "tried again after five minutes");
	assert.equal(w.engine.policy().mergeUpTo, 700);

	const plain = world({ settings: { openrouterModel: "fish-audio/s3-pro" }, answer: () => json({ error: { message: "No provider" } }, 503) });
	const r = await oneClip(plain);
	assert.equal(plain.calls.length, 1);
	assert.equal(r.d.errors[0].kind, "routing");
});

test("timeout and network failure", async () => {
	const w = world({
		answer: () => {
			const e = new Error("late");
			e.name = "TimeoutError";
			throw e;
		},
	});
	const { d } = await oneClip(w);
	assert.equal(d.errors[0].kind, "timeout");
	assert.equal(w.calls.length, 1);
	const n = world({ answer: () => { throw new Error("ECONNREFUSED"); } });
	const r = await oneClip(n);
	assert.equal(r.d.errors[0].kind, "network");
	assert.ok(!r.d.errors[0].message.includes("ECONNREFUSED"));
});

/* ── 4. speak() cases, prefetch, cache ────────────────────────────────────── */

test("case 3, a jump: reset, append, seek to fromChar, rate, volume, play", async () => {
	const w = world();
	const d = new Driver(w, CHUNKS);
	d.rate = 1.5;
	d.speak(2, 8, false);
	await flush();
	const s = w.sink();
	assert.deepEqual(s.actions(), ["prime", "append:" + CHUNKS[2].id, `seek:${CHUNKS[2].id}:${s.calls.find((c) => c.startsWith("seek:"))?.split(":").pop() ?? ""}`, "play"]);
	const seek = s.calls.find((c) => c.startsWith("seek:")) ?? "";
	assert.ok(parseFloat(seek.split(":").pop() ?? "0") > 0);
	assert.ok(s.calls.lastIndexOf("rate:1.5") > s.calls.indexOf(seek));
	assert.ok(s.calls.lastIndexOf("volume:0") < s.calls.lastIndexOf("play"));
	// The first word reported is the one at fromChar.
	s.events.onTick();
	assert.deepEqual(d.log, ["stalled:1:true", "stalled:1:false", "start:1", "word:1:8-11"]);

	// A second jump on the same sink resets it without pausing.
	d.speak(0, 0, false);
	await flush();
	assert.ok(s.actions().includes("reset"));
	assert.ok(!s.actions().includes("pause"));
});

test("three chunks in sequence: case 1 binds with no gap and no sink call", async () => {
	const w = world({ stream: true });
	const d = new Driver(w, CHUNKS.slice(0, 3));
	d.speak(0);
	await flush();
	const s = w.sink();
	assert.equal(s.kind, "stream");
	assert.deepEqual(s.actions(), ["prime", `append:${CHUNKS[0].id}`, "play", `append:${CHUNKS[1].id}`, `append:${CHUNKS[2].id}`]);
	assert.deepEqual(w.calls.map((c) => c.body.input), [T0, T1, T2]);
	const before = s.actions().length;
	for (let i = 0; i < 3; i++) {
		s.pos = { clipId: CHUNKS[i].id, time: 0.05 };
		s.events.onTick();
		s.pos = { clipId: CHUNKS[i].id, time: 0.9 };
		s.events.onTick();
		if (i < 2) s.pos = { clipId: CHUNKS[i + 1].id, time: 0 };
		else s.pos = null;
		s.events.onClipEnd(CHUNKS[i].id);
	}
	const order = d.log.filter((l) => !l.startsWith("word:"));
	assert.deepEqual(order, ["stalled:1:true", "stalled:1:false", "start:1", "end:1", "start:2", "end:2", "start:3", "end:3"]);
	assert.ok(d.log.filter((l) => l.startsWith("word:1:")).length >= 2);
	assert.ok(d.log.filter((l) => l.startsWith("word:2:")).length >= 2);
	const later = s.actions().slice(before);
	assert.deepEqual(later.filter((c) => !c.startsWith("trim:")), [], "no reset, append or play while continuing");
	assert.deepEqual(w.calls.length, 3);
});

test("case 0: the controller was late and the clip already ended", async () => {
	const w = world();
	const d = new Driver(w, CHUNKS);
	d.auto = false;
	d.speak(0);
	await flush();
	const s = w.sink();
	s.pos = { clipId: CHUNKS[1].id, time: 0 };
	s.events.onClipEnd(CHUNKS[0].id);
	s.events.onTick();
	s.pos = null;
	s.events.onClipEnd(CHUNKS[1].id);
	const before = s.actions().length;
	d.speak(1, 0, false);
	assert.deepEqual(d.log.slice(-2), ["start:2", "end:2"]);
	assert.equal(s.actions().length, before, "no sink call");
});

test("case 2: sequential but not yet loaded: stall, append without reset", async () => {
	const pending = deferred();
	const w = world({ answer: (_r, body) => (body.input === T1 ? pending.promise : audio(mp3(1))) });
	const d = new Driver(w, CHUNKS.slice(0, 2));
	d.speak(0);
	await flush();
	const s = w.sink();
	s.pos = null;
	s.events.onClipEnd(CHUNKS[0].id);
	await flush();
	assert.deepEqual(d.log.slice(-2), ["end:1", "stalled:2:true"]);
	const before = s.actions().length;
	pending.resolve(audio(mp3(1)));
	await flush();
	assert.deepEqual(s.actions().slice(before).filter((c) => !c.startsWith("trim:")), [`append:${CHUNKS[1].id}`]);
	assert.equal(d.log[d.log.length - 1], "stalled:2:false");
	s.pos = { clipId: CHUNKS[1].id, time: 0.1 };
	s.events.onTick();
	assert.equal(d.log[d.log.length - 2], "start:2");
});

test("prefetch: in order, one request at a time, at most 2 clips appended ahead", async () => {
	const waits: Deferred[] = [];
	const w = world({ answer: () => { const p = deferred(); waits.push(p); return p.promise; } });
	const d = new Driver(w, CHUNKS);
	d.speak(0, 0, false);
	w.engine.prefetch(CHUNKS.slice(1, 4));
	await flush();
	assert.equal(w.calls.length, 1);
	waits[0].resolve(audio(mp3(1)));
	await flush();
	assert.deepEqual(w.calls.map((c) => c.body.input), [T0, T1]);
	waits[1].resolve(audio(mp3(1)));
	await flush();
	assert.deepEqual(w.calls.map((c) => c.body.input), [T0, T1, T2]);
	waits[2].resolve(audio(mp3(1)));
	await flush();
	waits[3].resolve(audio(mp3(1)));
	await flush();
	const s = w.sink();
	assert.deepEqual(s.clips.map((c) => c.id), [CHUNKS[0].id, CHUNKS[1].id, CHUNKS[2].id], "the fourth waits");
	assert.equal(w.engine.hasAudio(CHUNKS[3].id), true);
	s.pos = { clipId: CHUNKS[1].id, time: 0 };
	s.events.onClipEnd(CHUNKS[0].id);
	await flush();
	assert.deepEqual(s.clips.map((c) => c.id), CHUNKS.map((c) => c.id));
});

test("cache hits and hasAudio", async () => {
	const w = world();
	const d = new Driver(w, CHUNKS);
	assert.equal(w.engine.hasAudio(CHUNKS[0].id), false, "an unknown chunk");
	d.speak(0, 0, false);
	await flush();
	assert.equal(w.engine.hasAudio(CHUNKS[0].id), true);
	w.engine.stop();
	d.speak(0, 0, false);
	await flush();
	assert.equal(w.calls.length, 1, "served from the cache");
	assert.ok(!d.log.includes("stalled:2:true"), "no stall for a cached clip");
	w.settings.openrouterVoices = { en: "bf_emma" };
	assert.equal(w.engine.hasAudio(CHUNKS[0].id), false, "another voice is another clip");
});

test("the cache keeps 12 clips on desktop and 6 on phones, and drops the bytes", async () => {
	for (const [platform, limit] of [[MAC, 12], [IPHONE, 6]] as const) {
		const w = world({ platform });
		const many = Array.from({ length: 14 }, (_, i) => chunk(i, `Sentence number ${i} is here.`));
		const d = new Driver(w, many);
		const cache = (w.engine as unknown as { cache: Map<string, { bytes: ArrayBuffer }> }).cache;
		d.speak(0, 0, false);
		await flush();
		const first = cache.values().next().value;
		assert.ok(first && first.bytes.byteLength > 0);
		for (let i = 1; i < many.length; i++) {
			d.speak(i, 0, false);
			await flush();
		}
		const has = many.map((c) => w.engine.hasAudio(c.id));
		assert.equal(has.filter(Boolean).length, limit);
		assert.deepEqual(has.slice(-limit), Array(limit).fill(true));
		assert.equal(cache.size, limit);
		assert.equal(first?.bytes.byteLength, 0, "bytes of a clip that left the cache are dropped");
	}
});

/* ── 5. Words ─────────────────────────────────────────────────────────────── */

test("estimated words for a model without timestamps", async () => {
	const w = world({ settings: { openrouterModel: "fish-audio/s3-pro" } });
	const d = new Driver(w, CHUNKS);
	d.speak(0, 0, false);
	await flush();
	const s = w.sink();
	for (const t of [0.01, 0.4, 0.8, 1.2]) {
		s.pos = { clipId: CHUNKS[0].id, time: t };
		s.events.onTick();
	}
	const words = d.log.filter((l) => l.startsWith("word:"));
	assert.ok(words.length >= 3);
	assert.equal(words[0], "word:1:0-5");
});

/* ── 6. Pause, stop, hush ─────────────────────────────────────────────────── */

test("pause and resume in place", async () => {
	const w = world();
	const d = new Driver(w, CHUNKS);
	assert.equal(w.engine.pause(), null, "nothing queued");
	d.speak(0, 0, false);
	await flush();
	const s = w.sink();
	s.pos = { clipId: CHUNKS[0].id, time: 0.1 };
	s.events.onTick();
	s.pos = { clipId: CHUNKS[0].id, time: 0.5 };
	s.events.onTick();
	const lastWord = d.log[d.log.length - 1].split(":")[2].split("-")[0];
	const point = w.engine.pause();
	assert.deepEqual(point, { char: Number(lastWord), resumable: true });
	assert.equal(s.actions()[s.actions().length - 1], "pause");
	assert.equal(w.engine.resume(), true);
	assert.equal(s.actions()[s.actions().length - 1], "play");
});

test("pause while the first clip loads abandons the jump", async () => {
	const pending = deferred();
	const w = world({ answer: () => pending.promise });
	const d = new Driver(w, CHUNKS);
	d.speak(1, 4, false);
	assert.deepEqual(w.engine.pause(), { char: 4, resumable: false });
	pending.resolve(audio(mp3(1)));
	await flush();
	assert.equal(w.sink().clips.length, 0);
	assert.equal(d.log.length, 0);
	assert.equal(w.engine.hasAudio(CHUNKS[1].id), true, "the late answer is cached");
});

test("stop() during a request: no later callback, no append, no new request", async () => {
	const pending = deferred();
	const w = world({ answer: () => pending.promise });
	const d = new Driver(w, CHUNKS);
	d.speak(0);
	w.engine.stop();
	const s = w.sink();
	assert.deepEqual(s.actions().slice(-2), ["pause", "reset"]);
	pending.resolve(audio(mp3(1)));
	await flush();
	w.clock.advance(5000);
	await flush();
	assert.equal(s.clips.length, 0);
	assert.equal(d.log.length, 0);
	assert.equal(w.calls.length, 1);
	w.engine.prefetch(CHUNKS.slice(1));
	await flush();
	assert.equal(w.calls.length, 1, "prefetch after stop() requests nothing");
});

test("a newer speak() during a request: the older token gets nothing", async () => {
	const pending = deferred();
	const w = world({ answer: (_r, body) => (body.input === T0 ? pending.promise : audio(mp3(1))) });
	const d = new Driver(w, CHUNKS);
	d.speak(0, 0, false);
	d.speak(3, 0, false);
	await flush();
	pending.resolve(audio(mp3(1)));
	await flush();
	assert.deepEqual(w.sink().clips.map((c) => c.id), [CHUNKS[3].id]);
	assert.ok(d.log.every((l) => l.split(":")[1] === "2"));
	assert.equal(w.engine.hasAudio(CHUNKS[0].id), true);
});

test("a retry is abandoned by stop()", async () => {
	const w = world({ answer: () => json({ error: { message: "Oops" } }, 500) });
	const d = new Driver(w, CHUNKS);
	d.speak(0, 0, false);
	await flush();
	w.engine.stop();
	w.clock.advance(2000);
	await flush();
	assert.equal(w.calls.length, 1);
	assert.deepEqual(d.log.filter((l) => !l.startsWith("stalled")), []);
});

test("hush() then speak(): reset, never paused", async () => {
	const w = world();
	const d = new Driver(w, CHUNKS);
	d.speak(0, 0, false);
	await flush();
	const s = w.sink();
	w.engine.hush();
	assert.equal(s.actions()[s.actions().length - 1], "reset");
	d.speak(2, 0, false);
	await flush();
	w.clock.advance(30000);
	assert.ok(!s.actions().includes("pause"));
	assert.equal(s.actions()[s.actions().length - 1], "play");
	assert.ok(d.log.every((l) => l.split(":")[1] !== "1" || l.startsWith("stalled")));
});

test("hush() with no speak() for 20 s pauses the sink", async () => {
	const w = world();
	const d = new Driver(w, CHUNKS);
	d.speak(0, 0, false);
	await flush();
	w.engine.hush();
	w.clock.advance(19999);
	assert.ok(!w.sink().actions().includes("pause"));
	w.clock.advance(1);
	assert.equal(w.sink().actions()[w.sink().actions().length - 1], "pause");
});

/* ── 7. Sink events, fallback, not allowed ────────────────────────────────── */

test("external pause and play, waiting", async () => {
	const w = world();
	const d = new Driver(w, CHUNKS);
	d.speak(0, 0, false);
	await flush();
	const s = w.sink();
	s.events.onExternalPause();
	s.events.onExternalPlay();
	s.events.onWaiting(true);
	s.events.onWaiting(false);
	assert.deepEqual(d.log.slice(-4), ["paused:1:os", "resumed:1", "stalled:1:true", "stalled:1:false"]);
});

test("a failed stream recovers once on a swap sink, from the current word", async () => {
	const w = world({ stream: true });
	const d = new Driver(w, CHUNKS);
	d.speak(0);
	await flush();
	const stream = w.sink();
	assert.equal(stream.kind, "stream");
	stream.pos = { clipId: CHUNKS[0].id, time: 0.1 };
	stream.events.onTick();
	stream.pos = { clipId: CHUNKS[0].id, time: 0.6 };
	stream.events.onTick();
	const word = d.log[d.log.length - 1];
	const char = Number(word.split(":")[2].split("-")[0]);
	assert.ok(char > 0);
	stream.events.onError("failed", "stuck");
	await flush();
	assert.equal(w.sinks.length, 2);
	const swap = w.sink();
	assert.equal(swap.kind, "swap");
	assert.ok(stream.calls.includes("dispose"));
	assert.equal(swap.clips[0].id, CHUNKS[0].id);
	assert.ok(swap.actions().some((c) => c.startsWith(`seek:${CHUNKS[0].id}:`)));
	assert.ok(swap.actions().includes("play"));
	assert.equal(w.calls.length, 3, "the clips came from the cache");
	assert.equal(d.errors.length, 0);
	assert.ok(swap.clips.length >= 2, "prefetched clips follow on the swap sink");
	// Stream events after the switch are ignored.
	stream.events.onClipEnd(CHUNKS[0].id);
	assert.ok(!d.log.includes("end:1"));
	swap.events.onError("failed", "broken");
	assert.equal(d.log[d.log.length - 1], "error:1:engine");
	assert.equal(d.errors[0].message, "Server audio could not play.");
});

test("H2: one stream failure keeps the swap sink for that play only; the second keeps it for good", async () => {
	const w = world({ stream: true });
	const d = new Driver(w, CHUNKS);
	d.speak(0);
	await flush();
	w.sink().events.onError("failed", "stuck");
	await flush();
	assert.equal(w.sinks.length, 2);
	const swap = w.sink();
	assert.equal(swap.kind, "swap");
	// The rest of that play stays on the swap sink: the next chunk continues there.
	swap.pos = { clipId: CHUNKS[0].id, time: 0.1 };
	swap.events.onTick();
	swap.events.onClipEnd(CHUNKS[0].id);
	await flush();
	assert.equal(d.index, 1);
	assert.equal(w.sinks.length, 2, "no new sink inside the recovered play");
	assert.equal(d.errors.length, 0);

	// The next play (a start after a stop) tries the stream again, from prime() on.
	w.engine.stop();
	w.engine.prime();
	assert.equal(w.sink().kind, "stream");
	d.speak(0, 0, false);
	await flush();
	assert.equal(w.sink().kind, "stream");
	const stream2 = w.sink();
	assert.equal(stream2.clips[0].id, CHUNKS[0].id);

	// The second failure: recovered on a swap sink, and every later play stays there.
	stream2.events.onError("failed", "stuck again");
	await flush();
	assert.equal(w.sink().kind, "swap");
	assert.equal(d.errors.length, 0);
	const count = w.sinks.length;
	w.engine.stop();
	w.engine.prime();
	d.speak(1, 0, false);
	await flush();
	assert.equal(w.sink().kind, "swap");
	d.speak(2, 5, false);
	await flush();
	assert.equal(w.sink().kind, "swap");
	assert.equal(w.sinks.length, count, "no stream sink is made again");
});

test("RC3-LOGIC-2: a hushed jump inside a recovered play keeps the same swap element", async () => {
	const w = world({ stream: true });
	const d = new Driver(w, CHUNKS);
	d.speak(0);
	await flush();
	w.sink().events.onError("failed", "stuck");
	await flush();
	const swap = w.sink();
	assert.equal(swap.kind, "swap");
	// The controller's restartAt: hush(), then speak(), perhaps behind a locked screen.
	w.engine.hush();
	d.speak(2, 0, false);
	await flush();
	assert.equal(w.sinks.length, 2, "no new element outside a gesture");
	assert.equal(w.sink(), swap);
	assert.equal(swap.kind, "swap");
	assert.ok(!swap.calls.includes("dispose"));
	w.engine.hush();
	d.speak(1, 5, false);
	await flush();
	assert.equal(w.sink(), swap);
});

test("H2: a start after stop() following a recovered play gets the stream again", async () => {
	const w = world({ stream: true });
	const d = new Driver(w, CHUNKS);
	d.speak(0);
	await flush();
	w.sink().events.onError("failed", "stuck");
	await flush();
	assert.equal(w.sink().kind, "swap");
	w.engine.stop();
	d.speak(2, 5, false);
	await flush();
	assert.equal(w.sink().kind, "stream");
	// A swap sink failure inside a recovered play is final: one silent recovery only.
	w.sink().events.onError("failed", "stuck");
	await flush();
	const swap = w.sink();
	assert.equal(swap.kind, "swap");
	swap.events.onError("failed", "broken");
	assert.equal(d.log[d.log.length - 1], "error:2:engine");
});

test("NotAllowedError gives not-allowed and keeps the stream", async () => {
	const w = world({ stream: true });
	const d = new Driver(w, CHUNKS);
	const notAllowed = (): Promise<void> => {
		const e = new Error("gesture");
		e.name = "NotAllowedError";
		return Promise.reject(e);
	};
	w.engine.prime();
	w.sink().playResult = notAllowed;
	d.speak(0, 0, false);
	await flush();
	assert.equal(d.log[d.log.length - 1], "error:1:not-allowed");
	assert.equal(d.errors[0].message, "Audio is blocked until you press play.");
	w.sink().playResult = () => Promise.resolve();
	d.speak(0, 0, false);
	await flush();
	assert.equal(w.sinks.length, 1);
	assert.equal(w.sink().kind, "stream");
	w.sink().events.onError("not-allowed", "gesture");
	assert.equal(d.log[d.log.length - 1], "error:2:not-allowed");
	d.speak(1, 0, false);
	await flush();
	assert.equal(w.sink().kind, "stream", "not-allowed never marks the stream as failed");
});

/* ── 8. Rate, volume, caps, policy, estimates, labels, availability ───────── */

test("setRate, setVolume, caps and policy", async () => {
	const w = world();
	new Driver(w, CHUNKS).speak(0, 0, false);
	await flush();
	assert.equal(w.engine.setRate(2), "live");
	assert.equal(w.engine.setVolume(0), "live");
	assert.ok(w.sink().calls.includes("rate:2"));
	assert.equal(w.sink().calls[w.sink().calls.length - 1], "volume:0");
	assert.deepEqual(w.engine.caps(), { wordEvents: "exact", resumeInPlace: true, rate: { min: 0.5, max: 3 }, volume: true });
	assert.deepEqual(w.engine.policy(), { maxChars: 1000, mergeUpTo: 700 });
	const fish = world({ settings: { openrouterModel: "fish-audio/s3-pro" }, platform: IPHONE });
	assert.deepEqual(fish.engine.caps(), { wordEvents: "estimated", resumeInPlace: true, rate: { min: 0.5, max: 3 }, volume: false });
	assert.deepEqual(fish.engine.policy(), { maxChars: 1000, mergeUpTo: 400 });
});

test("estimateSeconds follows played clips", async () => {
	const w = world({ answer: () => audio(mp3(T0.length / 30)) });
	assert.equal(w.engine.estimateSeconds(30, 1), 2);
	const d = new Driver(w, CHUNKS);
	d.speak(0, 0, false);
	await flush();
	w.sink().pos = null;
	w.sink().events.onClipEnd(CHUNKS[0].id);
	const est = w.engine.estimateSeconds(60, 2);
	assert.ok(Math.abs(est - 1) < 0.05, String(est));
});

test("voiceLabel", () => {
	assert.equal(world().engine.voiceLabel("en"), "af_heart · Kokoro 82M");
	assert.equal(world().engine.voiceLabel("fr"), "ff_siwis · Kokoro 82M");
	const k = world({ device: { source: "local" }, local: { preset: "kokoro", endpoint: "http://localhost:8880/v1", model: "kokoro" } });
	assert.equal(k.engine.voiceLabel("en"), "af_heart · Kokoro");
	const o = world({ device: { source: "local" }, local: { preset: "ollama", endpoint: "http://localhost:11434/v1", model: "phonon" } });
	assert.equal(o.engine.voiceLabel("en"), "phonon");
});

test("availability for each failure reason", async () => {
	assert.deepEqual(await world().engine.availability(), { ok: true });
	assert.equal((await world({ device: { openrouterKeyId: "" } }).engine.availability() as { reason: string }).reason, "no-key");
	assert.equal((await world({ settings: { openrouterModel: "" } }).engine.availability() as { reason: string }).reason, "no-model");
	assert.equal((await world({ device: { source: "local" }, local: { endpoint: "" } }).engine.availability() as { reason: string }).reason, "no-endpoint");
	assert.equal((await world({ device: { source: "local" }, local: { endpoint: "ftp://x.local/v1" } }).engine.availability() as { reason: string }).reason, "bad-endpoint");
	assert.equal((await world({ device: { source: "local" }, local: { model: "" } }).engine.availability() as { reason: string }).reason, "no-model");
	assert.equal((await world({ device: { source: "system" } }).engine.availability() as { reason: string }).reason, "unsupported");
});

test("speak() with a profile that is not set up reports setup after speak() returns", async () => {
	const w = world({ device: { openrouterKeyId: "" } });
	const d = new Driver(w, CHUNKS);
	d.speak(0);
	assert.equal(d.log.length, 0);
	await flush();
	assert.deepEqual(d.log, ["error:1:setup"]);
	assert.equal(w.calls.length, 0);
});

/* ── 9. Messages never carry the text or the key ──────────────────────────── */

test("error messages never contain the input or the key", async () => {
	const text = "Call me Ishmael. Some years ago, never mind how long precisely, I thought I would sail about.";
	const echo = {
		detail: [{ msg: `Input too long: ${text} (Authorization: Bearer ${KEY_VALUE}) and part of it: ${text.slice(10, 60)}`, loc: ["body", "input"], input: text }],
	};
	const w = world({ device: { source: "local" }, local: { preset: "custom", endpoint: "http://127.0.0.1:8899/v1", model: "m", apiKeyId: "local-key" }, answer: () => json(echo, 422) });
	const d = new Driver(w, [chunk(0, text)]);
	d.speak(0, 0, false);
	await flush();
	const msg = d.errors[0].message;
	assert.equal(d.errors[0].kind, "request");
	assert.ok(msg.startsWith("The speech server could not use this request."));
	assert.match(msg, /Input too long/);
	assert.ok(!msg.includes(KEY_VALUE));
	assert.ok(!msg.includes("Ishmael"));
	assert.ok(!msg.includes(text.slice(10, 60)));
	assert.ok(!msg.includes(text.slice(30, 45)));

	const long = world({ answer: () => json({ error: { message: "x".repeat(500) } }, 400) });
	const r = await oneClip(long);
	const own = r.d.errors[0].message.slice("The speech server could not use this request. ".length);
	assert.ok(own.length <= 160, String(own.length));
});

test("a key the server echoes without a Bearer prefix never reaches the message", async () => {
	const w = world({
		device: { source: "local" },
		local: { preset: "custom", endpoint: "http://127.0.0.1:8899/v1", model: "m", apiKeyId: "local-key" },
		answer: () => json({ error: { message: `Invalid API key: ${KEY_VALUE}. Check it.` } }, 401),
	});
	const d = new Driver(w, CHUNKS);
	d.speak(0, 0, false);
	await flush();
	assert.equal(d.errors[0].kind, "auth");
	assert.ok(!d.errors[0].message.includes(KEY_VALUE), d.errors[0].message);
	assert.match(d.errors[0].message, /Invalid API key/);

	// The same in a JSON error body with status 200.
	const w2 = world({ answer: () => json({ error: { code: 401, message: `bad key ${KEY_VALUE}` } }) });
	const d2 = new Driver(w2, CHUNKS);
	d2.speak(0, 0, false);
	await flush();
	assert.equal(d2.errors[0].kind, "auth");
	assert.ok(!d2.errors[0].message.includes(KEY_VALUE), d2.errors[0].message);
});

test("pause stops prefetch requests; resume picks them up again", async () => {
	const waits: Deferred[] = [];
	const w = world({ answer: () => { const p = deferred(); waits.push(p); return p.promise; } });
	const d = new Driver(w, CHUNKS);
	d.speak(0, 0, false);
	w.engine.prefetch(CHUNKS.slice(1, 3));
	await flush();
	waits[0].resolve(audio(mp3(1)));
	await flush();
	const s = w.sink();
	s.pos = { clipId: CHUNKS[0].id, time: 0.2 };
	s.events.onTick();
	assert.equal(w.calls.length, 2, "the first prefetch is in flight");
	assert.ok(w.engine.pause()?.resumable);
	waits[1].resolve(audio(mp3(1)));
	await flush();
	assert.equal(w.calls.length, 2, "no new request while paused");
	assert.equal(w.engine.resume(), true);
	await flush();
	assert.equal(w.calls.length, 3, "resume fetches the next one");
	assert.equal(w.calls[2].body.input, T2);
});

test("an external pause also stops prefetch requests until an external play", async () => {
	const waits: Deferred[] = [];
	const w = world({ answer: () => { const p = deferred(); waits.push(p); return p.promise; } });
	const d = new Driver(w, CHUNKS);
	d.speak(0, 0, false);
	w.engine.prefetch(CHUNKS.slice(1, 3));
	await flush();
	waits[0].resolve(audio(mp3(1)));
	await flush();
	const s = w.sink();
	assert.equal(w.calls.length, 2);
	s.events.onExternalPause();
	waits[1].resolve(audio(mp3(1)));
	await flush();
	assert.equal(w.calls.length, 2, "no new request during an external pause");
	s.events.onExternalPlay();
	await flush();
	assert.equal(w.calls.length, 3);
	assert.ok(d.log.includes("paused:1:os") && d.log.includes("resumed:1"));
});

/* ── Review fixes ─────────────────────────────────────────────────────────── */

test("NET-1: the next clip's append is still in flight when the previous clip ends: it starts and ends for the controller", async () => {
	const p1 = deferred();
	const w = world({ answer: (_r, body) => (body.input === T1 ? p1.promise : audio(mp3(1))) });
	const d = new Driver(w, CHUNKS.slice(0, 3));
	d.speak(0);
	await flush();
	const s = w.sink();
	s.pos = { clipId: CHUNKS[0].id, time: 0.5 };
	s.events.onTick();
	const held: Array<(n: number) => void> = [];
	s.appendResult = () => new Promise<number>((res) => held.push(res));
	p1.resolve(audio(mp3(1)));
	await flush();
	assert.equal(held.length, 1, "chunk 1 is being appended");
	s.pos = null;
	s.events.onClipEnd(CHUNKS[0].id);
	await flush();
	for (let k = 0; k < 3; k++) {
		for (const res of held.splice(0)) res(1);
		await flush();
	}
	s.pos = { clipId: CHUNKS[1].id, time: 0.5 };
	s.events.onTick();
	s.pos = { clipId: CHUNKS[2].id, time: 0 };
	s.events.onClipEnd(CHUNKS[1].id);
	await flush();
	assert.ok(d.log.includes("start:2"), d.log.join(" "));
	assert.ok(d.log.includes("end:2"), d.log.join(" "));
	assert.ok(d.log.includes("stalled:2:false") || !d.log.includes("stalled:2:true"), "a reported wait is cleared");
});

test("NET-2: a clip made with the old voice is never filed under the new voice", async () => {
	const waits: Array<{ voice: unknown; p: Deferred }> = [];
	const w = world({ answer: (_r, body) => { const p = deferred(); waits.push({ voice: body.voice, p }); return p.promise; } });
	const d = new Driver(w, CHUNKS.slice(0, 1));
	d.speak(0, 0, false);
	await flush();
	w.settings.openrouterVoices = { en: "am_adam" };
	d.speak(0, 0, false);
	await flush();
	assert.deepEqual(waits.map((x) => x.voice), ["af_heart", "am_adam"]);
	waits[0].p.resolve(audio(mp3(1.11)));
	await flush();
	assert.equal(w.sink().clips.length, 0, "the af_heart clip is not played for the am_adam request");
	waits[1].p.resolve(audio(mp3(1.5)));
	await flush();
	assert.equal(w.sink().clips.length, 1);
	assert.equal(w.sink().clips[0].bytes.byteLength, mp3(1.5).byteLength);

	const waits2: Array<{ voice: unknown; p: Deferred }> = [];
	const w2 = world({ answer: (_r, body) => { const p = deferred(); waits2.push({ voice: body.voice, p }); return p.promise; } });
	const d2 = new Driver(w2, CHUNKS.slice(0, 1));
	d2.speak(0, 0, false);
	await flush();
	w2.settings.openrouterVoices = { en: "am_adam" };
	w2.engine.stop();
	waits2[0].p.resolve(audio(mp3(1.11)));
	await flush();
	d2.speak(0, 0, false);
	await flush();
	assert.deepEqual(waits2.map((x) => x.voice), ["af_heart", "am_adam"], "the new voice is requested");
});

/** s16le PCM: the first sample FF FF, the second 50 00 (passes the MPEG header check), then silence. */
function pcmLikeMpeg(seconds: number, rate: number): ArrayBuffer {
	const b = new Uint8Array(Math.round(seconds * rate) * 2);
	b[0] = 0xff;
	b[1] = 0xff;
	b[2] = 0x50;
	b[3] = 0x00;
	return b.buffer;
}

test("NET-4: raw PCM whose first bytes look like an MPEG header is played as PCM", async () => {
	const w = world({ models: [heygen(44100)], settings: { openrouterModel: "heygen/heygen-voice-1-turbo", openrouterVoices: { en: "v1" } },
		answer: () => audio(pcmLikeMpeg(3, 44100), "audio/pcm") });
	const d = new Driver(w, [chunk(0, LONG)]);
	d.speak(0, 0, false);
	await flush();
	assert.equal(w.calls.length, 1);
	assert.equal(d.errors.length, 0, d.errors.map((e) => e.message).join());
	assert.equal(w.sink().clips[0].format, "wav");
	assert.ok(Math.abs((parseWav(w.sink().clips[0].bytes)?.duration ?? 0) - 3) < 0.01);
});

/** One MP3 file of `seconds` with a 10-byte ID3v2 header. */
function taggedMp3(seconds: number): Uint8Array {
	const body = new Uint8Array(mp3(seconds));
	const out = new Uint8Array(10 + body.length);
	out.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]);
	out.set(body, 10);
	return out;
}

test("NET-5: MP3 segments joined together, each with an ID3 tag, are measured in full", async () => {
	const parts = Array.from({ length: 10 }, () => taggedMp3(0.6));
	const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let off = 0;
	for (const p of parts) {
		all.set(p, off);
		off += p.length;
	}
	const w = world({ answer: () => audio(all.buffer) });
	const d = new Driver(w, [chunk(0, LONG)]);
	d.speak(0, 0, false);
	await flush();
	assert.equal(w.calls.length, 1);
	assert.equal(d.errors.length, 0);
});

test("NET-6, SEC-1: a key the server echoes JSON-escaped or in another case never reaches the message", async () => {
	const escaped = KEY_VALUE.split("").map((c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")).join("");
	for (const body of [
		`{"error":{"message":"Invalid API key ${escaped}"}}`,
		`{"error":{"message":"Invalid API key ${KEY_VALUE.toUpperCase()}"}}`,
	]) {
		const w = world({
			device: { source: "local" },
			local: { preset: "custom", endpoint: "http://127.0.0.1:8899/v1", model: "m", apiKeyId: "local-key" },
			answer: () => ({ status: 401, headers: { "content-type": "application/json" }, bytes: textBytes(body) }),
		});
		const d = new Driver(w, CHUNKS);
		d.speak(0, 0, false);
		await flush();
		const msg = d.errors[0].message;
		assert.ok(!msg.toLowerCase().includes(KEY_VALUE), msg);
		assert.match(msg, /^The speech service did not accept the API key\. Invalid API key/);
	}
});

test("NET-7: the server's own words are kept, or the fixed sentence alone when most of them matched the book", async () => {
	const short = "Pressing it twice is fine.";
	const w = world({ answer: () => json({ error: { message: "The button now accepts only 500 characters." } }, 400) });
	const d = new Driver(w, [chunk(0, short)]);
	d.speak(0, 0, false);
	await flush();
	assert.equal(d.errors[0].message, "The speech server could not use this request. The button now accepts only 500 characters.");

	const text = "She whispered that the input is too long for this voice, and walked away.";
	const w2 = world({ answer: () => json({ error: { message: "The input is too long for this voice model." } }, 400) });
	const d2 = new Driver(w2, [chunk(0, text)]);
	d2.speak(0, 0, false);
	await flush();
	assert.equal(d2.errors[0].message, "The speech server could not use this request.");
});

test("RS-3: a server that echoes 15 to 20 characters of the book does not show them", async () => {
	const text = "Call me Ishmael. Some years ago, never mind how long precisely, having little or no money in my purse.";
	for (const slice of ["Some years ago,", "Some years ago, neve"]) {
		const w = world({ answer: () => json({ error: { message: `Unsupported characters near '${slice}' in input, please remove them and try again.` } }, 400) });
		const d = new Driver(w, [chunk(0, text)]);
		d.speak(0, 0, false);
		await flush();
		const msg = d.errors[0].message;
		assert.ok(msg.startsWith("The speech server could not use this request."), msg);
		assert.ok(!msg.includes("Some years"), msg);
		assert.ok(!msg.includes("years ago"), msg);
	}
});

test("NET-8: a per-minute free-model limit is an ordinary rate limit, retried once", async () => {
	const w = world({ answer: (_r, _b, n) => (n === 1 ? json({ error: { message: "Rate limit exceeded: free-models-per-min." } }, 429, { "Retry-After": "2" }) : audio(mp3(1))) });
	const d = new Driver(w, CHUNKS);
	d.speak(0, 0, false);
	await flush();
	assert.equal(w.calls.length, 1);
	w.clock.advance(2000);
	await flush();
	assert.equal(w.calls.length, 2);
	assert.equal(d.errors.length, 0);

	const daily = world({ answer: () => json({ error: { message: "Rate limit exceeded: free-models-per-day." } }, 429) });
	const r = await oneClip(daily);
	assert.equal(daily.calls.length, 1);
	assert.equal(r.d.errors[0].message.startsWith("The free daily limit for this voice model is used up."), true);
});

test("PAR-1: a new rate on a continuation reaches the sink at once", async () => {
	const w = world();
	const d = new Driver(w, CHUNKS);
	d.speak(0);
	await flush();
	const s = w.sink();
	s.pos = { clipId: CHUNKS[0].id, time: 0.5 };
	s.events.onTick();
	d.auto = false;
	s.pos = { clipId: CHUNKS[1].id, time: 0 };
	s.events.onClipEnd(CHUNKS[0].id);
	d.rate = 2;
	d.speak(1);
	assert.ok(s.calls.includes("rate:2"), s.calls.join(" "));
	assert.ok(!s.actions().slice(-3).includes("reset"), "no jump");
});

test("TST-2: the engine itself keeps a key off any host but openrouter.ai over https, and off plain http", async () => {
	const urls = ["https://evil-openrouter.ai/api/v1/audio/speech", "http://openrouter.ai/api/v1/audio/speech",
		"https://openrouter.ai.example.com/api/v1/audio/speech"];
	for (const url of urls) {
		const w = world();
		const engine = w.engine as unknown as { profileFor(lang: string): unknown };
		const real = engine.profileFor.bind(engine);
		engine.profileFor = (lang) => ({ ...(real(lang) as object), speechUrl: url });
		const priv = w.engine as unknown as { send(b: unknown): Promise<unknown>; build(p: unknown, c: SpeechChunk): unknown };
		const built = priv.build(engine.profileFor("en"), CHUNKS[0]);
		const out = await priv.send(built) as { error?: TtsError };
		assert.equal(out.error?.kind, "setup", url);
		assert.equal(w.calls.length, 0, url);
		assert.deepEqual(w.secretReads, [], url);
	}
	const local = world({ device: { source: "local" }, local: { preset: "custom", endpoint: "http://127.0.0.1:8899/v1", model: "m", apiKeyId: "local-key" } });
	const priv = local.engine as unknown as { send(b: unknown): Promise<unknown>; build(p: unknown, c: SpeechChunk): unknown; profileFor(l: string): Record<string, unknown> };
	const p = { ...priv.profileFor("en"), speechUrl: "http://speech.example.com/v1/audio/speech" };
	const out = await priv.send(priv.build(p, CHUNKS[0])) as { error?: TtsError };
	assert.equal(out.error?.kind, "setup");
	assert.equal(local.calls.length, 0);
	assert.deepEqual(local.secretReads, []);
});

test("TST-3: forbidden or overriding profile extras are never sent", async () => {
	const w = world({ device: { source: "local" }, local: { preset: "custom", endpoint: "http://127.0.0.1:8899/v1", model: "m", voices: { en: "alto" } } });
	const priv = w.engine as unknown as { build(p: unknown, c: SpeechChunk): { body: Record<string, unknown> }; profileFor(l: string): Record<string, unknown> };
	const extra = { speed: 2, instructions: "x", output_delivery: "x", stream_format: "sse", user: "u", session_id: "s", model: "x", input: "y", voice: "z", keep: 1 };
	const body = priv.build({ ...priv.profileFor("en"), extra }, CHUNKS[0]).body;
	for (const k of ["speed", "instructions", "output_delivery", "stream_format", "user", "session_id"]) assert.ok(!(k in body), k);
	assert.equal(body.model, "m");
	assert.equal(body.input, T0);
	assert.equal(body.voice, "alto");
	assert.equal(body.keep, 1);
});

test("TST-5: stop() abandons the 429 wait, the invalid-body retry and the caption 404 fallback", async () => {
	const rate = world({ answer: () => json({ error: { message: "slow down" } }, 429, { "Retry-After": "3" }) });
	const d1 = new Driver(rate, CHUNKS);
	d1.speak(0, 0, false);
	await flush();
	rate.engine.stop();
	rate.clock.advance(4000);
	await flush();
	assert.equal(rate.calls.length, 1);
	assert.deepEqual(d1.log.filter((l) => !l.startsWith("stalled:")), []);

	const p = deferred();
	const invalid = world({ answer: (_r, _b, n) => (n === 1 ? p.promise : audio(mp3(1))) });
	const d2 = new Driver(invalid, CHUNKS);
	d2.speak(0, 0, false);
	await flush();
	invalid.engine.stop();
	p.resolve(audio(new ArrayBuffer(0)));
	await flush();
	assert.equal(invalid.calls.length, 1);
	assert.deepEqual(d2.log.filter((l) => !l.startsWith("stalled:")), []);

	const p404 = deferred();
	const caption = world({
		device: { source: "local" },
		local: { preset: "kokoro", endpoint: "http://127.0.0.1:8880/v1", model: "kokoro" },
		answer: (_r, _b, n) => (n === 1 ? p404.promise : audio(mp3(1))),
	});
	const d3 = new Driver(caption, CHUNKS);
	d3.speak(0, 0, false);
	await flush();
	caption.engine.stop();
	p404.resolve(json({ detail: "Not Found" }, 404));
	await flush();
	assert.equal(caption.calls.length, 1);
	assert.deepEqual(d3.log.filter((l) => !l.startsWith("stalled:")), []);
});

test("TST-6: the next queued clip after the previous one ended continues without a jump", async () => {
	const w = world();
	const d = new Driver(w, CHUNKS);
	d.auto = false;
	d.speak(0);
	await flush();
	const s = w.sink();
	s.pos = { clipId: CHUNKS[0].id, time: 0.5 };
	s.events.onTick();
	s.pos = null;
	s.events.onClipEnd(CHUNKS[0].id);
	const before = s.actions().length;
	const token = d.speak(1);
	await flush();
	const after = s.actions().slice(before);
	assert.ok(!after.includes("reset"), after.join(" "));
	assert.ok(!after.includes(`append:${CHUNKS[1].id}`), after.join(" "));
	s.pos = { clipId: CHUNKS[1].id, time: 0.2 };
	s.events.onTick();
	assert.ok(d.log.includes(`start:${token}`), d.log.join(" "));
});

test("TST-8: the cache refreshes a clip that is played again, and a clip under two keys survives losing one", async () => {
	const w = world();
	const priv = w.engine as unknown as { cacheGet(k: string): unknown; cachePut(k: string, c: unknown): void; cache: Map<string, { bytes: ArrayBuffer }> };
	const clip = (n: number): { chunkId: string; key: string; bytes: ArrayBuffer } => ({ chunkId: `c${n}`, key: `k${n}`, bytes: mp3(0.1) });
	for (let i = 0; i < 12; i++) priv.cachePut(`k${i}`, clip(i));
	assert.ok(priv.cacheGet("k0"), "k0 used again");
	priv.cachePut("k12", clip(12));
	assert.ok(priv.cache.has("k0"), "the clip just used is kept");
	assert.ok(!priv.cache.has("k1"), "the least recently used goes");

	const w2 = world();
	const p2 = w2.engine as unknown as typeof priv;
	const shared = clip(99);
	p2.cachePut("a", shared);
	p2.cachePut("b", shared);
	for (let i = 0; i < 11; i++) p2.cachePut(`x${i}`, clip(i));
	assert.ok(!p2.cache.has("a"));
	assert.ok(p2.cache.has("b"));
	assert.ok((p2.cache.get("b") as { bytes: ArrayBuffer }).bytes.byteLength > 0, "bytes kept while another key holds the clip");
});

test("TST-9: a Retry-After date is honoured, and Bearer or sk- tokens are scrubbed from server text", async () => {
	const realNow = Date.now;
	Date.now = () => 1_000_000;
	try {
		const at = new Date(1_000_000 + 4000).toUTCString();
		const w = world({ answer: (_r, _b, n) => (n === 1 ? json({ error: { message: "slow" } }, 429, { "Retry-After": at }) : audio(mp3(1))) });
		new Driver(w, CHUNKS).speak(0, 0, false);
		await flush();
		w.clock.advance(3900);
		await flush();
		assert.equal(w.calls.length, 1);
		w.clock.advance(100);
		await flush();
		assert.equal(w.calls.length, 2);
	} finally {
		Date.now = realNow;
	}

	const leak = world({ answer: () => json({ error: { message: "Bad token Bearer abc.def and sk-or-v1-123456789 here" } }, 401) });
	const r = await oneClip(leak);
	const msg = r.d.errors[0].message;
	assert.ok(!msg.includes("abc.def"), msg);
	assert.ok(!msg.includes("sk-or-v1-123456789"), msg);
});

test("SNK-1: a clip the stream cannot decode is an error for that clip; the stream stays on", async () => {
	const w = world({ stream: true });
	const d = new Driver(w, CHUNKS);
	w.engine.prime();
	w.sink().appendResult = () => {
		const e = new Error("The audio could not be decoded.");
		e.name = "DecodeError";
		return Promise.reject(e);
	};
	d.speak(0, 0, false);
	await flush();
	assert.equal(w.sinks.length, 1, "no switch to the swap sink");
	assert.equal(d.log[d.log.length - 1], "error:1:engine");
	w.sink().appendResult = null;
	d.speak(1, 0, false);
	await flush();
	assert.equal(w.sink().kind, "stream");
	assert.ok(w.sink().clips.some((c) => c.id === CHUNKS[1].id));
});

test("F2-AUD-1: a stream failure while paused does not start the sound; resume() does", async () => {
	const w = world({ stream: true });
	const d = new Driver(w, CHUNKS);
	d.speak(0);
	await flush();
	const stream = w.sink();
	stream.pos = { clipId: CHUNKS[0].id, time: 0.2 };
	stream.events.onTick();
	assert.deepEqual(w.engine.pause(), { char: 0, resumable: true });
	const logged = d.log.length;
	stream.events.onError("failed", "refused while paused");
	await flush();
	const swap = w.sink();
	assert.equal(swap.kind, "swap");
	assert.ok(!swap.actions().includes("play"), JSON.stringify(swap.actions()));
	assert.ok(!d.log.slice(logged).some((l) => l.startsWith("start:") || l.startsWith("word:")), JSON.stringify(d.log.slice(logged)));
	assert.equal(w.engine.resume(), true);
	await flush();
	assert.ok(swap.actions().includes("play"));
});

test("F2-AUD-2: a key copy in another case across the 600-character cut is removed whole", async () => {
	const words = "The quiet river ran past the old mill and under the stone bridge. ";
	let text = "";
	while (text.length < 600) text += words;
	text = text.trim().slice(0, 585);
	const w = world({
		device: { source: "local" },
		local: { preset: "custom", endpoint: "http://127.0.0.1:8898/v1", model: "m", format: "mp3", apiKeyId: "local-key", voices: { en: "alto" } },
		answer: () => json({ error: { message: `${text} key ${KEY_VALUE.toUpperCase()}` } }, 400),
	});
	const d = new Driver(w, [chunk(9, text)]);
	d.speak(0, 0, false);
	await flush();
	const m = d.errors[0]?.message ?? "";
	assert.ok(m.length > 0);
	assert.ok(!/TEST-KEY/i.test(m), m);
});

test("F2-AUD-3: a one-letter chunk leaves the server's message whole", async () => {
	const w = world({
		device: { source: "local" },
		local: { preset: "custom", endpoint: "http://127.0.0.1:8898/v1", model: "m", format: "mp3", voices: { en: "alto" } },
		answer: () => json({ error: { message: "Voice service overloaded, try a different voice" } }, 400),
	});
	const d = new Driver(w, [chunk(7, "V")]);
	d.speak(0, 0, false);
	await flush();
	const m = d.errors[0]?.message ?? "";
	assert.ok(m.includes("Voice service overloaded, try a different voice"), m);
});

test("F2-AUD-3: a short chunk standing alone in the server's message is still removed", async () => {
	const w = world({
		device: { source: "local" },
		local: { preset: "custom", endpoint: "http://127.0.0.1:8898/v1", model: "m", format: "mp3", voices: { en: "alto" } },
		answer: () => json({ error: { message: "Cannot read 'Ninety.' aloud with this voice" } }, 400),
	});
	const d = new Driver(w, [chunk(7, "Ninety.")]);
	d.speak(0, 0, false);
	await flush();
	const m = d.errors[0]?.message ?? "";
	assert.ok(m.includes("aloud with this voice") && !m.includes("Ninety"), m);
});

test("RC3-LOGIC-3: a short chunk echoed in another case is still removed", async () => {
	for (const [text, message, gone] of [
		["Chapter IX.", "Unsupported input: chapter ix. Try again", /chapter ix/i],
		["Seven", "Cannot read SEVEN now", /seven/i],
	] as const) {
		const w = world({
			device: { source: "local" },
			local: { preset: "custom", endpoint: "http://127.0.0.1:8898/v1", model: "m", format: "mp3", voices: { en: "alto" } },
			answer: () => json({ error: { message } }, 400),
		});
		const d = new Driver(w, [chunk(7, text)]);
		d.speak(0, 0, false);
		await flush();
		const m = d.errors[0]?.message ?? "";
		assert.ok(m.length > 0 && !gone.test(m), m);
	}
});

test("C1-LOGIC-4: a dotted capital I anywhere does not turn off the case-insensitive removal", async () => {
	for (const [text, message, gone, kept] of [
		["Seven", "Invalid input İ: seven", /seven/i, /Invalid input İ/],
		["Chapter IX.", "İstek reddedildi: chapter ix. Try again", /chapter ix/i, /İstek reddedildi/],
		["İki.", "Geçersiz İstek: iki.", /iki\./i, /Geçersiz İstek/],
		// Long book text goes through the run search.
		["The old fisherman went out alone", "İstek reddedildi, sunucu yanıt vermedi, lütfen sonra deneyin: THE OLD FISHERMAN WENT OUT ALONE",
			/old fisherman/i, /İstek reddedildi/],
	] as const) {
		const w = world({
			device: { source: "local" },
			local: { preset: "custom", endpoint: "http://127.0.0.1:8898/v1", model: "m", format: "mp3", voices: { en: "alto" } },
			answer: () => json({ error: { message } }, 400),
		});
		const d = new Driver(w, [chunk(7, text)]);
		d.speak(0, 0, false);
		await flush();
		const m = d.errors[0]?.message ?? "";
		assert.ok(kept.test(m) && !gone.test(m), m);
	}
});

test("RC2-LOGIC-4: a short Chinese chunk inside the server's message is removed", async () => {
	const w = world({
		device: { source: "local" },
		local: { preset: "custom", endpoint: "http://127.0.0.1:8898/v1", model: "m", format: "mp3", voices: { en: "alto" } },
		answer: () => json({ error: { message: "无法合成第一章的音频" } }, 400),
	});
	const d = new Driver(w, [chunk(7, "第一章")]);
	d.speak(0, 0, false);
	await flush();
	const m = d.errors[0]?.message ?? "";
	assert.ok(!m.includes("第一章"), m);
});

test("F4: a daily free limit marks its error daily; a per-minute limit that stays refused does not", async () => {
	const daily = world({ answer: () => json({ error: { message: "Rate limit exceeded: free-models-per-day." } }, 429) });
	const a = await oneClip(daily);
	assert.equal(a.d.errors[0].kind, "rate");
	assert.equal(a.d.errors[0].daily, true);

	const minute = world({ answer: () => json({ error: { message: "Rate limit exceeded: free-models-per-min." } }, 429, { "Retry-After": "2" }) });
	const d = new Driver(minute, CHUNKS);
	d.speak(0, 0, false);
	await flush();
	minute.clock.advance(2000);
	await flush();
	assert.equal(minute.calls.length, 2);
	assert.equal(d.errors.length, 1);
	assert.equal(d.errors[0].kind, "rate");
	assert.equal(d.errors[0].daily, undefined);
	assert.equal("daily" in d.errors[0], false);
});
