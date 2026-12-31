import assert from "node:assert/strict";
import { test } from "node:test";
import { Platform } from "obsidian";
import type { App } from "obsidian";
import { deviceStore, disposeDeviceStore, normaliseDevice, normaliseReadAloud, platformInfo } from "../tts/device";
import { DEFAULT_DEVICE, DEFAULT_READ_ALOUD } from "../tts/types";
import type { LastStop, PlatformInfo } from "../tts/types";

const MAC: PlatformInfo = { os: "mac", mobile: false, phone: false };
const ANDROID: PlatformInfo = { os: "android", mobile: true, phone: true };

const deviceSnapshot = JSON.stringify(DEFAULT_DEVICE);
const readAloudSnapshot = JSON.stringify(DEFAULT_READ_ALOUD);

function fakeApp(): { app: App; data: Map<string, string> } {
	const data = new Map<string, string>();
	const fake = {
		loadLocalStorage(key: string): unknown {
			const raw = data.get(key);
			return raw === undefined ? null : JSON.parse(raw) as unknown;
		},
		saveLocalStorage(key: string, value: unknown): void {
			if (value === null || value === undefined) data.delete(key);
			else data.set(key, JSON.stringify(value));
		},
	};
	return { app: fake as unknown as App, data };
}


/* ── normaliseReadAloud ───────────────────────────────────────────────────── */

test("normaliseReadAloud: non-objects give fresh defaults", () => {
	for (const raw of [undefined, null, 3, "x", [], true]) {
		const out = normaliseReadAloud(raw);
		assert.deepEqual(out, DEFAULT_READ_ALOUD);
		assert.notEqual(out, DEFAULT_READ_ALOUD);
		assert.notEqual(out.openrouterVoices, DEFAULT_READ_ALOUD.openrouterVoices);
	}
});

test("normaliseReadAloud: keeps valid fields", () => {
	const out = normaliseReadAloud({
		highlight: "sentence", autoTurn: false, skipFootnotes: false, skipSeconds: 30,
		mediaKeys: false, keepAwake: false, openrouterModel: "some/model", openrouterVoices: { en: "af_bella", "*": "am_adam" },
	});
	assert.deepEqual(out, {
		highlight: "sentence", autoTurn: false, skipFootnotes: false, skipSeconds: 30,
		mediaKeys: false, keepAwake: false, openrouterModel: "some/model", openrouterVoices: { en: "af_bella", "*": "am_adam" },
	});
});

test("normaliseReadAloud: drops bad types, out-of-range numbers and unknown keys", () => {
	const out = normaliseReadAloud({
		highlight: "rainbow", autoTurn: "yes", skipFootnotes: 1, skipSeconds: 4,
		mediaKeys: null, keepAwake: {}, openrouterModel: 42, openrouterVoices: { en: 5, fr: "ff_siwis", de: null },
		extra: "nope",
	});
	assert.deepEqual(out, { ...DEFAULT_READ_ALOUD, openrouterVoices: { fr: "ff_siwis" } });
	assert.equal("extra" in out, false);
	assert.equal(normaliseReadAloud({ skipSeconds: 61 }).skipSeconds, DEFAULT_READ_ALOUD.skipSeconds);
	assert.equal(normaliseReadAloud({ skipSeconds: Number.NaN }).skipSeconds, DEFAULT_READ_ALOUD.skipSeconds);
	assert.equal(normaliseReadAloud({ skipSeconds: 5 }).skipSeconds, 5);
	assert.equal(normaliseReadAloud({ skipSeconds: 60 }).skipSeconds, 60);
	assert.equal(normaliseReadAloud({ openrouterModel: "  " }).openrouterModel, DEFAULT_READ_ALOUD.openrouterModel);
	assert.deepEqual(normaliseReadAloud({ openrouterVoices: ["a"] }).openrouterVoices, {});
});

/* ── normaliseDevice ──────────────────────────────────────────────────────── */

test("normaliseDevice: non-objects give fresh deep copies of the defaults", () => {
	const out = normaliseDevice(null, MAC);
	assert.deepEqual(out, DEFAULT_DEVICE);
	assert.notEqual(out, DEFAULT_DEVICE);
	assert.notEqual(out.local, DEFAULT_DEVICE.local);
	assert.notEqual(out.local.voices, DEFAULT_DEVICE.local.voices);
	assert.notEqual(out.systemVoices, DEFAULT_DEVICE.systemVoices);
	out.local.voices.en = "x";
	out.systemVoices.en = { name: "Daniel", lang: "en-GB" };
	assert.deepEqual(DEFAULT_DEVICE.local.voices, {});
	assert.deepEqual(DEFAULT_DEVICE.systemVoices, {});
});

test("normaliseDevice: keeps valid fields and rounds the rate to 0.05", () => {
	const out = normaliseDevice({
		source: "local", rate: 1.33, volume: 0.4,
		systemVoices: { en: { name: "Daniel", lang: "en-GB", uri: "com.apple.daniel" }, "*": { name: "Samantha", lang: "en-US" } },
		openrouterKeyId: "or-key",
		local: { preset: "ollama", endpoint: "http://box:11434/v1", apiKeyId: "k", model: "m", voices: { en: "v" }, format: "wav" },
		useStream: false, priceNoticeShown: true, highlightNoticeShown: true,
	}, MAC);
	assert.deepEqual(out, {
		source: "local", rate: 1.35, volume: 0.4,
		systemVoices: { en: { name: "Daniel", lang: "en-GB", uri: "com.apple.daniel" }, "*": { name: "Samantha", lang: "en-US" } },
		openrouterKeyId: "or-key",
		local: { preset: "ollama", endpoint: "http://box:11434/v1", apiKeyId: "k", model: "m", voices: { en: "v" }, format: "wav" },
		useStream: false, priceNoticeShown: true, highlightNoticeShown: true,
	});
	assert.equal(normaliseDevice({ rate: 2.98 }, MAC).rate, 3);
	assert.equal(normaliseDevice({ rate: 0.5 }, MAC).rate, 0.5);
	assert.equal(normaliseDevice({ rate: 1.1 }, MAC).rate, 1.1);
});

test("normaliseDevice: drops bad types, out-of-range numbers and unknown keys", () => {
	const out = normaliseDevice({
		source: "cloud", rate: 3.5, volume: 1.2, openrouterKeyId: 7,
		systemVoices: { en: { name: "Daniel" }, fr: "Thomas", de: { name: "Anna", lang: "de-DE", uri: 3 } },
		local: { preset: "piper", endpoint: 1, apiKeyId: null, model: false, voices: { en: 1, fr: "ff" }, format: "ogg", other: 1 },
		useStream: "no", priceNoticeShown: 0, highlightNoticeShown: "true", unknown: 1,
	}, MAC);
	assert.deepEqual(out, {
		...DEFAULT_DEVICE,
		systemVoices: { de: { name: "Anna", lang: "de-DE" } },
		local: { ...DEFAULT_DEVICE.local, voices: { fr: "ff" } },
	});
	assert.equal("unknown" in out, false);
	assert.equal("other" in out.local, false);
	assert.equal(normaliseDevice({ rate: 0.49 }, MAC).rate, 1);
	assert.equal(normaliseDevice({ rate: Number.POSITIVE_INFINITY }, MAC).rate, 1);
	assert.equal(normaliseDevice({ volume: -0.1 }, MAC).volume, 1);
	assert.equal(normaliseDevice({ volume: 0 }, MAC).volume, 0);
	assert.deepEqual(normaliseDevice({ local: "x" }, MAC).local, DEFAULT_DEVICE.local);
});

test("normaliseDevice: Android defaults to OpenRouter unless a valid source is stored", () => {
	assert.equal(normaliseDevice(null, ANDROID).source, "openrouter");
	assert.equal(normaliseDevice({ source: "bogus" }, ANDROID).source, "openrouter");
	assert.equal(normaliseDevice({ source: "local" }, ANDROID).source, "local");
	assert.equal(normaliseDevice({ source: "system" }, ANDROID).source, "system");
	assert.equal(normaliseDevice(null, { os: "ios", mobile: true, phone: true }).source, "system");
});

/* ── platformInfo ─────────────────────────────────────────────────────────── */

test("platformInfo maps Obsidian's Platform flags", () => {
	const saved = { ...Platform };
	try {
		assert.deepEqual(platformInfo(), { os: "mac", mobile: false, phone: false });
		Object.assign(Platform, { isMacOS: true, isIosApp: true, isMobile: true, isPhone: false });
		assert.deepEqual(platformInfo(), { os: "ios", mobile: true, phone: false });
		Object.assign(Platform, { isMacOS: false, isIosApp: false, isAndroidApp: true, isMobile: true, isPhone: true });
		assert.deepEqual(platformInfo(), { os: "android", mobile: true, phone: true });
		Object.assign(Platform, { isAndroidApp: false, isMobile: false, isPhone: false, isWin: true });
		assert.equal(platformInfo().os, "win");
		Object.assign(Platform, { isWin: false, isLinux: true });
		assert.equal(platformInfo().os, "linux");
	} finally {
		Object.assign(Platform, saved);
	}
});

/* ── Store ────────────────────────────────────────────────────────────────── */

test("deviceStore: one instance for each app, new after dispose", () => {
	const a = fakeApp().app;
	const b = fakeApp().app;
	const store = deviceStore(a);
	assert.equal(deviceStore(a), store);
	assert.notEqual(deviceStore(b), store);
	disposeDeviceStore();
	assert.notEqual(deviceStore(a), store);
});

test("deviceStore.get reads once, lazily, and normalises", () => {
	const { app, data } = fakeApp();
	data.set("reader-aloud:device", JSON.stringify({ rate: 1.52, volume: 9, junk: true }));
	let reads = 0;
	const load = app.loadLocalStorage.bind(app);
	app.loadLocalStorage = (key: string): unknown => {
		reads++;
		return load(key) as unknown;
	};
	const store = deviceStore(app);
	assert.equal(reads, 0);
	const s = store.get();
	assert.equal(s.rate, 1.5);
	assert.equal(s.volume, 1);
	assert.equal("junk" in s, false);
	store.get();
	assert.equal(reads, 1);
});

test("deviceStore.update merges, normalises, saves, then notifies", () => {
	const { app, data } = fakeApp();
	const store = deviceStore(app);
	const seen: number[] = [];
	const off = store.onChange(() => {
		seen.push(store.get().rate);
		assert.ok(data.has("reader-aloud:device"), "saved before listeners run");
	});
	store.update({ rate: 1.77 });
	assert.deepEqual(seen, [1.75]);
	assert.equal(store.get().rate, 1.75);
	assert.equal(store.get().source, "system");
	assert.equal((JSON.parse(data.get("reader-aloud:device") ?? "{}") as { rate: number }).rate, 1.75);

	// An invalid value keeps the current one instead of falling back to the default.
	store.update({ rate: 9, volume: 0.5 });
	assert.equal(store.get().rate, 1.75);
	assert.equal(store.get().volume, 0.5);
	assert.deepEqual(seen, [1.75, 1.75]);

	off();
	store.update({ volume: 0.2 });
	assert.equal(seen.length, 2);

	// A new store for the same storage reads back what was saved.
	disposeDeviceStore();
	const again = deviceStore(app).get();
	assert.equal(again.rate, 1.75);
	assert.equal(again.volume, 0.2);
});

test("deviceStore.update keeps notifying when one listener throws", () => {
	const { app } = fakeApp();
	const store = deviceStore(app);
	let called = false;
	const originalError = console.error;
	console.error = () => {};
	try {
		store.onChange(() => {
			throw new Error("boom");
		});
		store.onChange(() => {
			called = true;
		});
		store.update({ useStream: false });
	} finally {
		console.error = originalError;
	}
	assert.equal(called, true);
});

test("disposeDeviceStore drops listeners", () => {
	const { app } = fakeApp();
	const store = deviceStore(app);
	let calls = 0;
	store.onChange(() => calls++);
	disposeDeviceStore();
	store.update({ rate: 2 });
	assert.equal(calls, 0);
});

function stop(at: number, char = 0): LastStop {
	return { spine: 1, blockKey: "b3", char, fp: "abc", at };
}

test("lastStop: set, read, replace and clear", () => {
	const { app, data } = fakeApp();
	const store = deviceStore(app);
	assert.equal(store.lastStop("a.epub"), null);
	store.setLastStop("a.epub", stop(10, 4));
	assert.deepEqual(store.lastStop("a.epub"), stop(10, 4));
	store.setLastStop("a.epub", stop(20, 8));
	assert.deepEqual(store.lastStop("a.epub"), stop(20, 8));
	assert.equal(store.lastStop("constructor"), null);
	store.setLastStop("a.epub", null);
	assert.equal(store.lastStop("a.epub"), null);
	assert.deepEqual(JSON.parse(data.get("reader-aloud:last-stops") ?? "null"), {});
});

test("lastStop: invalid stored entries are ignored", () => {
	const { app, data } = fakeApp();
	data.set("reader-aloud:last-stops", JSON.stringify({
		"good.epub": stop(5),
		"bad.epub": { spine: "1", blockKey: "b3", char: 0, fp: "abc", at: 5 },
		"worse.epub": 3,
	}));
	const store = deviceStore(app);
	assert.deepEqual(store.lastStop("good.epub"), stop(5));
	assert.equal(store.lastStop("bad.epub"), null);
	assert.equal(store.lastStop("worse.epub"), null);
});

test("lastStop: keeps at most 200 books and drops the oldest", () => {
	const { app, data } = fakeApp();
	const store = deviceStore(app);
	// Written out of time order so the cap must sort by `at`.
	for (let i = 0; i < 205; i++) {
		const at = i % 2 === 0 ? 1000 + i : 5000 - i;
		store.setLastStop(`book-${i}.epub`, stop(at));
	}
	const saved = JSON.parse(data.get("reader-aloud:last-stops") ?? "{}") as Record<string, LastStop>;
	assert.equal(Object.keys(saved).length, 200);
	// The five smallest `at` values belong to books 0, 2, 4, 6, 8.
	for (const i of [0, 2, 4, 6, 8]) assert.equal(store.lastStop(`book-${i}.epub`), null, `book-${i}`);
	assert.notEqual(store.lastStop("book-10.epub"), null);
	assert.notEqual(store.lastStop("book-1.epub"), null);
	assert.notEqual(store.lastStop("book-204.epub"), null);
});

test("readCache: missing, fresh and aged entries", () => {
	const { app, data } = fakeApp();
	const store = deviceStore(app);
	assert.equal(store.readCache("voices", 1000), null);
	store.writeCache("voices", { list: ["a", "b"] });
	assert.deepEqual(store.readCache<{ list: string[] }>("voices", 60_000), { list: ["a", "b"] });
	assert.ok(data.has("reader-aloud:cache:voices"));

	data.set("reader-aloud:cache:old", JSON.stringify({ at: Date.now() - 10_000, value: 1 }));
	assert.equal(store.readCache("old", 5_000), null);
	assert.equal(store.readCache<number>("old", 20_000), 1);

	data.set("reader-aloud:cache:broken", JSON.stringify({ value: 1 }));
	assert.equal(store.readCache("broken", 20_000), null);
	data.set("reader-aloud:cache:broken", JSON.stringify("text"));
	assert.equal(store.readCache("broken", 20_000), null);
});

// Last, so it sees every normalise and store call above.
test("no test mutated the shared defaults", () => {
	disposeDeviceStore();
	assert.equal(JSON.stringify(DEFAULT_DEVICE), deviceSnapshot, "DEFAULT_DEVICE was mutated");
	assert.equal(JSON.stringify(DEFAULT_READ_ALOUD), readAloudSnapshot, "DEFAULT_READ_ALOUD was mutated");
});

test("MOB-3: on a phone or tablet the preset localhost address starts empty; a typed address is kept", () => {
	const PHONE: PlatformInfo = { os: "ios", mobile: true, phone: true };
	assert.equal(normaliseDevice(null, PHONE).local.endpoint, "");
	assert.equal(normaliseDevice({ local: { endpoint: "http://localhost:11434/v1" } }, PHONE).local.endpoint, "");
	assert.equal(normaliseDevice({ local: { endpoint: "http://192.168.1.20:8880/v1" } }, PHONE).local.endpoint, "http://192.168.1.20:8880/v1");
	assert.equal(normaliseDevice(null, MAC).local.endpoint, "http://localhost:8880/v1");
});
