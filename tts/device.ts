// reader-aloud: settings that belong to this device, kept in Obsidian's vault-scoped local storage.
// Nothing here is written to data.json, so keys and voices never sync to another device.

import { Platform } from "obsidian";
import type { App } from "obsidian";
import { LOCAL_PRESETS as PRESET_INFO } from "./catalog";
import { DEFAULT_DEVICE, DEFAULT_READ_ALOUD, RATE_MAX, RATE_MIN } from "./types";
import type {
	DeviceSettings, DeviceStore, HighlightMode, LastStop, LocalPreset, LocalServerSettings,
	PlatformInfo, ReadAloudSettings, SystemVoiceRef, VoiceSource,
} from "./types";

const KEY_DEVICE = "reader-aloud:device";
const KEY_LAST_STOPS = "reader-aloud:last-stops";
const KEY_CACHE = "reader-aloud:cache:";
const MAX_LAST_STOPS = 200;

const HIGHLIGHT_MODES: readonly HighlightMode[] = ["both", "sentence", "off"];
const VOICE_SOURCES: readonly VoiceSource[] = ["system", "openrouter", "local"];
const LOCAL_PRESETS: readonly LocalPreset[] = ["kokoro", "ollama", "custom"];
const LOCAL_FORMATS: readonly LocalServerSettings["format"][] = ["auto", "mp3", "wav", "pcm"];

/* ── Platform ─────────────────────────────────────────────────────────────── */

export function platformInfo(): PlatformInfo {
	// iPadOS reports isIosApp too, so the app flags go first.
	let os: PlatformInfo["os"];
	if (Platform.isIosApp) os = "ios";
	else if (Platform.isAndroidApp) os = "android";
	else if (Platform.isMacOS) os = "mac";
	else if (Platform.isWin) os = "win";
	else os = "linux";
	return { os, mobile: Platform.isMobile, phone: Platform.isPhone };
}

/* ── Normalisers ──────────────────────────────────────────────────────────── */

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNum(v: unknown): v is number {
	return typeof v === "number" && Number.isFinite(v);
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[]): v is T {
	return typeof v === "string" && (allowed as readonly string[]).includes(v);
}

function safeKey(k: string): boolean {
	return k !== "__proto__" && k !== "constructor" && k !== "prototype";
}

function stringRecord(v: unknown): Record<string, string> | null {
	if (!isObj(v)) return null;
	const out: Record<string, string> = {};
	for (const k of Object.keys(v)) {
		const value = v[k];
		if (safeKey(k) && typeof value === "string") out[k] = value;
	}
	return out;
}

function voiceRef(v: unknown): SystemVoiceRef | null {
	if (!isObj(v) || typeof v.name !== "string" || typeof v.lang !== "string") return null;
	const ref: SystemVoiceRef = { name: v.name, lang: v.lang };
	if (typeof v.uri === "string") ref.uri = v.uri;
	return ref;
}

function voiceRefRecord(v: unknown): Record<string, SystemVoiceRef> | null {
	if (!isObj(v)) return null;
	const out: Record<string, SystemVoiceRef> = {};
	for (const k of Object.keys(v)) {
		const ref = safeKey(k) ? voiceRef(v[k]) : null;
		if (ref) out[k] = ref;
	}
	return out;
}

function roundRate(rate: number): number {
	return Math.round(rate * 20) / 20;
}

function copyReadAloud(s: ReadAloudSettings): ReadAloudSettings {
	return { ...s, openrouterVoices: { ...s.openrouterVoices } };
}

function copyDevice(s: DeviceSettings): DeviceSettings {
	const systemVoices: Record<string, SystemVoiceRef> = {};
	for (const k of Object.keys(s.systemVoices)) systemVoices[k] = { ...s.systemVoices[k] };
	return { ...s, systemVoices, local: { ...s.local, voices: { ...s.local.voices } } };
}

export function normaliseReadAloud(raw: unknown): ReadAloudSettings {
	const out = copyReadAloud(DEFAULT_READ_ALOUD);
	if (!isObj(raw)) return out;
	if (oneOf(raw.highlight, HIGHLIGHT_MODES)) out.highlight = raw.highlight;
	if (typeof raw.autoTurn === "boolean") out.autoTurn = raw.autoTurn;
	if (typeof raw.skipFootnotes === "boolean") out.skipFootnotes = raw.skipFootnotes;
	if (isNum(raw.skipSeconds) && raw.skipSeconds >= 5 && raw.skipSeconds <= 60) out.skipSeconds = raw.skipSeconds;
	if (typeof raw.mediaKeys === "boolean") out.mediaKeys = raw.mediaKeys;
	if (typeof raw.keepAwake === "boolean") out.keepAwake = raw.keepAwake;
	if (typeof raw.openrouterModel === "string" && raw.openrouterModel.trim()) out.openrouterModel = raw.openrouterModel.trim();
	const voices = stringRecord(raw.openrouterVoices);
	if (voices) out.openrouterVoices = voices;
	return out;
}

function normaliseLocal(base: LocalServerSettings, raw: unknown): LocalServerSettings {
	const out: LocalServerSettings = { ...base, voices: { ...base.voices } };
	if (!isObj(raw)) return out;
	if (oneOf(raw.preset, LOCAL_PRESETS)) out.preset = raw.preset;
	if (typeof raw.endpoint === "string") out.endpoint = raw.endpoint;
	if (typeof raw.apiKeyId === "string") out.apiKeyId = raw.apiKeyId;
	if (typeof raw.model === "string") out.model = raw.model;
	const voices = stringRecord(raw.voices);
	if (voices) out.voices = voices;
	if (oneOf(raw.format, LOCAL_FORMATS)) out.format = raw.format;
	return out;
}

/** Valid fields of `raw` over a copy of `base`; anything invalid keeps the base value. */
function normaliseDeviceOnto(base: DeviceSettings, raw: unknown): DeviceSettings {
	const out = copyDevice(base);
	if (!isObj(raw)) return out;
	if (oneOf(raw.source, VOICE_SOURCES)) out.source = raw.source;
	if (isNum(raw.rate) && raw.rate >= RATE_MIN && raw.rate <= RATE_MAX) out.rate = roundRate(raw.rate);
	if (isNum(raw.volume) && raw.volume >= 0 && raw.volume <= 1) out.volume = raw.volume;
	const systemVoices = voiceRefRecord(raw.systemVoices);
	if (systemVoices) out.systemVoices = systemVoices;
	if (typeof raw.openrouterKeyId === "string") out.openrouterKeyId = raw.openrouterKeyId;
	if ("local" in raw) out.local = normaliseLocal(out.local, raw.local);
	if (typeof raw.useStream === "boolean") out.useStream = raw.useStream;
	if (typeof raw.priceNoticeShown === "boolean") out.priceNoticeShown = raw.priceNoticeShown;
	if (typeof raw.highlightNoticeShown === "boolean") out.highlightNoticeShown = raw.highlightNoticeShown;
	return out;
}

export function normaliseDevice(raw: unknown, platform: PlatformInfo): DeviceSettings {
	const base = copyDevice(DEFAULT_DEVICE);
	// Android's WebView has no speechSynthesis, so a system default would never speak.
	if (platform.os === "android") base.source = "openrouter";
	const out = normaliseDeviceOnto(base, raw);
	// localhost on a phone or tablet means the device itself: a preset's default address is wrong there.
	if (platform.mobile && LOCAL_PRESETS.some((p) => PRESET_INFO[p].endpoint && PRESET_INFO[p].endpoint === out.local.endpoint)) {
		out.local.endpoint = "";
	}
	return out;
}

/* ── Store ────────────────────────────────────────────────────────────────── */

function lastStopOf(v: unknown): LastStop | null {
	if (!isObj(v)) return null;
	const { spine, blockKey, char, fp, at } = v;
	if (!isNum(spine) || spine < 0 || Math.floor(spine) !== spine) return null;
	if (typeof blockKey !== "string" || !blockKey) return null;
	if (!isNum(char) || char < 0) return null;
	if (typeof fp !== "string" || !isNum(at)) return null;
	return { spine, blockKey, char, fp, at };
}

class LocalDeviceStore implements DeviceStore {
	private settings: DeviceSettings | null = null;
	private stops: Record<string, LastStop> | null = null;
	private listeners: Array<() => void> = [];

	constructor(private readonly app: App) {}

	get(): DeviceSettings {
		if (!this.settings) this.settings = normaliseDevice(this.load(KEY_DEVICE), platformInfo());
		return this.settings;
	}

	update(patch: Partial<DeviceSettings>): void {
		const next = normaliseDeviceOnto(this.get(), patch);
		this.settings = next;
		this.save(KEY_DEVICE, next);
		for (const listener of this.listeners.slice()) {
			try {
				listener();
			} catch (e) {
				console.error("Reader Aloud: device settings listener failed", e);
			}
		}
	}

	lastStop(bookPath: string): LastStop | null {
		const stops = this.allStops();
		return Object.prototype.hasOwnProperty.call(stops, bookPath) ? { ...stops[bookPath] } : null;
	}

	setLastStop(bookPath: string, stop: LastStop | null): void {
		if (!safeKey(bookPath)) return;
		const stops = this.allStops();
		if (stop) {
			const valid = lastStopOf(stop);
			if (!valid) return;
			stops[bookPath] = valid;
		} else {
			if (!Object.prototype.hasOwnProperty.call(stops, bookPath)) return;
			delete stops[bookPath];
		}
		const paths = Object.keys(stops);
		if (paths.length > MAX_LAST_STOPS) {
			paths.sort((a, b) => stops[a].at - stops[b].at);
			for (const path of paths.slice(0, paths.length - MAX_LAST_STOPS)) delete stops[path];
		}
		this.save(KEY_LAST_STOPS, stops);
	}

	readCache<T>(key: string, maxAgeMs: number): T | null {
		const raw = this.load(KEY_CACHE + key);
		if (!isObj(raw) || !isNum(raw.at) || !("value" in raw)) return null;
		if (Date.now() - raw.at > maxAgeMs) return null;
		return raw.value as T;
	}

	writeCache<T>(key: string, value: T): void {
		this.save(KEY_CACHE + key, { at: Date.now(), value });
	}

	onChange(listener: () => void): () => void {
		this.listeners.push(listener);
		return () => {
			this.listeners = this.listeners.filter((l) => l !== listener);
		};
	}

	dispose(): void {
		this.listeners = [];
	}

	private allStops(): Record<string, LastStop> {
		if (!this.stops) {
			const stops: Record<string, LastStop> = {};
			const raw = this.load(KEY_LAST_STOPS);
			if (isObj(raw)) {
				for (const path of Object.keys(raw)) {
					const stop = safeKey(path) ? lastStopOf(raw[path]) : null;
					if (stop) stops[path] = stop;
				}
			}
			this.stops = stops;
		}
		return this.stops;
	}

	private load(key: string): unknown {
		try {
			return this.app.loadLocalStorage(key) as unknown;
		} catch (e) {
			console.warn("Reader Aloud: could not read device storage", e);
			return null;
		}
	}

	private save(key: string, value: unknown): void {
		try {
			this.app.saveLocalStorage(key, value);
		} catch (e) {
			console.warn("Reader Aloud: could not write device storage", e);
		}
	}
}

const stores = new Map<App, LocalDeviceStore>();

export function deviceStore(app: App): DeviceStore {
	let store = stores.get(app);
	if (!store) {
		store = new LocalDeviceStore(app);
		stores.set(app, store);
	}
	return store;
}

export function disposeDeviceStore(): void {
	for (const store of stores.values()) store.dispose();
	stores.clear();
}
