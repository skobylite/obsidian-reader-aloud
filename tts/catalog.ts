// reader-aloud: OpenRouter catalogue, local server presets, endpoint checks and request profiles.
// No DOM and no runtime Obsidian import, so Node tests can load this file.

import { primaryLang } from "./text";
import { DEFAULT_OPENROUTER_MODEL } from "./types";
import type {
	DeviceStore, EngineEnv, LocalPreset, ModelInfo, ModelPricing, PlatformInfo, ProfileResult, RequestFormat,
	ServerProfile, Transport, VoiceInfo, VoiceRule,
} from "./types";

/* ── Constants ────────────────────────────────────────────────────────────── */

const SPEECH_MODELS_URL = "https://openrouter.ai/api/v1/audio/speech/models";
const MODELS_URL = "https://openrouter.ai/api/v1/models?output_modalities=speech";
const OPENROUTER_SPEECH_URL = "https://openrouter.ai/api/v1/audio/speech";
/** Answers without a key (401), so a request with no key shows that the service can be reached. */
export const OPENROUTER_PROBE_URL = "https://openrouter.ai/api/v1/key";
const CACHE_KEY = "openrouter-models";
const DAY_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15000;
const VOICES_TIMEOUT_MS = 10000;
/** Models that cannot take one sentence of a book are left out. */
const MIN_INPUT_CHARS = 400;
/** One clip stays under about 70 s (server-voices SER-21). */
const REQUEST_CHARS = 1000;
/** Speaking speed at rate 1, in characters an hour (CHARS_PER_SECOND x 3600). */
const CHARS_PER_HOUR = 54000;

/** Raw PCM rates, published per provider only (tts-guide: HeyGen 44.1 kHz, Gemini and Azure MAI 24 kHz). */
const PCM_RATES: readonly { prefix: string; rate: number }[] = [
	{ prefix: "heygen/", rate: 44100 },
	{ prefix: "google/", rate: 24000 },
	{ prefix: "microsoft/", rate: 24000 },
];
/** OpenAI-compatible local servers send 24 kHz mono PCM. */
const LOCAL_PCM_RATE = 24000;

/** The guide says this model returns a 400 when `voice` is set. */
const NO_VOICE_MODELS: readonly string[] = ["qwen/qwen-audio-3.1-tts-next"];

const KOKORO_VOICE_RE = /^([abefhijpz])([fm])_([a-z][a-z0-9]*)$/i;
const LOCALE_VOICE_RE = /^([a-z]{2,3}-[A-Z]{2})-/;

const KOKORO_LANGS: Record<string, { tag: string; label: string }> = {
	a: { tag: "en-US", label: "US English" },
	b: { tag: "en-GB", label: "UK English" },
	e: { tag: "es", label: "Spanish" },
	f: { tag: "fr", label: "French" },
	h: { tag: "hi", label: "Hindi" },
	i: { tag: "it", label: "Italian" },
	j: { tag: "ja", label: "Japanese" },
	p: { tag: "pt-BR", label: "Brazilian Portuguese" },
	z: { tag: "zh", label: "Chinese" },
};
/** Primary language subtag to Kokoro prefix letter. English uses "a" (af_heart). */
const KOKORO_PREFIX: Record<string, string> = { en: "a", es: "e", fr: "f", hi: "h", it: "i", ja: "j", pt: "p", zh: "z" };
const KOKORO_DEFAULT_VOICE = "af_heart";

/** Voices of hexgrad/kokoro-82m in the saved OpenRouter catalogue (30 Dec 2026). */
const KOKORO_VOICE_IDS: readonly string[] = [
	"af_alloy", "af_aoede", "af_bella", "af_heart", "af_jessica", "af_kore", "af_nicole", "af_nova", "af_river",
	"af_sarah", "af_sky", "am_adam", "am_echo", "am_eric", "am_fenrir", "am_liam", "am_michael", "am_onyx",
	"am_puck", "am_santa", "bf_alice", "bf_emma", "bf_isabella", "bf_lily", "bm_daniel", "bm_fable", "bm_george",
	"bm_lewis", "ef_dora", "em_alex", "em_santa", "ff_siwis", "hf_alpha", "hf_beta", "hm_omega", "hm_psi",
	"if_sara", "im_nicola", "jf_alpha", "jf_gongitsune", "jf_nezumi", "jf_tebukuro", "jm_kumo", "pf_dora",
	"pm_alex", "pm_santa", "zf_xiaobei", "zf_xiaoni", "zf_xiaoxiao", "zf_xiaoyi", "zm_yunjian", "zm_yunxi",
	"zm_yunxia", "zm_yunyang",
];

/* ── Built-in models and local presets ────────────────────────────────────── */

const KOKORO_MODEL: ModelInfo = {
	id: DEFAULT_OPENROUTER_MODEL,
	name: "hexgrad: Kokoro 82M",
	formats: ["mp3"],
	pcmRate: null,
	wordTimestamps: true,
	maxChars: 10000,
	voiceRule: "required",
	voices: KOKORO_VOICE_IDS.map((id) => voiceInfo(id, true)),
	bracketTags: false,
	// $0.99 for a million characters.
	pricing: estimatePricing(DEFAULT_OPENROUTER_MODEL, 0.00000099, 0),
	expires: null,
};

export const BUILTIN_MODELS: readonly ModelInfo[] = [KOKORO_MODEL];

export const LOCAL_PRESETS: Record<LocalPreset, {
	label: string;
	endpoint: string;
	model: string;
	format: "mp3" | "wav";
	defaultVoice: string;
	note: string;
}> = {
	kokoro: { label: "Kokoro-FastAPI", endpoint: "http://localhost:8880/v1", model: "kokoro", format: "mp3", defaultVoice: "af_heart", note: "" },
	ollama: { label: "Ollama", endpoint: "http://localhost:11434/v1", model: "phonon", format: "wav", defaultVoice: "", note: "" },
	custom: { label: "Custom", endpoint: "", model: "", format: "mp3", defaultVoice: "", note: "" },
};

/* ── Small readers for untrusted JSON ─────────────────────────────────────── */

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function arr(v: unknown): unknown[] {
	return Array.isArray(v) ? v : [];
}

function str(v: unknown): string | null {
	return typeof v === "string" ? v : null;
}

function strings(v: unknown): string[] {
	const out: string[] = [];
	for (const x of arr(v)) if (typeof x === "string" && x && out.indexOf(x) < 0) out.push(x);
	return out;
}

function price(v: unknown): number | null {
	if (typeof v !== "string" && typeof v !== "number") return null;
	if (typeof v === "string" && !v.trim()) return null;
	const n = Number(v);
	return isFinite(n) && n >= 0 ? n : null;
}

function dataList(v: unknown): unknown[] {
	if (Array.isArray(v)) return v;
	return isObj(v) ? arr(v.data) : [];
}

/* ── Catalogue parsing ────────────────────────────────────────────────────── */

function isKokoroId(modelId: string): boolean {
	return modelId.toLowerCase().indexOf("kokoro") >= 0;
}

function kokoroLetter(voiceId: string): string | null {
	const m = KOKORO_VOICE_RE.exec(voiceId);
	return m ? m[1].toLowerCase() : null;
}

function voiceInfo(id: string, kokoro: boolean, fallbackLang = ""): VoiceInfo {
	if (kokoro) {
		const m = KOKORO_VOICE_RE.exec(id);
		if (m) {
			const lang = KOKORO_LANGS[m[1].toLowerCase()];
			const name = m[3].charAt(0).toUpperCase() + m[3].slice(1);
			const gender = m[2].toLowerCase() === "f" ? "female" : "male";
			return { id, name: `${name} (${lang.label}, ${gender})`, lang: lang.tag };
		}
	}
	const locale = LOCALE_VOICE_RE.exec(id);
	return { id, name: id, lang: locale ? locale[1] : fallbackLang };
}

function speechPart(modalities: unknown): Obj | null {
	for (const m of arr(modalities)) if (isObj(m) && m.type === "speech") return m;
	return null;
}

function params(entry: Obj): Obj {
	const speech = speechPart(entry.output_modalities);
	return speech && isObj(speech.supported_parameters) ? speech.supported_parameters : {};
}

function enumValues(param: unknown): string[] {
	return isObj(param) ? strings(param.values) : [];
}

function textLimits(entry: Obj): number[] {
	const out: number[] = [];
	for (const m of arr(entry.input_modalities)) {
		if (!isObj(m) || m.type !== "text") continue;
		const n = m.max_characters;
		if (typeof n === "number" && isFinite(n) && n > 0) out.push(n);
	}
	return out;
}

function pcmRateFor(modelId: string): number | null {
	for (const r of PCM_RATES) if (modelId.indexOf(r.prefix) === 0) return r.rate;
	return null;
}

function bracketTagsFor(modelId: string): boolean {
	return modelId.indexOf("fish-audio/") === 0 || modelId.indexOf("heygen/") === 0 || modelId === "elevenlabs/eleven-v3";
}

function round6(n: number): number {
	return Math.round(n * 1e6) / 1e6;
}

function estimatePricing(modelId: string, prompt: number | null, completion: number | null): ModelPricing {
	if (prompt === null || completion === null) return { hourlyUsd: null, free: false };
	if (prompt === 0 && completion === 0) return { hourlyUsd: 0, free: true };
	// Gemini: prompt per text token, completion per audio token (25 audio tokens a second).
	if (modelId.indexOf("google/") === 0) return { hourlyUsd: round6(prompt * 15000 + completion * 90000), free: false };
	if (prompt === 0) return { hourlyUsd: round6(completion * 3600), free: false };
	if (completion === 0) return { hourlyUsd: round6(prompt * CHARS_PER_HOUR), free: false };
	return { hourlyUsd: null, free: false };
}

function dateOnly(v: unknown): string | null {
	const s = str(v);
	return s && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

/** The date is the last day the model works. */
function expired(expires: string | null, today: string): boolean {
	return expires !== null && /^\d{4}-\d{2}-\d{2}$/.test(today) && expires < today;
}

function parseModel(entry: Obj, extra: Obj | null, today: string): ModelInfo | null {
	const id = str(entry.id);
	if (!id) return null;
	const top = params(entry);
	const endpoints = arr(entry.endpoints).filter(isObj);

	let listed = enumValues(top.response_format);
	if (!listed.length) for (const e of endpoints) for (const f of enumValues(params(e).response_format)) if (listed.indexOf(f) < 0) listed.push(f);
	const rate = pcmRateFor(id);
	const formats: RequestFormat[] = [];
	if (listed.indexOf("mp3") >= 0) formats.push("mp3");
	if (listed.indexOf("wav") >= 0) formats.push("wav");
	if (listed.indexOf("pcm") >= 0 && rate !== null) formats.push("pcm");
	if (!formats.length) return null;

	const limits = textLimits(entry);
	for (const e of endpoints) limits.push(...textLimits(e));
	const maxChars = limits.length ? Math.min(...limits) : null;
	if (maxChars !== null && maxChars < MIN_INPUT_CHARS) return null;

	const expires = dateOnly(extra ? extra.expiration_date : null);
	if (expired(expires, today)) return null;

	// The model-level list is merged by OpenRouter; endpoint lists can add to it.
	const kokoro = isKokoroId(id);
	const speech = speechPart(entry.output_modalities);
	const langs = speech ? strings(speech.languages) : [];
	const voiceIds = enumValues(top.voice);
	for (const e of endpoints) for (const v of enumValues(params(e).voice)) if (voiceIds.indexOf(v) < 0) voiceIds.push(v);
	for (const v of strings(extra ? extra.supported_voices : null)) if (voiceIds.indexOf(v) < 0) voiceIds.push(v);
	const voices = voiceIds.map((v) => voiceInfo(v, kokoro, langs.length === 1 ? langs[0] : ""));

	let voiceRule: VoiceRule;
	if (NO_VOICE_MODELS.indexOf(id) >= 0) voiceRule = "never";
	else if (voices.length && (!isObj(top.voice) || top.voice.type === "enum")) voiceRule = "required";
	else voiceRule = "optional";

	let wordTimestamps = enumValues(top.timestamp_granularities).indexOf("word") >= 0;
	for (const e of endpoints) if (enumValues(params(e).timestamp_granularities).indexOf("word") >= 0) wordTimestamps = true;

	const pricing = extra && isObj(extra.pricing)
		? estimatePricing(id, price(extra.pricing.prompt), price(extra.pricing.completion))
		: { hourlyUsd: null, free: false };

	return {
		id,
		name: str(entry.name) || (extra && str(extra.name)) || id,
		formats,
		pcmRate: formats.indexOf("pcm") >= 0 ? rate : null,
		wordTimestamps,
		maxChars,
		voiceRule,
		voices,
		bracketTags: bracketTagsFor(id),
		pricing,
		expires,
	};
}

export function parseOpenRouterCatalog(speechModels: unknown, models: unknown, today: string): ModelInfo[] {
	try {
		const extras: Record<string, Obj> = {};
		for (const m of dataList(models)) {
			if (isObj(m) && typeof m.id === "string") extras[m.id] = m;
		}
		const out: ModelInfo[] = [];
		const seen: Record<string, true> = {};
		for (const entry of dataList(speechModels)) {
			if (!isObj(entry)) continue;
			const id = str(entry.id);
			if (!id || seen[id]) continue;
			const model = parseModel(entry, Object.prototype.hasOwnProperty.call(extras, id) ? extras[id] : null, String(today));
			if (model) {
				seen[id] = true;
				out.push(model);
			}
		}
		return out;
	} catch {
		return [];
	}
}

/* ── Cache ────────────────────────────────────────────────────────────────── */

interface Memory {
	list: ModelInfo[];
	/** Null when the list came from the device cache. */
	fetchedAt: number | null;
}

// Keyed by store, so each app (and each test) has its own memory and its own fetch.
const memory = new WeakMap<DeviceStore, Memory>();
const inFlight = new WeakMap<DeviceStore, Promise<ModelInfo[]>>();

function todayString(): string {
	return new Date().toISOString().slice(0, 10);
}

const FORMATS: readonly string[] = ["mp3", "wav", "pcm"];
const RULES: readonly string[] = ["required", "optional", "never"];

function validModel(v: unknown): v is ModelInfo {
	if (!isObj(v) || typeof v.id !== "string" || !v.id || typeof v.name !== "string") return false;
	if (!Array.isArray(v.formats) || !v.formats.length) return false;
	for (const f of v.formats) if (typeof f !== "string" || FORMATS.indexOf(f) < 0) return false;
	if (v.pcmRate !== null && typeof v.pcmRate !== "number") return false;
	if (typeof v.wordTimestamps !== "boolean" || typeof v.bracketTags !== "boolean") return false;
	if (v.maxChars !== null && typeof v.maxChars !== "number") return false;
	if (typeof v.voiceRule !== "string" || RULES.indexOf(v.voiceRule) < 0) return false;
	if (!Array.isArray(v.voices)) return false;
	for (const x of v.voices) {
		if (!isObj(x) || typeof x.id !== "string" || typeof x.name !== "string" || typeof x.lang !== "string") return false;
	}
	const p = v.pricing;
	if (!isObj(p) || typeof p.free !== "boolean" || (p.hourlyUsd !== null && typeof p.hourlyUsd !== "number")) return false;
	return v.expires === null || typeof v.expires === "string";
}

function cleanList(raw: unknown): ModelInfo[] | null {
	if (!Array.isArray(raw)) return null;
	const today = todayString();
	const out: ModelInfo[] = [];
	for (const m of raw) if (validModel(m) && !expired(m.expires, today)) out.push(m);
	return out.length ? out : null;
}

function readDeviceCache(device: DeviceStore, maxAgeMs: number): ModelInfo[] | null {
	try {
		return cleanList(device.readCache<unknown>(CACHE_KEY, maxAgeMs));
	} catch {
		return null;
	}
}

/** Memory first, then the device cache of any age: an old list beats knowing only Kokoro. */
function knownList(device: DeviceStore): ModelInfo[] | null {
	const mem = memory.get(device);
	if (mem) return mem.list;
	const cached = readDeviceCache(device, Infinity);
	if (cached) memory.set(device, { list: cached, fetchedAt: null });
	return cached;
}

function freshList(device: DeviceStore): ModelInfo[] | null {
	const mem = memory.get(device);
	if (mem && mem.fetchedAt !== null && Date.now() - mem.fetchedAt < DAY_MS) return mem.list;
	const cached = readDeviceCache(device, DAY_MS);
	if (cached) memory.set(device, { list: cached, fetchedAt: null });
	return cached;
}

export function cachedOpenRouterModels(device: DeviceStore): ModelInfo[] {
	return (knownList(device) || BUILTIN_MODELS).slice();
}

function decodeJson(bytes: ArrayBuffer): unknown {
	return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

async function fetchJson(transport: Transport, url: string): Promise<unknown> {
	const res = await transport({ url, method: "GET", timeoutMs: FETCH_TIMEOUT_MS });
	if (res.status < 200 || res.status > 299) throw new Error(`HTTP ${res.status}`);
	return decodeJson(res.bytes);
}

export function loadOpenRouterModels(transport: Transport, device: DeviceStore, force?: boolean): Promise<ModelInfo[]> {
	const running = inFlight.get(device);
	if (running) return running;
	if (!force) {
		const fresh = freshList(device);
		if (fresh) return Promise.resolve(fresh.slice());
	}
	const run = (async (): Promise<ModelInfo[]> => {
		try {
			const [speech, models] = await Promise.all([fetchJson(transport, SPEECH_MODELS_URL), fetchJson(transport, MODELS_URL)]);
			const list = parseOpenRouterCatalog(speech, models, todayString());
			if (!list.length) throw new Error("empty catalogue");
			memory.set(device, { list, fetchedAt: Date.now() });
			try {
				device.writeCache(CACHE_KEY, list);
			} catch {
				// Storage full or unavailable: the memory copy still serves this session.
			}
			return list.slice();
		} catch {
			return cachedOpenRouterModels(device);
		} finally {
			inFlight.delete(device);
		}
	})();
	inFlight.set(device, run);
	return run;
}

/* ── Lookups and labels ───────────────────────────────────────────────────── */

export function findModel(models: readonly ModelInfo[], id: string): ModelInfo | null {
	for (const model of models) if (model.id === id) return model;
	return null;
}

function kokoroDefault(voices: readonly VoiceInfo[], lang: string): string {
	const letter = KOKORO_PREFIX[primaryLang(lang)];
	const ids = voices.length ? voices.map((v) => v.id) : KOKORO_VOICE_IDS;
	if (letter && letter !== "a") {
		for (const id of ids) if (kokoroLetter(id) === letter) return id;
	}
	if (ids.indexOf(KOKORO_DEFAULT_VOICE) >= 0) return KOKORO_DEFAULT_VOICE;
	return ids[0];
}

export function defaultVoiceFor(model: ModelInfo | null, modelId: string, lang: string): string | null {
	if (model && model.voiceRule === "never") return null;
	const voices = model ? model.voices : [];
	if (isKokoroId(modelId) || (model !== null && isKokoroId(model.id))) return kokoroDefault(voices, lang || "");
	if (!voices.length) return null;
	const want = (lang || "").toLowerCase();
	for (const v of voices) if (v.lang && v.lang.toLowerCase() === want) return v.id;
	const primary = primaryLang(want);
	for (const v of voices) if (v.lang && primaryLang(v.lang) === primary) return v.id;
	return voices[0].id;
}

export function hourlyCostLabel(model: ModelInfo | null): string {
	if (!model) return "no estimate";
	if (model.pricing.free) return "free, with daily limits";
	const usd = model.pricing.hourlyUsd;
	if (usd === null || !isFinite(usd)) return "no estimate";
	const cents = Math.round(usd * 100) / 100;
	return `about $${cents < 10 ? cents.toFixed(2) : Math.round(usd).toString()} an hour`;
}

/* ── Endpoints ────────────────────────────────────────────────────────────── */

export function normaliseEndpoint(url: string): string {
	if (typeof url !== "string") return "";
	let s = url.trim().replace(/\/+$/, "");
	if (/\/audio\/speech$/i.test(s)) s = s.slice(0, s.length - "/audio/speech".length).replace(/\/+$/, "");
	return s;
}

function bareHost(hostname: string): string {
	let h = String(hostname).trim().toLowerCase();
	if (h.charAt(0) === "[" && h.charAt(h.length - 1) === "]") h = h.slice(1, -1);
	if (h.charAt(h.length - 1) === ".") h = h.slice(0, -1);
	return h;
}

function ipv4(h: string): number[] | null {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
	if (!m) return null;
	const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
	for (const p of parts) if (p > 255) return null;
	return parts;
}

function localIpv4(p: number[]): boolean {
	return p[0] === 127 || p[0] === 10
		|| (p[0] === 172 && p[1] >= 16 && p[1] <= 31)
		|| (p[0] === 192 && p[1] === 168)
		|| (p[0] === 169 && p[1] === 254)
		|| (p[0] === 100 && p[1] >= 64 && p[1] <= 127);
}

function isIpv6(h: string): boolean {
	return h.indexOf(":") >= 0 && /^[0-9a-f:.]+$/.test(h);
}

/** An IPv4 address written inside IPv6 (::ffff:10.0.0.1). */
function mappedIpv4(h: string): number[] | null {
	const m = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(h);
	return m ? ipv4(m[1]) : null;
}

function isLoopback(hostname: string): boolean {
	const h = bareHost(hostname);
	if (h === "localhost" || /\.localhost$/.test(h)) return true;
	const v4 = ipv4(h) || mappedIpv4(h);
	if (v4) return v4[0] === 127;
	return h === "::1" || h === "0:0:0:0:0:0:0:1";
}

export function isLocalHost(hostname: string): boolean {
	if (typeof hostname !== "string") return false;
	const h = bareHost(hostname);
	if (!h) return false;
	if (h === "localhost" || /\.localhost$/.test(h) || /\.local$/.test(h)) return true;
	const v4 = ipv4(h) || mappedIpv4(h);
	if (v4) return localIpv4(v4);
	if (!isIpv6(h)) return false;
	if (h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
	const first = h.split(":")[0];
	if (!/^[0-9a-f]{1,4}$/.test(first)) return false;
	const word = parseInt(first, 16);
	// fe80::/10 link-local, fc00::/7 unique local.
	return (word & 0xffc0) === 0xfe80 || (word & 0xfe00) === 0xfc00;
}

function parseUrl(url: string): URL | null {
	try {
		return new URL(url);
	} catch {
		return null;
	}
}

export function endpointProblem(url: string, platform: PlatformInfo, sendsKey: boolean): string | null {
	const text = typeof url === "string" ? url.trim() : "";
	if (!text) return "Enter the address of your speech server.";
	const parsed = parseUrl(text);
	const scheme = /^(https?):\/*$/i.exec(text);
	if (scheme) return `Add the server's address after ${scheme[1].toLowerCase()}://.`;
	if (!parsed || !parsed.hostname) return "This is not a full address. Start it with http:// or https://.";
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "The address must start with http:// or https://.";
	const host = parsed.hostname;
	const mobile = !!platform && platform.mobile;
	if (mobile && isLoopback(host)) {
		return "On a phone or tablet, localhost means this device. Use your computer's address on the network.";
	}
	const bare = bareHost(host);
	if (platform && platform.os === "ios" && parsed.protocol === "http:" && (ipv4(bare) !== null || isIpv6(bare))) {
		return "iPhone and iPad block plain http to a numeric address. Use a .local name or https.";
	}
	if (parsed.protocol === "http:" && sendsKey && !isLocalHost(host)) {
		return "This address is not encrypted, so the key cannot be sent. Use https.";
	}
	return null;
}

/* ── Profiles ─────────────────────────────────────────────────────────────── */

function pick(map: Record<string, string> | undefined, lang: string): string | null {
	if (!map) return null;
	const own = map[primaryLang(lang || "und")];
	if (typeof own === "string" && own.trim()) return own.trim();
	const any = map["*"];
	return typeof any === "string" && any.trim() ? any.trim() : null;
}

function shortName(name: string): string {
	const i = name.indexOf(": ");
	return i >= 0 ? name.slice(i + 2) : name;
}

function kokoroLangCode(voice: string | null, lang: string): string | null {
	const letter = voice ? kokoroLetter(voice) : null;
	if (letter) return letter;
	const primary = primaryLang(lang || "und");
	if (primary === "en") return lang.toLowerCase() === "en-gb" ? "b" : "a";
	return KOKORO_PREFIX[primary] || null;
}

function openRouterProfile(env: EngineEnv, lang: string): ProfileResult {
	const modelId = (env.settings().openrouterModel || "").trim();
	if (!modelId) return { ok: false, reason: "no-model", message: "Choose an OpenRouter model in Read aloud settings." };
	const keyId = env.device.get().openrouterKeyId || "";
	if (!keyId) return { ok: false, reason: "no-key", message: "Add an OpenRouter API key in Read aloud settings." };

	const info = findModel(cachedOpenRouterModels(env.device), modelId);
	const rule: VoiceRule = info ? info.voiceRule : "required";
	let voice: string | null = null;
	if (rule !== "never") {
		const stored = pick(env.settings().openrouterVoices, lang);
		// A voice kept from another model would be refused; the model's list decides.
		const listed = !info || rule === "optional" || !info.voices.length || info.voices.some((v) => v.id === stored);
		voice = stored && listed ? stored : defaultVoiceFor(info, modelId, lang);
	}
	const format: RequestFormat = info ? info.formats[0] : "mp3";
	const profile: ServerProfile = {
		source: "openrouter",
		label: shortName(info ? info.name : modelId),
		speechUrl: OPENROUTER_SPEECH_URL,
		captionUrl: null,
		keyId,
		model: modelId,
		voice,
		format,
		pcmRate: format === "pcm" && info ? info.pcmRate : null,
		wordTimestamps: info ? info.wordTimestamps : false,
		maxChars: Math.min(info && info.maxChars !== null ? info.maxChars : REQUEST_CHARS, REQUEST_CHARS),
		bracketSwap: info ? info.bracketTags : bracketTagsFor(modelId),
		extra: {},
		paid: !(info && info.pricing.free),
		local: false,
	};
	return { ok: true, profile };
}

function localProfile(env: EngineEnv, lang: string): ProfileResult {
	const local = env.device.get().local;
	const endpoint = normaliseEndpoint(local.endpoint || "");
	if (!endpoint) return { ok: false, reason: "no-endpoint", message: "Enter the address of your speech server in Read aloud settings." };
	const keyId = local.apiKeyId || "";
	const problem = endpointProblem(endpoint, env.platform, !!keyId);
	if (problem) return { ok: false, reason: "bad-endpoint", message: problem };
	const model = (local.model || "").trim();
	if (!model) return { ok: false, reason: "no-model", message: "Enter the model name of your speech server in Read aloud settings." };

	const parsed = parseUrl(endpoint);
	const stored = pick(local.voices, lang);
	const base: ServerProfile = {
		source: "local",
		label: model,
		speechUrl: endpoint + "/audio/speech",
		captionUrl: null,
		keyId,
		model,
		voice: stored,
		format: "mp3",
		pcmRate: null,
		wordTimestamps: false,
		maxChars: REQUEST_CHARS,
		bracketSwap: false,
		extra: {},
		paid: false,
		local: parsed ? isLocalHost(parsed.hostname) : false,
	};

	if (local.preset === "kokoro") {
		const voice = stored || defaultVoiceFor(KOKORO_MODEL, "kokoro", lang);
		const code = kokoroLangCode(voice, lang);
		const extra: Record<string, unknown> = { stream: false };
		if (code) extra.lang_code = code;
		return {
			ok: true,
			profile: {
				...base,
				label: "Kokoro",
				captionUrl: parsed ? parsed.origin + "/dev/captioned_speech" : null,
				voice,
				format: LOCAL_PRESETS.kokoro.format,
				wordTimestamps: true,
				extra,
			},
		};
	}
	if (local.preset === "ollama") {
		return { ok: true, profile: { ...base, format: LOCAL_PRESETS.ollama.format, voice: stored || LOCAL_PRESETS.ollama.defaultVoice || null } };
	}
	const format: RequestFormat = local.format === "wav" || local.format === "pcm" ? local.format : "mp3";
	return { ok: true, profile: { ...base, format, pcmRate: format === "pcm" ? LOCAL_PCM_RATE : null } };
}

export function resolveProfile(env: EngineEnv, lang: string): ProfileResult {
	const source = env.device.get().source;
	if (source === "openrouter") return openRouterProfile(env, lang);
	if (source === "local") return localProfile(env, lang);
	return { ok: false, reason: "unsupported", message: "System voices do not use a speech server." };
}

/* ── Local voice lists ────────────────────────────────────────────────────── */

function parseVoiceList(raw: unknown, kokoro: boolean): VoiceInfo[] {
	const list = Array.isArray(raw) ? raw : isObj(raw) ? arr(raw.voices) : [];
	const out: VoiceInfo[] = [];
	const seen: Record<string, true> = {};
	for (const item of list) {
		let id: string | null = null;
		let name: string | null = null;
		let lang: string | null = null;
		if (typeof item === "string") id = item;
		else if (isObj(item)) {
			id = str(item.id) || str(item.name);
			name = str(item.name);
			lang = str(item.lang) || str(item.language);
		}
		if (!id || seen[id]) continue;
		seen[id] = true;
		const info = voiceInfo(id, kokoro);
		out.push({ id, name: name || info.name, lang: lang || info.lang });
	}
	return out;
}

export async function listLocalVoices(transport: Transport, env: EngineEnv): Promise<VoiceInfo[]> {
	try {
		const local = env.device.get().local;
		if (local.preset === "ollama") return [];
		const endpoint = normaliseEndpoint(local.endpoint || "");
		if (!endpoint || endpointProblem(endpoint, env.platform, false)) return [];
		const headers: Record<string, string> = {};
		if (local.apiKeyId && !endpointProblem(endpoint, env.platform, true)) {
			const secret = env.app.secretStorage.getSecret(local.apiKeyId);
			if (secret) headers.Authorization = `Bearer ${secret}`;
		}
		const res = await transport({ url: endpoint + "/audio/voices", method: "GET", headers, timeoutMs: VOICES_TIMEOUT_MS });
		if (res.status < 200 || res.status > 299) return [];
		return parseVoiceList(decodeJson(res.bytes), local.preset === "kokoro" || isKokoroId(local.model || ""));
	} catch {
		return [];
	}
}
