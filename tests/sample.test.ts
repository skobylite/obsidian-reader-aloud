import assert from "node:assert/strict";
import { test } from "node:test";
import { Modal } from "obsidian";
import type { DeviceSettings, DeviceStore, EngineEnv, ReadAloudSettings } from "../tts/types";
import { DEFAULT_DEVICE, DEFAULT_READ_ALOUD } from "../tts/types";
import { onBeforeSample, playSample, sampleErrorText, stopSample } from "../tts/sample";
import { openModelPicker, openVoicePicker } from "../tts/pickers";
import { requestUrlLog } from "./stubs/obsidian";

/* ── Main-window globals the system engine and the sample read ─────────── */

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
}

class FakeSynth {
	speaking = false;
	paused = false;
	pending = false;
	spoken: FakeUtt[] = [];
	queue: FakeUtt[] = [];
	cancels = 0;
	voices: SpeechSynthesisVoice[] = [];
	getVoices(): SpeechSynthesisVoice[] { return this.voices; }
	speak(u: FakeUtt): void { this.spoken.push(u); this.queue.push(u); this.speaking = true; }
	cancel(): void {
		this.cancels++;
		const q = this.queue.splice(0);
		this.speaking = false;
		q.forEach((u, i) => u.onerror?.({ error: i === 0 ? "interrupted" : "canceled" }));
	}
	pause(): void { this.paused = true; }
	resume(): void { this.paused = false; }
	addEventListener(): void {}
	removeEventListener(): void {}
	get last(): FakeUtt { return this.spoken[this.spoken.length - 1]; }
	start(u = this.last): void { u.onstart?.({}); }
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

const synth = new FakeSynth();
const voice = (name: string, lang: string, isDefault = false): SpeechSynthesisVoice =>
	({ name, lang, voiceURI: name, localService: true, default: isDefault });
synth.voices = [voice("Daniel", "en-GB", true), voice("Samantha", "en-US"), voice("Thomas", "fr-FR"), voice("Anna", "de-DE")];

const fakeDoc = { hidden: false, addEventListener(): void {}, removeEventListener(): void {} };
const g = globalThis as unknown as Record<string, unknown>;
g.window = globalThis;
g.document = fakeDoc;
g.speechSynthesis = synth;
g.SpeechSynthesisUtterance = class {
	lang = "";
	voice: SpeechSynthesisVoice | null = null;
	rate = 1;
	volume = 1;
	onstart = null;
	onend = null;
	onerror = null;
	onboundary = null;
	constructor(public text: string) {}
};

// The stub's modals have the members the pickers use; keep the modal that open() was called on.
const proto = Modal.prototype as unknown as Record<string, unknown>;
let opened: unknown = null;
proto.open = function (this: unknown): void {
	// eslint-disable-next-line @typescript-eslint/no-this-alias -- the test keeps the modal that open() was called on
	opened = this;
};


/* ── Env ───────────────────────────────────────────────────────────────── */

function makeEnv(patch: Partial<DeviceSettings> = {}): { env: EngineEnv; settings: ReadAloudSettings; persisted: () => number } {
	let device: DeviceSettings = { ...DEFAULT_DEVICE, volume: 0, ...patch };
	const settings: ReadAloudSettings = { ...DEFAULT_READ_ALOUD, openrouterVoices: {} };
	let persists = 0;
	const store: DeviceStore = {
		get: () => device,
		update: (p) => { device = { ...device, ...p }; },
		lastStop: () => null,
		setLastStop: () => undefined,
		readCache: () => null,
		writeCache: () => undefined,
		onChange: () => () => undefined,
	};
	const app = { plugins: { plugins: { "reader-aloud": { settings: { readAloud: settings }, persistSettings: () => { persists++; } } } } };
	const env: EngineEnv = { app: app as unknown as EngineEnv["app"], settings: () => settings, device: store, platform: { os: "mac", mobile: false, phone: false } };
	return { env, settings, persisted: () => persists };
}

const tick = (): Promise<void> => new Promise((r) => window.setTimeout(r, 0));

/* ── Samples ───────────────────────────────────────────────────────────── */

test("a sample speaks once, at the device rate and volume, and resolves null at its end", async () => {
	const { env } = makeEnv({ rate: 1.5 });
	let paused = 0;
	onBeforeSample(() => { paused++; });
	const before = synth.spoken.length;
	const p = playSample(env, "", "en-GB");
	assert.equal(paused, 1);
	assert.equal(synth.spoken.length, before + 1);
	assert.equal(synth.last.text, "This is how your book will sound.");
	assert.equal(synth.last.rate, 1.5);
	assert.equal(synth.last.volume, 0);
	synth.start();
	synth.end();
	assert.equal(await p, null);
	onBeforeSample(null);
});

test("R-UI-1: onStart runs once, when the sample's sound starts", async () => {
	const { env } = makeEnv();
	let started = 0;
	const p = playSample(env, "Hello.", "en", () => started++);
	assert.equal(started, 0);
	synth.start();
	assert.equal(started, 1);
	synth.end();
	assert.equal(await p, null);
	assert.equal(started, 1);
});

test("F2-TST-12: playSample declares onStart as its fourth parameter, so the Test voice button can say Loading", () => {
	// settings-page.ts reads playSample.length >= 4. A default value on onStart would make it 3.
	assert.ok(playSample.length >= 4, `playSample.length is ${playSample.length}`);
});

test("the sample text is cut at 160 characters on a word boundary", async () => {
	const { env } = makeEnv();
	const long = "word ".repeat(60);
	const p = playSample(env, long, "en");
	assert.ok(synth.last.text.length <= 160);
	assert.ok(synth.last.text.endsWith("word"));
	stopSample();
	assert.equal(await p, null);
});

test("a second sample stops the first", async () => {
	const { env } = makeEnv();
	const first = playSample(env, "First sample.", "en");
	const firstUtt = synth.last;
	const cancels = synth.cancels;
	const second = playSample(env, "Second sample.", "en");
	assert.equal(await first, null);
	assert.ok(synth.cancels > cancels);
	assert.notEqual(synth.last, firstUtt);
	assert.equal(synth.last.text, "Second sample.");
	synth.start();
	synth.end();
	assert.equal(await second, null);
});

test("stopSample is safe when nothing plays, and twice in a row", () => {
	stopSample();
	stopSample();
});

test("an engine error comes back as one sentence", async () => {
	const { env } = makeEnv();
	const p = playSample(env, "Hello there.", "en");
	synth.error("synthesis-failed");
	const msg = await p;
	assert.equal(typeof msg, "string");
	assert.ok(msg && msg.length > 5 && !msg.includes("\n"));
});

test("no sample starts while the document is hidden", async () => {
	const { env } = makeEnv();
	const before = synth.spoken.length;
	fakeDoc.hidden = true;
	const msg = await playSample(env, "Hidden.", "en");
	fakeDoc.hidden = false;
	assert.equal(synth.spoken.length, before);
	assert.equal(msg, "Bring Obsidian to the front to hear a sample.");
});

test("a server sample that cannot play returns the engine's sentence, not an empty or raw text", async () => {
	const { env } = makeEnv({ source: "local" });
	const msg = await playSample(env, "x", "en");
	// Under Node there is no audio element, so the private server engine reports that the audio cannot play.
	assert.equal(msg, "Server audio could not play.");
	stopSample();
});

test("sample errors name the server and say what to do", () => {
	const local = { ...DEFAULT_DEVICE, source: "local" as const, local: { ...DEFAULT_DEVICE.local, endpoint: "http://127.0.0.1:8899/v1" } };
	const openrouter = { ...DEFAULT_DEVICE, source: "openrouter" as const };
	assert.equal(sampleErrorText({ kind: "network", message: "The speech server could not be reached." }, local),
		"Can't reach the voice server at 127.0.0.1:8899. Check that it is running and that the address is right.");
	assert.equal(sampleErrorText({ kind: "network", message: "x" }, openrouter), "Can't reach OpenRouter. Check your internet connection.");
	// The server's own words ("Missing Authentication header") are not shown.
	const auth = sampleErrorText({ kind: "auth", message: "The speech service did not accept the API key. Missing Authentication header", status: 401 }, openrouter);
	assert.equal(auth, "OpenRouter did not accept this API key. Check the key in Read aloud settings.");
	assert.match(sampleErrorText({ kind: "timeout", message: "x" }, local), /127\.0\.0\.1:8899 did not answer in time/);
	assert.equal(sampleErrorText({ kind: "credit", message: "The speech service account has no credit left." }, openrouter),
		"The speech service account has no credit left.");
	assert.equal(sampleErrorText({ kind: "engine", message: "  " }, local), "The sample could not be played.");
	const bad = { ...local, local: { ...local.local, endpoint: "not a url" } };
	assert.match(sampleErrorText({ kind: "network", message: "x" }, bad), /at not a url\./);
});

/* ── Pickers ───────────────────────────────────────────────────────────── */

interface PickerLike<T> {
	onOpen(): void;
	onClose(): void;
	getSuggestions(q: string): T[];
	onChooseSuggestion(row: T, evt: unknown): void;
}

test("system voice picker: book language first, then other languages; a choice is stored", async () => {
	const { env } = makeEnv();
	let changed = 0;
	openVoicePicker(env, "fr-FR", () => { changed++; });
	const picker = opened as PickerLike<{ name: string; group: string; system: unknown }>;
	picker.onOpen();
	await tick();
	await tick();
	const rows = picker.getSuggestions("");
	assert.equal(rows[0].name, "Thomas");
	assert.ok(rows.slice(1).every((r) => r.group === "Other languages"));
	assert.equal(rows.length, 4);
	assert.deepEqual(picker.getSuggestions("anna").map((r) => r.name), ["Anna"]);
	picker.onChooseSuggestion(rows[0], null);
	assert.equal(env.device.get().systemVoices.fr.name, "Thomas");
	assert.equal(changed, 1);
	picker.onClose();
});

test("system voice picker: novelty voices in the book language go to their own group at the end", async () => {
	const { env } = makeEnv();
	const extra = [voice("Bells", "fr-FR"), voice("Amélie", "fr-FR")];
	synth.voices.push(...extra);
	try {
		openVoicePicker(env, "fr-FR", () => {});
		const picker = opened as PickerLike<{ name: string; group: string }>;
		picker.onOpen();
		await tick();
		await tick();
		const rows = picker.getSuggestions("");
		const french = rows.filter((r) => r.group === "French");
		assert.deepEqual(french.map((r) => r.name).sort(), ["Amélie", "Thomas"]);
		const last = rows[rows.length - 1];
		assert.equal(last.name, "Bells");
		assert.equal(last.group, "Less suited to books");
		picker.onClose();
	} finally {
		synth.voices.splice(synth.voices.length - extra.length, extra.length);
	}
});

test("system voice picker: with no voice for the book language, the list has no group label", async () => {
	const { env } = makeEnv();
	openVoicePicker(env, "und", () => {});
	const picker = opened as PickerLike<{ name: string; group: string }>;
	picker.onOpen();
	await tick();
	await tick();
	const rows = picker.getSuggestions("");
	assert.ok(rows.length > 0);
	assert.ok(rows.every((r) => r.group === ""));
	picker.onClose();
});

test("local voice picker offers a free-text row and stores it per device", async () => {
	const { env } = makeEnv({ source: "local" });
	openVoicePicker(env, "en", () => undefined);
	const picker = opened as PickerLike<{ id: string; free: boolean }>;
	picker.onOpen();
	await tick();
	await tick();
	const rows = picker.getSuggestions("bf_emma");
	const free = rows.find((r) => r.free);
	assert.ok(free);
	picker.onChooseSuggestion(free, null);
	assert.equal(env.device.get().local.voices.en, "bf_emma");
	picker.onClose();
});

test("model picker: a choice is stored, handed to the caller to save once, and voices the model lacks are cleared", () => {
	const { env, settings, persisted } = makeEnv({ source: "openrouter" });
	settings.openrouterModel = "other/model";
	settings.openrouterVoices = { en: "af_heart", fr: "not-a-kokoro-voice" };
	let changed = 0;
	openModelPicker(env, () => { changed++; });
	const picker = opened as PickerLike<{ id: string; voices: { id: string }[] }>;
	const models = picker.getSuggestions("kokoro");
	assert.ok(models.length >= 1);
	const kokoro = models.find((m) => m.id === "hexgrad/kokoro-82m");
	assert.ok(kokoro);
	assert.ok(kokoro.voices.some((v) => v.id === "af_heart"));
	picker.onChooseSuggestion(kokoro, null);
	assert.equal(settings.openrouterModel, "hexgrad/kokoro-82m");
	assert.deepEqual(settings.openrouterVoices, { en: "af_heart" });
	// The picker writes nothing itself: the caller's onChanged is the one save.
	assert.equal(persisted(), 0);
	assert.equal(changed, 1);
});

test("OpenRouter voice picker lists the model's voices and stores the choice in the synced settings", async () => {
	const { env, settings, persisted } = makeEnv({ source: "openrouter" });
	let changed = 0;
	openVoicePicker(env, "en-GB", () => { changed++; });
	const picker = opened as PickerLike<{ id: string; group: string }>;
	picker.onOpen();
	await tick();
	await tick();
	const rows = picker.getSuggestions("");
	assert.ok(rows.length > 5);
	const bella = rows.find((r) => r.id === "af_bella") ?? rows[1];
	picker.onChooseSuggestion(bella, null);
	assert.equal(settings.openrouterVoices.en, bella.id);
	assert.equal(persisted(), 0);
	assert.equal(changed, 1);
	picker.onClose();
});

test("B7: an OpenRouter sample that fails returns its own sentence and never falls back to the system voice", async () => {
	const { env } = makeEnv({ source: "openrouter", openrouterKeyId: "openrouter-key" });
	(env.app as unknown as Record<string, unknown>).secretStorage = { getSecret: (id: string) => id === "openrouter-key" ? "test-key-not-real" : null };
	const before = synth.spoken.length;
	const msg = await playSample(env, "A sample.", "en");
	// Under Node there is no audio element (and the unit-test requestUrl rejects): the sample fails.
	assert.equal(msg, "Server audio could not play.");
	assert.equal(synth.spoken.length, before, "no system utterance");
	stopSample();
});

/** Just enough of an audio element for the server engine's sink to be made under Node. */
class FakeAudio {
	paused = true;
	preload = "";
	preservesPitch = true;
	src = "";
	srcObject: unknown = null;
	currentTime = 0;
	duration = NaN;
	readyState = 0;
	volume = 1;
	playbackRate = 1;
	defaultPlaybackRate = 1;
	play(): Promise<void> { this.paused = false; return Promise.resolve(); }
	pause(): void { this.paused = true; }
	load(): void {}
	addEventListener(): void {}
	removeEventListener(): void {}
	removeAttribute(): void {}
	getAttribute(): string | null { return null; }
	hasAttribute(): boolean { return false; }
}

test("r2-TEST-U14 B7: an OpenRouter sample whose request fails with a network error returns the network sentence and never falls back to the system voice", async () => {
	const { env } = makeEnv({ source: "openrouter", openrouterKeyId: "openrouter-key" });
	(env.app as unknown as Record<string, unknown>).secretStorage = { getSecret: (id: string) => id === "openrouter-key" ? "test-key-not-real" : null };
	g.Audio = FakeAudio;
	try {
		const before = synth.spoken.length;
		const sent = requestUrlLog.length;
		const msg = await playSample(env, "A sample.", "en");
		// With an audio element the request is sent; the unit-test requestUrl rejects it like a dead network.
		assert.equal(requestUrlLog.length, sent + 1, "the sample asked OpenRouter once");
		assert.equal(msg, "Can't reach OpenRouter. Check your internet connection.");
		await tick();
		assert.equal(synth.spoken.length, before, "no system utterance");
	} finally {
		stopSample();
		delete g.Audio;
	}
});
