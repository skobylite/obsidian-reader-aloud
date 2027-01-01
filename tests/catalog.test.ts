import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { App } from "obsidian";
import {
	BUILTIN_MODELS, LOCAL_PRESETS, cachedOpenRouterModels, defaultVoiceFor, endpointProblem, findModel, hourlyCostLabel,
	isLocalHost, listLocalVoices, loadOpenRouterModels, normaliseEndpoint, parseOpenRouterCatalog, resolveProfile,
} from "../tts/catalog";
import { DEFAULT_DEVICE, DEFAULT_READ_ALOUD } from "../tts/types";
import type {
	DeviceSettings, DeviceStore, EngineEnv, HttpRequest, HttpResponse, ModelInfo, PlatformInfo, ReadAloudSettings,
	ServerProfile, Transport,
} from "../tts/types";

/* ── Fixtures and fakes ───────────────────────────────────────────────────── */

function fixture(name: string): unknown {
	return JSON.parse(readFileSync(new URL(`../tests/fixtures/${name}`, import.meta.url), "utf8")) as unknown;
}

const SPEECH = fixture("openrouter-speech-models.json");
const MODELS = fixture("openrouter-models.json");
const TODAY = "2026-12-31";

const MAC: PlatformInfo = { os: "mac", mobile: false, phone: false };
const WIN: PlatformInfo = { os: "win", mobile: false, phone: false };
const LINUX: PlatformInfo = { os: "linux", mobile: false, phone: false };
const IPHONE: PlatformInfo = { os: "ios", mobile: true, phone: true };
const IPAD: PlatformInfo = { os: "ios", mobile: true, phone: false };
const ANDROID: PlatformInfo = { os: "android", mobile: true, phone: true };

const HOUR = 60 * 60 * 1000;

function clone<T>(v: T): T {
	return JSON.parse(JSON.stringify(v)) as T;
}

interface FakeDevice {
	store: DeviceStore;
	cache: Map<string, { at: number; value: unknown }>;
	writes: number;
	reads: number;
}

function fakeDevice(patch: Partial<DeviceSettings> = {}): FakeDevice {
	const settings: DeviceSettings = { ...clone(DEFAULT_DEVICE), ...patch };
	const fake: FakeDevice = { store: null as unknown as DeviceStore, cache: new Map(), writes: 0, reads: 0 };
	fake.store = {
		get: () => settings,
		update: (p) => { Object.assign(settings, p); },
		lastStop: () => null,
		setLastStop: () => undefined,
		readCache<T>(key: string, maxAgeMs: number): T | null {
			fake.reads++;
			const entry = fake.cache.get(key);
			if (!entry || Date.now() - entry.at > maxAgeMs) return null;
			return clone(entry.value) as T;
		},
		writeCache<T>(key: string, value: T): void {
			fake.writes++;
			fake.cache.set(key, { at: Date.now(), value: clone(value) });
		},
		onChange: () => () => undefined,
	};
	return fake;
}

/** An app whose secret storage counts reads and returns a made-up key. */
function fakeApp(): { app: App; secretReads: string[] } {
	const secretReads: string[] = [];
	const app = {
		secretStorage: {
			getSecret(id: string): string | null {
				secretReads.push(id);
				return id ? "test-key-not-real" : null;
			},
		},
	};
	return { app: app as unknown as App, secretReads };
}

function makeEnv(device: FakeDevice, settings: Partial<ReadAloudSettings> = {}, platform: PlatformInfo = MAC): { env: EngineEnv; secretReads: string[] } {
	const s: ReadAloudSettings = { ...clone(DEFAULT_READ_ALOUD), ...settings };
	const { app, secretReads } = fakeApp();
	return { env: { app, settings: () => s, device: device.store, platform }, secretReads };
}

function bytesOf(value: unknown): ArrayBuffer {
	const u8 = new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
	return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
}

function ok(value: unknown, status = 200): HttpResponse {
	return { status, headers: { "Content-Type": "application/json" }, bytes: bytesOf(value) };
}

interface FakeTransport {
	transport: Transport;
	calls: HttpRequest[];
}

function fakeTransport(answer: (req: HttpRequest) => Promise<HttpResponse>): FakeTransport {
	const calls: HttpRequest[] = [];
	return {
		calls,
		transport: (req) => {
			calls.push(req);
			return answer(req);
		},
	};
}

const SPEECH_URL = "https://openrouter.ai/api/v1/audio/speech/models";
const MODELS_URL = "https://openrouter.ai/api/v1/models?output_modalities=speech";

function catalogueAnswer(req: HttpRequest): Promise<HttpResponse> {
	if (req.url === SPEECH_URL) return Promise.resolve(ok(SPEECH));
	if (req.url === MODELS_URL) return Promise.resolve(ok(MODELS));
	return Promise.reject(new Error("unexpected url"));
}

function parsed(today = TODAY): ModelInfo[] {
	return parseOpenRouterCatalog(SPEECH, MODELS, today);
}

/** How many models of a cached list parsed on TODAY the device cache still serves: it drops the
 *  ones that expired before the real date, so this count holds on any day the tests run. */
function liveOnRealDate(list: readonly ModelInfo[]): number {
	const today = new Date().toISOString().slice(0, 10);
	return list.filter((m) => m.expires === null || m.expires >= today).length;
}

function model(id: string, list: readonly ModelInfo[] = parsed()): ModelInfo {
	const m = findModel(list, id);
	assert.ok(m, `model ${id} is in the list`);
	return m;
}

/* ── parseOpenRouterCatalog ───────────────────────────────────────────────── */

test("parse: keeps usable models in catalogue order and leaves out tiny-input models", () => {
	assert.deepEqual(parsed().map((m) => m.id), [
		"hexgrad/kokoro-82m",
		"fish-audio/s3-pro",
		"fish-audio/s3-pro:free",
		"heygen/heygen-voice-1-turbo",
		"microsoft/mai-voice-2",
		"google/gemini-3.8-flash-tts",
		"bytedance-seed/seed-audio-1-5",
		"qwen/qwen-audio-3.1-tts-next",
	]);
});

test("parse: an expired model is left out the day after its end date", () => {
	assert.ok(findModel(parsed("2026-12-31"), "microsoft/mai-voice-2"));
	assert.equal(findModel(parsed("2027-01-01"), "microsoft/mai-voice-2"), null);
	assert.equal(parsed("2027-01-01").length, 7);
});

test("parse: Kokoro matches the built-in model exactly", () => {
	const kokoro = model("hexgrad/kokoro-82m");
	assert.deepEqual(kokoro, BUILTIN_MODELS[0]);
	assert.equal(kokoro.name, "hexgrad: Kokoro 82M");
	assert.deepEqual(kokoro.formats, ["mp3"]);
	assert.equal(kokoro.pcmRate, null);
	assert.equal(kokoro.wordTimestamps, true);
	assert.equal(kokoro.maxChars, 10000);
	assert.equal(kokoro.voiceRule, "required");
	assert.equal(kokoro.voices.length, 54);
	assert.equal(kokoro.bracketTags, false);
	assert.deepEqual(kokoro.pricing, { hourlyUsd: 0.05346, free: false });
	assert.equal(kokoro.expires, null);
	assert.deepEqual(kokoro.voices[3], { id: "af_heart", name: "Heart (US English, female)", lang: "en-US" });
	assert.deepEqual(kokoro.voices.find((v) => v.id === "bm_george"), { id: "bm_george", name: "George (UK English, male)", lang: "en-GB" });
	assert.deepEqual(kokoro.voices.find((v) => v.id === "pf_dora"), { id: "pf_dora", name: "Dora (Brazilian Portuguese, female)", lang: "pt-BR" });
	assert.deepEqual(kokoro.voices.find((v) => v.id === "zm_yunyang"), { id: "zm_yunyang", name: "Yunyang (Chinese, male)", lang: "zh" });
	const langs: Record<string, number> = {};
	for (const v of kokoro.voices) langs[v.lang] = (langs[v.lang] || 0) + 1;
	assert.deepEqual(langs, { "en-US": 20, "en-GB": 8, es: 3, fr: 1, hi: 4, it: 2, ja: 5, "pt-BR": 3, zh: 8 });
});

test("parse: model with optional voices and bracket tags (Fish Audio S3 Pro)", () => {
	assert.deepEqual(model("fish-audio/s3-pro"), {
		id: "fish-audio/s3-pro",
		name: "Fish Audio: S3 Pro",
		formats: ["mp3"],
		pcmRate: null,
		wordTimestamps: true,
		maxChars: null,
		voiceRule: "optional",
		voices: [],
		bracketTags: true,
		pricing: { hourlyUsd: 0.81, free: false },
		expires: null,
	});
});

test("parse: free model", () => {
	assert.deepEqual(model("fish-audio/s3-pro:free"), {
		id: "fish-audio/s3-pro:free",
		name: "Fish Audio: S3 Pro (free)",
		formats: ["mp3"],
		pcmRate: null,
		wordTimestamps: true,
		maxChars: null,
		voiceRule: "optional",
		voices: [],
		bracketTags: true,
		pricing: { hourlyUsd: 0, free: true },
		expires: null,
	});
});

test("parse: pcm-only model gets its published rate (HeyGen)", () => {
	assert.deepEqual(model("heygen/heygen-voice-1-turbo"), {
		id: "heygen/heygen-voice-1-turbo",
		name: "HeyGen: HeyGen Voice Turbo",
		formats: ["pcm"],
		pcmRate: 44100,
		wordTimestamps: true,
		maxChars: 10000,
		voiceRule: "required",
		voices: [
			{ id: "nadine", name: "nadine", lang: "" },
			{ id: "tabitha", name: "tabitha", lang: "" },
			{ id: "bram", name: "bram", lang: "" },
		],
		bracketTags: true,
		pricing: { hourlyUsd: 0.216, free: false },
		expires: null,
	});
});

test("parse: expiring model keeps its date; locale voice ids give the language", () => {
	assert.deepEqual(model("microsoft/mai-voice-2"), {
		id: "microsoft/mai-voice-2",
		name: "Microsoft AI: MAI-Voice-2",
		formats: ["mp3", "pcm"],
		pcmRate: 24000,
		wordTimestamps: false,
		maxChars: null,
		voiceRule: "required",
		voices: [
			{ id: "en-US-Harper:MAI-Voice-2", name: "en-US-Harper:MAI-Voice-2", lang: "en-US" },
			{ id: "es-MX-Valeria:MAI-Voice-2", name: "es-MX-Valeria:MAI-Voice-2", lang: "es-MX" },
			{ id: "fr-FR-Soleil:MAI-Voice-2", name: "fr-FR-Soleil:MAI-Voice-2", lang: "fr-FR" },
			{ id: "de-DE-Klaus:MAI-Voice-2", name: "de-DE-Klaus:MAI-Voice-2", lang: "de-DE" },
		],
		bracketTags: false,
		pricing: { hourlyUsd: 1.188, free: false },
		expires: "2026-12-31",
	});
});

test("parse: token-priced wav model (Gemini)", () => {
	assert.deepEqual(model("google/gemini-3.8-flash-tts"), {
		id: "google/gemini-3.8-flash-tts",
		name: "Google: Gemini 3.8 Flash TTS",
		formats: ["wav", "pcm"],
		pcmRate: 24000,
		wordTimestamps: false,
		maxChars: null,
		voiceRule: "required",
		voices: [
			{ id: "Zephyr", name: "Zephyr", lang: "" },
			{ id: "Puck", name: "Puck", lang: "" },
			{ id: "Charon", name: "Charon", lang: "" },
		],
		bracketTags: false,
		pricing: { hourlyUsd: 0.8175, free: false },
		expires: null,
	});
});

test("parse: second-priced model with unknown pcm rate keeps mp3 only (Seed Audio 1.5)", () => {
	assert.deepEqual(model("bytedance-seed/seed-audio-1-5"), {
		id: "bytedance-seed/seed-audio-1-5",
		name: "ByteDance Seed: Seed Audio 1.5",
		formats: ["mp3"],
		pcmRate: null,
		wordTimestamps: false,
		maxChars: 10000,
		voiceRule: "required",
		voices: [
			{ id: "Stokie", name: "Stokie", lang: "" },
			{ id: "Dacey", name: "Dacey", lang: "" },
			{ id: "Tim", name: "Tim", lang: "" },
		],
		bracketTags: false,
		pricing: { hourlyUsd: 9, free: false },
		expires: null,
	});
});

test("parse: model that refuses a voice, with per-token pricing and no estimate (Qwen 3.1 Next)", () => {
	assert.deepEqual(model("qwen/qwen-audio-3.1-tts-next"), {
		id: "qwen/qwen-audio-3.1-tts-next",
		name: "Qwen: Qwen-Audio-3.1-TTS Next",
		formats: ["mp3", "wav"],
		pcmRate: null,
		wordTimestamps: false,
		maxChars: 3000,
		voiceRule: "never",
		voices: [],
		bracketTags: false,
		pricing: { hourlyUsd: null, free: false },
		expires: null,
	});
});

test("parse: never throws on odd input", () => {
	const hostile = {};
	Object.defineProperty(hostile, "data", { get() { throw new Error("boom"); } });
	const odd: unknown[] = [
		undefined, null, 0, "x", true, [], {}, { data: null }, { data: "x" }, { data: {} }, hostile,
		{ data: [null, 1, "a", [], { id: 5 }, { id: "" }] },
		{ data: [{ id: "a/b" }] },
		{ data: [{ id: "a/b", output_modalities: "speech" }] },
		{ data: [{ id: "a/b", output_modalities: [{ type: "speech", supported_parameters: { response_format: { values: ["opus", 3] } } }] }] },
		{ data: [{ id: "a/b", output_modalities: [null, { type: "speech", supported_parameters: null }] }] },
	];
	for (const a of odd) {
		for (const b of odd) {
			assert.deepEqual(parseOpenRouterCatalog(a, b, TODAY), [], `input ${JSON.stringify(a)}`);
		}
	}
	assert.deepEqual(parseOpenRouterCatalog(SPEECH, MODELS, null as unknown as string).length, 8);
});

test("parse: a bare array works, odd fields are ignored, missing pricing gives no estimate", () => {
	const entry = {
		id: "acme/voice",
		name: 7,
		input_modalities: [{ type: "text", max_characters: "500" }, { type: "audio", max_characters: 10 }, { type: "text", max_characters: 800 }],
		output_modalities: [{ type: "speech", languages: ["de"], supported_parameters: {
			voice: { type: "enum", values: ["anna", 3, "anna", "otto"] },
			response_format: { type: "enum", values: ["wav", "mp3", "pcm"] },
			timestamp_granularities: { values: ["character"] },
		} }],
		endpoints: [null, { input_modalities: [{ type: "text", max_characters: 600 }], output_modalities: [{ type: "speech", supported_parameters: {
			voice: { type: "enum", values: ["lena"] }, timestamp_granularities: { values: ["word"] },
		} }] }],
	};
	const [m] = parseOpenRouterCatalog([entry, entry], [{ id: "acme/voice", name: "Acme: Voice", pricing: { prompt: "abc", completion: "0" }, expiration_date: 20270101 }], TODAY);
	assert.deepEqual(m, {
		id: "acme/voice",
		name: "Acme: Voice",
		formats: ["mp3", "wav"],
		pcmRate: null,
		wordTimestamps: true,
		maxChars: 600,
		voiceRule: "required",
		voices: [
			{ id: "anna", name: "anna", lang: "de" },
			{ id: "otto", name: "otto", lang: "de" },
			{ id: "lena", name: "lena", lang: "de" },
		],
		bracketTags: false,
		pricing: { hourlyUsd: null, free: false },
		expires: null,
	});
	// Not in the second list at all: no price, no end date, still usable.
	const [n] = parseOpenRouterCatalog({ data: [entry] }, null, TODAY);
	assert.deepEqual(n.pricing, { hourlyUsd: null, free: false });
	assert.equal(n.name, "acme/voice");
});

test("parse: a model under 400 characters is left out, 400 is kept", () => {
	const make = (limit: number): unknown => ({ data: [{
		id: "acme/small",
		input_modalities: [{ type: "text", max_characters: limit }],
		output_modalities: [{ type: "speech", supported_parameters: { response_format: { values: ["mp3"] } } }],
	}] });
	assert.equal(parseOpenRouterCatalog(make(399), null, TODAY).length, 0);
	assert.equal(parseOpenRouterCatalog(make(400), null, TODAY).length, 1);
});

/* ── Pricing ──────────────────────────────────────────────────────────────── */

function priced(id: string, prompt: unknown, completion: unknown): ModelInfo {
	const speech = { data: [{ id, output_modalities: [{ type: "speech", supported_parameters: { response_format: { values: ["mp3"] } } }] }] };
	const models = { data: [{ id, pricing: { prompt, completion } }] };
	return parseOpenRouterCatalog(speech, models, TODAY)[0];
}

test("pricing: per character x 54,000; per second x 3,600; Gemini tokens; free; unknown", () => {
	assert.deepEqual(priced("a/char", "0.00002", "0").pricing, { hourlyUsd: 1.08, free: false });
	assert.deepEqual(priced("a/char", 0.00008, 0).pricing, { hourlyUsd: 4.32, free: false });
	assert.deepEqual(priced("a/sec", "0", "0.0025").pricing, { hourlyUsd: 9, free: false });
	assert.deepEqual(priced("google/x", "0.000001", "0.00002").pricing, { hourlyUsd: 1.815, free: false });
	assert.deepEqual(priced("google/x", "0.0000005", "0.000006").pricing, { hourlyUsd: 0.5475, free: false });
	assert.deepEqual(priced("a/free", "0", "0").pricing, { hourlyUsd: 0, free: true });
	assert.deepEqual(priced("a/token", "0.00000023", "0.00000187").pricing, { hourlyUsd: null, free: false });
	assert.deepEqual(priced("a/odd", "-1", "0").pricing, { hourlyUsd: null, free: false });
	assert.deepEqual(priced("a/odd", "", "0").pricing, { hourlyUsd: null, free: false });
	assert.deepEqual(priced("a/odd", null, "0").pricing, { hourlyUsd: null, free: false });
});

test("hourlyCostLabel: two decimals under $1, one above, free and no estimate", () => {
	const list = parsed();
	assert.equal(hourlyCostLabel(model("hexgrad/kokoro-82m", list)), "about $0.05 an hour");
	assert.equal(hourlyCostLabel(model("heygen/heygen-voice-1-turbo", list)), "about $0.22 an hour");
	assert.equal(hourlyCostLabel(model("google/gemini-3.8-flash-tts", list)), "about $0.82 an hour");
	assert.equal(hourlyCostLabel(model("microsoft/mai-voice-2", list)), "about $1.19 an hour");
	assert.equal(hourlyCostLabel(model("bytedance-seed/seed-audio-1-5", list)), "about $9.00 an hour");
	assert.equal(hourlyCostLabel(model("fish-audio/s3-pro:free", list)), "free, with daily limits");
	assert.equal(hourlyCostLabel(model("qwen/qwen-audio-3.1-tts-next", list)), "no estimate");
	assert.equal(hourlyCostLabel(null), "no estimate");
	assert.equal(hourlyCostLabel({ ...BUILTIN_MODELS[0], pricing: { hourlyUsd: 0.06, free: false } }), "about $0.06 an hour");
	assert.equal(hourlyCostLabel({ ...BUILTIN_MODELS[0], pricing: { hourlyUsd: 1.1, free: false } }), "about $1.10 an hour");
	assert.equal(hourlyCostLabel({ ...BUILTIN_MODELS[0], pricing: { hourlyUsd: 9.996, free: false } }), "about $10 an hour", "rounds to whole dollars from $10");
	assert.equal(hourlyCostLabel({ ...BUILTIN_MODELS[0], pricing: { hourlyUsd: 23.4, free: false } }), "about $23 an hour");
});

/* ── defaultVoiceFor ──────────────────────────────────────────────────────── */

test("defaultVoiceFor: Kokoro by language prefix", () => {
	const kokoro = BUILTIN_MODELS[0];
	const cases: [string, string][] = [
		["en", "af_heart"], ["en-US", "af_heart"], ["en-GB", "af_heart"], ["es", "ef_dora"], ["es-MX", "ef_dora"],
		["fr", "ff_siwis"], ["hi", "hf_alpha"], ["it", "if_sara"], ["ja", "jf_alpha"], ["pt-BR", "pf_dora"],
		["pt", "pf_dora"], ["zh-Hans", "zf_xiaobei"], ["de", "af_heart"], ["und", "af_heart"], ["", "af_heart"],
	];
	for (const [lang, voice] of cases) {
		assert.equal(defaultVoiceFor(kokoro, kokoro.id, lang), voice, lang);
		// No model info: the model id alone selects the Kokoro rule (local Kokoro servers).
		assert.equal(defaultVoiceFor(null, "kokoro", lang), voice, `null model ${lang}`);
	}
	// A server list without the language or without af_heart.
	const short: ModelInfo = { ...kokoro, voices: [{ id: "bm_lewis", name: "", lang: "en-GB" }, { id: "ff_siwis", name: "", lang: "fr" }] };
	assert.equal(defaultVoiceFor(short, "kokoro", "fr"), "ff_siwis");
	assert.equal(defaultVoiceFor(short, "kokoro", "ja"), "bm_lewis");
});

test("defaultVoiceFor: other models by voice language, else first voice, else null", () => {
	const list = parsed();
	const mai = model("microsoft/mai-voice-2", list);
	assert.equal(defaultVoiceFor(mai, mai.id, "fr-FR"), "fr-FR-Soleil:MAI-Voice-2");
	assert.equal(defaultVoiceFor(mai, mai.id, "fr"), "fr-FR-Soleil:MAI-Voice-2");
	assert.equal(defaultVoiceFor(mai, mai.id, "es-ES"), "es-MX-Valeria:MAI-Voice-2");
	assert.equal(defaultVoiceFor(mai, mai.id, "it"), "en-US-Harper:MAI-Voice-2");
	const gemini = model("google/gemini-3.8-flash-tts", list);
	assert.equal(defaultVoiceFor(gemini, gemini.id, "fr"), "Zephyr");
	assert.equal(defaultVoiceFor(model("fish-audio/s3-pro", list), "fish-audio/s3-pro", "en"), null);
	assert.equal(defaultVoiceFor(model("qwen/qwen-audio-3.1-tts-next", list), "qwen/qwen-audio-3.1-tts-next", "en"), null);
	assert.equal(defaultVoiceFor(null, "acme/voice", "en"), null);
});

/* ── Endpoints ────────────────────────────────────────────────────────────── */

test("normaliseEndpoint: trims, strips trailing slashes and /audio/speech", () => {
	assert.equal(normaliseEndpoint("  http://localhost:8880/v1/  "), "http://localhost:8880/v1");
	assert.equal(normaliseEndpoint("http://localhost:8880/v1//"), "http://localhost:8880/v1");
	assert.equal(normaliseEndpoint("http://localhost:8880/v1/audio/speech"), "http://localhost:8880/v1");
	assert.equal(normaliseEndpoint("http://localhost:8880/v1/audio/speech/"), "http://localhost:8880/v1");
	assert.equal(normaliseEndpoint("https://openrouter.ai/api/v1/Audio/Speech"), "https://openrouter.ai/api/v1");
	assert.equal(normaliseEndpoint("http://h/v1"), "http://h/v1");
	assert.equal(normaliseEndpoint(""), "");
	assert.equal(normaliseEndpoint("/"), "");
	const odds: unknown[] = [null, undefined, 5, {}, []];
	for (const odd of odds) assert.equal(normaliseEndpoint(odd as string), "");
});

test("isLocalHost: local names and private ranges", () => {
	for (const h of [
		"localhost", "LOCALHOST", "box.localhost", "mac.local", "Mac.Local.", "127.0.0.1", "127.255.255.254",
		"10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.0.10", "169.254.1.1",
		"100.64.0.1", "100.127.255.255", "::1", "[::1]", "0:0:0:0:0:0:0:1", "fe80::1", "[fe80::1]", "febf::1",
		"fc00::1", "fd12:3456::1", "[fd00::5]", "::ffff:192.168.1.1",
	]) assert.equal(isLocalHost(h), true, h);
	for (const h of [
		"example.com", "openrouter.ai", "local", "mylocal", "local.example.com", "8.8.8.8", "172.15.0.1",
		"172.32.0.1", "192.169.0.1", "169.255.0.1", "100.63.0.1", "100.128.0.1", "11.0.0.1", "256.1.1.1",
		"1.2.3", "fec0::1", "2001:db8::1", "::ffff:8.8.8.8", "::", "", "[]",
	]) assert.equal(isLocalHost(h), false, h);
	const odds: unknown[] = [null, undefined, 3, {}];
	for (const odd of odds) assert.equal(isLocalHost(odd as string), false);
});

const PHONE_LOCALHOST = "On a phone or tablet, localhost means this device. Use your computer's address on the network.";
const IOS_HTTP_IP = "iPhone and iPad block plain http to a numeric address. Use a .local name or https.";
const NOT_ENCRYPTED = "This address is not encrypted, so the key cannot be sent. Use https.";

test("endpointProblem: computers accept local http and refuse a key over plain http elsewhere", () => {
	for (const p of [MAC, WIN, LINUX]) {
		assert.equal(endpointProblem("http://localhost:8880/v1", p, false), null);
		assert.equal(endpointProblem("http://127.0.0.1:8880/v1", p, true), null);
		assert.equal(endpointProblem("http://[::1]:8880/v1", p, true), null);
		assert.equal(endpointProblem("http://192.168.1.5:8880/v1", p, true), null);
		assert.equal(endpointProblem("http://studio.local:8880/v1", p, true), null);
		assert.equal(endpointProblem("http://example.com/v1", p, false), null);
		assert.equal(endpointProblem("http://example.com/v1", p, true), NOT_ENCRYPTED);
		assert.equal(endpointProblem("https://example.com/v1", p, true), null);
	}
});

test("endpointProblem: phones and tablets refuse localhost and loopback", () => {
	for (const p of [IPHONE, IPAD, ANDROID]) {
		for (const url of ["http://localhost:8880/v1", "http://127.0.0.1:8880/v1", "https://127.0.0.2/v1", "http://[::1]:8880/v1", "http://box.localhost/v1"]) {
			assert.equal(endpointProblem(url, p, false), PHONE_LOCALHOST, `${p.os} ${url}`);
		}
		assert.equal(endpointProblem("http://studio.local:8880/v1", p, false), null);
		assert.equal(endpointProblem("https://192.168.1.5/v1", p, true), null);
	}
});

test("endpointProblem: iOS refuses plain http to a numeric address, Android does not", () => {
	for (const p of [IPHONE, IPAD]) {
		assert.equal(endpointProblem("http://192.168.1.5:8880/v1", p, false), IOS_HTTP_IP);
		assert.equal(endpointProblem("http://100.64.0.9:8880/v1", p, false), IOS_HTTP_IP);
		assert.equal(endpointProblem("http://[fe80::1]:8880/v1", p, false), IOS_HTTP_IP);
		assert.equal(endpointProblem("http://8.8.8.8/v1", p, true), IOS_HTTP_IP);
		assert.equal(endpointProblem("https://192.168.1.5/v1", p, false), null);
	}
	assert.equal(endpointProblem("http://192.168.1.5:8880/v1", ANDROID, true), null);
	assert.equal(endpointProblem("http://example.com/v1", ANDROID, true), NOT_ENCRYPTED);
});

test("endpointProblem: protocols and garbage never throw", () => {
	assert.equal(endpointProblem("ftp://localhost/v1", MAC, false), "The address must start with http:// or https://.");
	assert.equal(endpointProblem("file:///v1", MAC, false), "This is not a full address. Start it with http:// or https://.");
	assert.equal(endpointProblem("http://", MAC, false), "Add the server's address after http://.");
	assert.equal(endpointProblem("HTTPS:/", MAC, false), "Add the server's address after https://.");
	assert.equal(endpointProblem("localhost:8880", MAC, false), "This is not a full address. Start it with http:// or https://.");
	const odds: unknown[] = ["", "   ", "localhost:8880", "not a url", "http://", "http://[zz]/", null, undefined, 42, {}];
	for (const odd of odds) {
		const out = endpointProblem(odd as string, MAC, true);
		assert.equal(typeof out, "string", JSON.stringify(odd));
	}
	assert.equal(typeof endpointProblem("http://example.com", null as unknown as PlatformInfo, true), "string");
});

/* ── resolveProfile ───────────────────────────────────────────────────────── */

function profileOf(env: EngineEnv, lang: string): ServerProfile {
	const r = resolveProfile(env, lang);
	assert.ok(r.ok, r.ok ? "" : `${r.reason}: ${r.message}`);
	return r.profile;
}

function openrouterDevice(withCatalogue = true): FakeDevice {
	const d = fakeDevice({ source: "openrouter", openrouterKeyId: "openrouter-key" });
	if (withCatalogue) d.store.writeCache("openrouter-models", parsed());
	return d;
}

test("resolveProfile: OpenRouter default model before any catalogue fetch", () => {
	const d = openrouterDevice(false);
	const { env, secretReads } = makeEnv(d);
	assert.deepEqual(resolveProfile(env, "en-GB"), {
		ok: true,
		profile: {
			source: "openrouter",
			label: "Kokoro 82M",
			speechUrl: "https://openrouter.ai/api/v1/audio/speech",
			captionUrl: null,
			keyId: "openrouter-key",
			model: "hexgrad/kokoro-82m",
			voice: "af_heart",
			format: "mp3",
			pcmRate: null,
			wordTimestamps: true,
			maxChars: 1000,
			bracketSwap: false,
			extra: {},
			paid: true,
			local: false,
		},
	});
	assert.deepEqual(secretReads, []);
});

test("resolveProfile: OpenRouter Kokoro voice from the book language", () => {
	const { env } = makeEnv(openrouterDevice());
	const cases: [string, string][] = [["fr", "ff_siwis"], ["ja", "jf_alpha"], ["zh-CN", "zf_xiaobei"], ["pt-BR", "pf_dora"], ["de", "af_heart"], ["und", "af_heart"]];
	for (const [lang, voice] of cases) assert.equal(profileOf(env, lang).voice, voice, lang);
});

test("resolveProfile: OpenRouter voice choice order: language, then *, then default", () => {
	const d = openrouterDevice();
	const { env } = makeEnv(d, { openrouterVoices: { fr: "ff_siwis", en: "", "*": "bm_george" } });
	assert.equal(profileOf(env, "fr-CA").voice, "ff_siwis");
	assert.equal(profileOf(env, "en").voice, "bm_george");
	assert.equal(profileOf(env, "it").voice, "bm_george");
	const { env: plain } = makeEnv(d, { openrouterVoices: { fr: "ff_siwis" } });
	assert.equal(profileOf(plain, "it").voice, "if_sara");
	// A voice from another model is not in this model's list: the default replaces it.
	const { env: stale } = makeEnv(d, { openrouterVoices: { en: "george" } });
	assert.equal(profileOf(stale, "en").voice, "af_heart");
});

test("resolveProfile: OpenRouter models with other formats, rules and prices", () => {
	const d = openrouterDevice();
	const heygen = profileOf(makeEnv(d, { openrouterModel: "heygen/heygen-voice-1-turbo" }).env, "en");
	assert.equal(heygen.format, "pcm");
	assert.equal(heygen.pcmRate, 44100);
	assert.equal(heygen.voice, "nadine");
	assert.equal(heygen.bracketSwap, true);
	assert.equal(heygen.wordTimestamps, true);
	assert.equal(heygen.maxChars, 1000);
	assert.equal(heygen.label, "HeyGen Voice Turbo");

	const gemini = profileOf(makeEnv(d, { openrouterModel: "google/gemini-3.8-flash-tts" }).env, "en");
	assert.equal(gemini.format, "wav");
	assert.equal(gemini.pcmRate, null);
	assert.equal(gemini.wordTimestamps, false);

	const free = makeEnv(d, { openrouterModel: "fish-audio/s3-pro:free", openrouterVoices: { "*": "my-fish-voice" } }).env;
	assert.equal(profileOf(free, "en").paid, false);
	assert.equal(profileOf(free, "en").voice, "my-fish-voice");
	assert.equal(profileOf(free, "en").bracketSwap, true);
	assert.equal(profileOf(free, "en").maxChars, 1000);
	assert.equal(profileOf(makeEnv(d, { openrouterModel: "fish-audio/s3-pro" }).env, "en").voice, null);

	const qwen = profileOf(makeEnv(d, { openrouterModel: "qwen/qwen-audio-3.1-tts-next", openrouterVoices: { "*": "x" } }).env, "en");
	assert.equal(qwen.voice, null);
	assert.equal(qwen.format, "mp3");
	assert.equal(qwen.paid, true);
});

test("resolveProfile: OpenRouter model missing from the catalogue", () => {
	const d = openrouterDevice();
	const p = profileOf(makeEnv(d, { openrouterModel: "acme/new-voice", openrouterVoices: { en: "nova" } }).env, "en");
	assert.deepEqual(p, {
		source: "openrouter",
		label: "acme/new-voice",
		speechUrl: "https://openrouter.ai/api/v1/audio/speech",
		captionUrl: null,
		keyId: "openrouter-key",
		model: "acme/new-voice",
		voice: "nova",
		format: "mp3",
		pcmRate: null,
		wordTimestamps: false,
		maxChars: 1000,
		bracketSwap: false,
		extra: {},
		paid: true,
		local: false,
	});
	assert.equal(profileOf(makeEnv(d, { openrouterModel: "acme/new-voice" }).env, "en").voice, null);
	assert.equal(profileOf(makeEnv(d, { openrouterModel: "fish-audio/s9" }).env, "en").bracketSwap, true);
});

test("resolveProfile: OpenRouter failures", () => {
	const noKey = fakeDevice({ source: "openrouter", openrouterKeyId: "" });
	assert.deepEqual(resolveProfile(makeEnv(noKey).env, "en"), { ok: false, reason: "no-key", message: "Add an OpenRouter API key in Read aloud settings." });
	assert.deepEqual(resolveProfile(makeEnv(openrouterDevice(), { openrouterModel: "  " }).env, "en"),
		{ ok: false, reason: "no-model", message: "Choose an OpenRouter model in Read aloud settings." });
	assert.deepEqual(resolveProfile(makeEnv(fakeDevice({ source: "system" })).env, "en"),
		{ ok: false, reason: "unsupported", message: "System voices do not use a speech server." });
});

function localDevice(local: Partial<DeviceSettings["local"]>): FakeDevice {
	return fakeDevice({ source: "local", local: { ...clone(DEFAULT_DEVICE.local), ...local } });
}

test("resolveProfile: Kokoro-FastAPI preset", () => {
	const { env, secretReads } = makeEnv(localDevice({}));
	assert.deepEqual(resolveProfile(env, "en-US"), {
		ok: true,
		profile: {
			source: "local",
			label: "Kokoro",
			speechUrl: "http://localhost:8880/v1/audio/speech",
			captionUrl: "http://localhost:8880/dev/captioned_speech",
			keyId: "",
			model: "kokoro",
			voice: "af_heart",
			format: "mp3",
			pcmRate: null,
			wordTimestamps: true,
			maxChars: 1000,
			bracketSwap: false,
			extra: { stream: false, lang_code: "a" },
			paid: false,
			local: true,
		},
	});
	assert.deepEqual(secretReads, []);
	assert.equal(LOCAL_PRESETS.kokoro.endpoint, DEFAULT_DEVICE.local.endpoint);
});

test("resolveProfile: Kokoro lang_code follows the voice prefix, else the language", () => {
	const fr = profileOf(makeEnv(localDevice({})).env, "fr");
	assert.equal(fr.voice, "ff_siwis");
	assert.deepEqual(fr.extra, { stream: false, lang_code: "f" });
	const british = profileOf(makeEnv(localDevice({ voices: { en: "bf_emma" } })).env, "en");
	assert.deepEqual(british.extra, { stream: false, lang_code: "b" });
	const mixed = profileOf(makeEnv(localDevice({ voices: { "*": "jm_kumo" } })).env, "en");
	assert.equal(mixed.voice, "jm_kumo");
	assert.deepEqual(mixed.extra, { stream: false, lang_code: "j" });
	const custom = makeEnv(localDevice({ voices: { "*": "af_heart+af_bella" } })).env;
	assert.deepEqual(profileOf(custom, "en-GB").extra, { stream: false, lang_code: "b" });
	assert.deepEqual(profileOf(custom, "en").extra, { stream: false, lang_code: "a" });
	assert.deepEqual(profileOf(custom, "es").extra, { stream: false, lang_code: "e" });
	assert.deepEqual(profileOf(custom, "de").extra, { stream: false });
});

test("resolveProfile: Kokoro address on the network, with a key and a trailing path", () => {
	const d = localDevice({ endpoint: " http://192.168.1.20:8880/v1/audio/speech/ ", apiKeyId: "kokoro-key" });
	const { env, secretReads } = makeEnv(d);
	const p = profileOf(env, "en");
	assert.equal(p.speechUrl, "http://192.168.1.20:8880/v1/audio/speech");
	assert.equal(p.captionUrl, "http://192.168.1.20:8880/dev/captioned_speech");
	assert.equal(p.keyId, "kokoro-key");
	assert.equal(p.local, true);
	assert.deepEqual(secretReads, []);
	const remote = profileOf(makeEnv(localDevice({ endpoint: "https://tts.example.com/v1" })).env, "en");
	assert.equal(remote.local, false);
	assert.equal(remote.captionUrl, "https://tts.example.com/dev/captioned_speech");
});

test("resolveProfile: Ollama preset", () => {
	const { env } = makeEnv(localDevice({ preset: "ollama", endpoint: "http://localhost:11434/v1", model: "phonon" }));
	assert.deepEqual(profileOf(env, "en"), {
		source: "local",
		label: "phonon",
		speechUrl: "http://localhost:11434/v1/audio/speech",
		captionUrl: null,
		keyId: "",
		model: "phonon",
		voice: null,
		format: "wav",
		pcmRate: null,
		wordTimestamps: false,
		maxChars: 1000,
		bracketSwap: false,
		extra: {},
		paid: false,
		local: true,
	});
	const voiced = makeEnv(localDevice({ preset: "ollama", endpoint: "http://localhost:11434/v1", model: "phonon", voices: { en: "nova" } })).env;
	assert.equal(profileOf(voiced, "en-GB").voice, "nova");
	assert.equal(profileOf(voiced, "fr").voice, null);
});

test("resolveProfile: Custom preset formats", () => {
	const base = { preset: "custom" as const, endpoint: "http://127.0.0.1:8899/v1", model: "say" };
	const auto = profileOf(makeEnv(localDevice({ ...base, format: "auto" })).env, "en");
	assert.equal(auto.format, "mp3");
	assert.equal(auto.pcmRate, null);
	assert.equal(auto.voice, null);
	assert.equal(auto.captionUrl, null);
	assert.equal(auto.wordTimestamps, false);
	assert.deepEqual(auto.extra, {});
	assert.equal(auto.label, "say");
	assert.equal(profileOf(makeEnv(localDevice({ ...base, format: "mp3" })).env, "en").format, "mp3");
	assert.equal(profileOf(makeEnv(localDevice({ ...base, format: "wav" })).env, "en").format, "wav");
	const pcm = profileOf(makeEnv(localDevice({ ...base, format: "pcm" })).env, "en");
	assert.equal(pcm.format, "pcm");
	assert.equal(pcm.pcmRate, 24000);
	assert.equal(profileOf(makeEnv(localDevice({ ...base, voices: { "*": "Samantha" } })).env, "en").voice, "Samantha");
});

test("resolveProfile: local failures", () => {
	const env = (local: Partial<DeviceSettings["local"]>, platform: PlatformInfo = MAC): EngineEnv => makeEnv(localDevice(local), {}, platform).env;
	assert.deepEqual(resolveProfile(env({ endpoint: "  " }), "en"),
		{ ok: false, reason: "no-endpoint", message: "Enter the address of your speech server in Read aloud settings." });
	assert.deepEqual(resolveProfile(env({ endpoint: "/audio/speech" }), "en"),
		{ ok: false, reason: "no-endpoint", message: "Enter the address of your speech server in Read aloud settings." });
	assert.deepEqual(resolveProfile(env({ endpoint: "ftp://localhost/v1" }), "en"),
		{ ok: false, reason: "bad-endpoint", message: "The address must start with http:// or https://." });
	assert.deepEqual(resolveProfile(env({}, IPHONE), "en"), { ok: false, reason: "bad-endpoint", message: PHONE_LOCALHOST });
	assert.deepEqual(resolveProfile(env({ endpoint: "http://192.168.1.5:8880/v1" }, IPAD), "en"), { ok: false, reason: "bad-endpoint", message: IOS_HTTP_IP });
	assert.deepEqual(resolveProfile(env({ endpoint: "http://tts.example.com/v1", apiKeyId: "k" }), "en"), { ok: false, reason: "bad-endpoint", message: NOT_ENCRYPTED });
	assert.equal(resolveProfile(env({ endpoint: "http://tts.example.com/v1" }), "en").ok, true);
	assert.deepEqual(resolveProfile(env({ model: " " }), "en"),
		{ ok: false, reason: "no-model", message: "Enter the model name of your speech server in Read aloud settings." });
	assert.equal(resolveProfile(env({}, ANDROID), "en").ok, false);
	assert.equal(resolveProfile(env({ endpoint: "http://studio.local:8880/v1" }, IPHONE), "en").ok, true);
});

/* ── Catalogue cache ──────────────────────────────────────────────────────── */

test("cachedOpenRouterModels: built-in list, then the device cache of any age", () => {
	const d = fakeDevice();
	assert.deepEqual(cachedOpenRouterModels(d.store), BUILTIN_MODELS);
	assert.notEqual(cachedOpenRouterModels(d.store), BUILTIN_MODELS);

	const old = fakeDevice();
	old.cache.set("openrouter-models", { at: Date.now() - 30 * 24 * HOUR, value: parsed() });
	assert.equal(parsed().length, 8);
	assert.equal(cachedOpenRouterModels(old.store).length, liveOnRealDate(parsed()));

	const junk = fakeDevice();
	junk.cache.set("openrouter-models", { at: Date.now(), value: [{ id: "x" }, 5, null] });
	assert.deepEqual(cachedOpenRouterModels(junk.store), BUILTIN_MODELS);
	const notList = fakeDevice();
	notList.cache.set("openrouter-models", { at: Date.now(), value: { data: [] } });
	assert.deepEqual(cachedOpenRouterModels(notList.store), BUILTIN_MODELS);
});

test("loadOpenRouterModels: fetches both lists without a key, stores them, then serves memory", async () => {
	const d = fakeDevice();
	const t = fakeTransport(catalogueAnswer);
	const list = await loadOpenRouterModels(t.transport, d.store);
	assert.ok(findModel(list, "hexgrad/kokoro-82m"));
	assert.ok(findModel(list, "heygen/heygen-voice-1-turbo"));
	assert.deepEqual(t.calls.map((c) => c.url).sort(), [MODELS_URL, SPEECH_URL].sort());
	for (const c of t.calls) {
		assert.equal(c.method, "GET");
		assert.equal(c.timeoutMs, 15000);
		assert.equal(c.body, undefined);
		assert.ok(!c.headers || Object.keys(c.headers).length === 0, "no headers");
	}
	assert.equal(d.writes, 1);
	assert.deepEqual(d.cache.get("openrouter-models")?.value, list);
	assert.deepEqual(cachedOpenRouterModels(d.store), list);

	const again = await loadOpenRouterModels(t.transport, d.store);
	assert.deepEqual(again, list);
	assert.equal(t.calls.length, 2);

	const forced = await loadOpenRouterModels(t.transport, d.store, true);
	assert.deepEqual(forced, list);
	assert.equal(t.calls.length, 4);
	assert.equal(d.writes, 2);
});

test("loadOpenRouterModels: a fresh device cache needs no fetch", async () => {
	const d = fakeDevice();
	d.cache.set("openrouter-models", { at: Date.now() - 2 * HOUR, value: parsed() });
	const t = fakeTransport(catalogueAnswer);
	const list = await loadOpenRouterModels(t.transport, d.store);
	assert.equal(list.length, liveOnRealDate(parsed()));
	assert.equal(t.calls.length, 0);
	assert.equal(d.writes, 0);
});

test("loadOpenRouterModels: a stale device cache is served at once and refreshed", async () => {
	const d = fakeDevice();
	const stale = parsed().slice(0, 2);
	d.cache.set("openrouter-models", { at: Date.now() - 25 * HOUR, value: stale });
	assert.equal(cachedOpenRouterModels(d.store).length, 2);
	const t = fakeTransport(catalogueAnswer);
	const list = await loadOpenRouterModels(t.transport, d.store);
	assert.equal(t.calls.length, 2);
	assert.ok(list.length > 2);
	assert.equal(cachedOpenRouterModels(d.store).length, list.length);
	assert.equal(d.writes, 1);
});

test("loadOpenRouterModels: failures keep the cached list, else the built-in one, and never reject", async () => {
	const failures: ((req: HttpRequest) => Promise<HttpResponse>)[] = [
		() => Promise.reject(new Error("offline")),
		() => Promise.reject(Object.assign(new Error("slow"), { name: "TimeoutError" })),
		() => Promise.resolve(ok({ error: "nope" }, 500)),
		(req) => req.url === SPEECH_URL ? Promise.resolve(ok(SPEECH)) : Promise.resolve(ok("", 429)),
		() => Promise.resolve(ok("<html>not json</html>")),
		() => Promise.resolve(ok({ data: [] })),
		() => { throw new Error("sync throw"); },
	];
	for (const answer of failures) {
		const empty = fakeDevice();
		const t = fakeTransport(answer);
		assert.deepEqual(await loadOpenRouterModels(t.transport, empty.store), BUILTIN_MODELS);
		assert.equal(empty.writes, 0);

		const old = fakeDevice();
		const stale = parsed().slice(0, 3);
		old.cache.set("openrouter-models", { at: Date.now() - 48 * HOUR, value: stale });
		const t2 = fakeTransport(answer);
		assert.deepEqual(await loadOpenRouterModels(t2.transport, old.store), stale);
		assert.equal(old.writes, 0);
		assert.deepEqual(old.cache.get("openrouter-models")?.value, stale);
	}
});

test("loadOpenRouterModels: one fetch at a time, shared by every caller", async () => {
	const d = fakeDevice();
	const pending: (() => void)[] = [];
	const t = fakeTransport((req) => new Promise((resolve, reject) => {
		pending.push(() => { catalogueAnswer(req).then(resolve, reject); });
	}));
	const a = loadOpenRouterModels(t.transport, d.store);
	const b = loadOpenRouterModels(t.transport, d.store);
	const c = loadOpenRouterModels(t.transport, d.store, true);
	assert.equal(a, b);
	assert.equal(a, c);
	assert.equal(t.calls.length, 2);
	for (const go of pending) go();
	const [la, lb] = await Promise.all([a, b]);
	assert.deepEqual(la, lb);
	assert.equal(d.writes, 1);
	// Finished: a forced call fetches again.
	const next = loadOpenRouterModels(t.transport, d.store, true);
	assert.notEqual(next, a);
	assert.equal(t.calls.length, 4);
	for (const go of pending.slice(2)) go();
	assert.deepEqual(await next, la);
});

test("loadOpenRouterModels: a refreshed list feeds resolveProfile", async () => {
	const d = fakeDevice({ source: "openrouter", openrouterKeyId: "openrouter-key" });
	const { env } = makeEnv(d, { openrouterModel: "heygen/heygen-voice-1-turbo" });
	assert.equal(profileOf(env, "en").format, "mp3");
	await loadOpenRouterModels(fakeTransport(catalogueAnswer).transport, d.store);
	assert.equal(profileOf(env, "en").format, "pcm");
});

/* ── listLocalVoices ──────────────────────────────────────────────────────── */

test("listLocalVoices: Kokoro-FastAPI list of names or objects", async () => {
	const d = localDevice({});
	const { env, secretReads } = makeEnv(d);
	const t = fakeTransport(() => Promise.resolve(ok({ voices: ["af_heart", "bm_george", "af_heart", 3, "custom_mix"] })));
	assert.deepEqual(await listLocalVoices(t.transport, env), [
		{ id: "af_heart", name: "Heart (US English, female)", lang: "en-US" },
		{ id: "bm_george", name: "George (UK English, male)", lang: "en-GB" },
		{ id: "custom_mix", name: "custom_mix", lang: "" },
	]);
	assert.equal(t.calls.length, 1);
	assert.equal(t.calls[0].url, "http://localhost:8880/v1/audio/voices");
	assert.equal(t.calls[0].method, "GET");
	assert.deepEqual(t.calls[0].headers, {});
	assert.deepEqual(secretReads, []);

	const objects = fakeTransport(() => Promise.resolve(ok({ voices: [{ id: "ff_siwis", name: "Siwis" }, { name: "jm_kumo" }, { id: "x", lang: "de" }, {}] })));
	assert.deepEqual(await listLocalVoices(objects.transport, env), [
		{ id: "ff_siwis", name: "Siwis", lang: "fr" },
		{ id: "jm_kumo", name: "jm_kumo", lang: "ja" },
		{ id: "x", name: "x", lang: "de" },
	]);
});

test("listLocalVoices: key only to an address that may carry it", async () => {
	const t = fakeTransport(() => Promise.resolve(ok({ voices: ["af_heart"] })));
	const local = makeEnv(localDevice({ apiKeyId: "kokoro-key" }));
	await listLocalVoices(t.transport, local.env);
	assert.deepEqual(t.calls[0].headers, { Authorization: "Bearer test-key-not-real" });
	assert.deepEqual(local.secretReads, ["kokoro-key"]);

	const remote = makeEnv(localDevice({ preset: "custom", endpoint: "http://tts.example.com/v1", model: "m", apiKeyId: "kokoro-key" }));
	await listLocalVoices(t.transport, remote.env);
	assert.deepEqual(t.calls[1].headers, {});
	assert.deepEqual(remote.secretReads, []);
});

test("listLocalVoices: never rejects; [] for Ollama, bad addresses and failures", async () => {
	const never = fakeTransport(() => Promise.reject(new Error("must not be called")));
	assert.deepEqual(await listLocalVoices(never.transport, makeEnv(localDevice({ preset: "ollama", endpoint: "http://localhost:11434/v1" })).env), []);
	assert.deepEqual(await listLocalVoices(never.transport, makeEnv(localDevice({ endpoint: "" })).env), []);
	assert.deepEqual(await listLocalVoices(never.transport, makeEnv(localDevice({}), {}, IPHONE).env), []);
	assert.equal(never.calls.length, 0);

	const env = makeEnv(localDevice({})).env;
	for (const answer of [
		() => Promise.reject(new Error("refused")),
		() => Promise.resolve(ok({ detail: "Not Found" }, 404)),
		() => Promise.resolve(ok("not json")),
		() => Promise.resolve(ok({ voices: "af_heart" })),
		() => { throw new Error("sync"); },
	]) {
		assert.deepEqual(await listLocalVoices(fakeTransport(answer).transport, env), []);
	}
	// A bare array is accepted from a custom server.
	const custom = makeEnv(localDevice({ preset: "custom", endpoint: "http://127.0.0.1:8899/v1", model: "say" })).env;
	assert.deepEqual(await listLocalVoices(fakeTransport(() => Promise.resolve(ok(["Samantha"]))).transport, custom),
		[{ id: "Samantha", name: "Samantha", lang: "" }]);
});
