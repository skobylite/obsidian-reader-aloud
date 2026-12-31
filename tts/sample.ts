// reader-aloud: short voice samples for the settings page and the voice pickers.
// Must not import controller.ts: the controller imports this file.

import { newSampleEngine } from "./engines";
import { normaliseLang, sentenceStarts } from "./text";
import type { DeviceSettings, EngineEnv, SpeakCallbacks, SpeechChunk, TtsEngine, TtsError } from "./types";

const DEFAULT_TEXT = "This is how your book will sound.";
const MAX_CHARS = 160;
// A sample is one short sentence; a run longer than this has lost its callbacks.
const SAMPLE_LIMIT_MS = 30000;

const MSG_HIDDEN = "Bring Obsidian to the front to hear a sample.";
const MSG_FAILED = "The sample could not be played.";

interface SampleRun {
	engine: TtsEngine;
	timer: number;
	finish(result: string | null): void;
}

let beforeSample: (() => void) | null = null;
let current: SampleRun | null = null;
let seq = 0;

/** The controller registers "pause the playing session" here. */
export function onBeforeSample(fn: (() => void) | null): void {
	beforeSample = fn;
}

function sampleText(text: string): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (!clean) return DEFAULT_TEXT;
	if (clean.length <= MAX_CHARS) return clean;
	const cut = clean.slice(0, MAX_CHARS);
	const space = cut.lastIndexOf(" ");
	return (space > MAX_CHARS / 2 ? cut.slice(0, space) : cut).trim();
}

function sampleChunk(text: string, lang: string): SpeechChunk {
	return {
		id: `0:sample:0:${text.length}`,
		spine: 0,
		text,
		lang,
		pieces: [{ blockKey: "sample", blockStart: 0, start: 0, end: text.length }],
		sentenceStarts: sentenceStarts(text, lang),
		heading: false,
	};
}

function serverHost(endpoint: string): string {
	try {
		return new URL(endpoint).host || endpoint;
	} catch {
		return endpoint;
	}
}

/** A sentence that says what to do next. The engine's own text names no host and can quote the server. */
export function sampleErrorText(err: TtsError, device: DeviceSettings): string {
	const local = device.source === "local";
	const openrouter = device.source === "openrouter";
	const host = local ? serverHost(device.local.endpoint.trim()) : "";
	if (err.kind === "network") {
		if (local && host) return `Can't reach the voice server at ${host}. Check that it is running and that the address is right.`;
		if (openrouter) return "Can't reach OpenRouter. Check your internet connection.";
	}
	if (err.kind === "auth") {
		if (openrouter) return "OpenRouter did not accept this API key. Check the key in Read aloud settings.";
		if (local) return "The voice server did not accept the API key. Check the key in Read aloud settings.";
	}
	if (err.kind === "timeout" && local && host) return `The voice server at ${host} did not answer in time. Check that it is running.`;
	return err.message.trim() || MSG_FAILED;
}

/** Speak a short sample with the current voice source. Null when it played (or was stopped), else a sentence to show.
 *  `onStart` runs once, when the sound starts. */
export function playSample(env: EngineEnv, text: string, lang: string, onStart?: () => void): Promise<string | null> {
	stopSample();
	// Sound belongs to the main window, whatever window the click came from.
	if (document.hidden) return Promise.resolve(MSG_HIDDEN);
	const engine = newSampleEngine(env);
	if (!engine) return Promise.resolve(MSG_FAILED);
	// Inside the user gesture, before anything else can run (iOS unlocks audio here).
	engine.prime();
	try {
		beforeSample?.();
	} catch (e) {
		console.error("Reader Aloud: pausing for a sample failed", e);
	}
	const tag = normaliseLang(lang);
	const chunk = sampleChunk(sampleText(text), tag);
	const token = ++seq;
	const device = env.device.get();
	return new Promise<string | null>((resolve) => {
		let done = false;
		const run: SampleRun = {
			engine,
			timer: 0,
			finish(result) {
				if (done) return;
				done = true;
				window.clearTimeout(run.timer);
				if (current === run) current = null;
				try {
					engine.stop();
					engine.dispose();
				} catch (e) {
					console.error("Reader Aloud: closing the sample voice failed", e);
				}
				resolve(result);
			},
		};
		current = run;
		run.timer = window.setTimeout(() => run.finish(null), SAMPLE_LIMIT_MS);
		const mine = (t: number): boolean => t === token && !done;
		const cb: SpeakCallbacks = {
			onStart: (t) => {
				if (!mine(t) || !onStart) return;
				const f = onStart;
				onStart = undefined;
				try {
					f();
				} catch (e) {
					console.error("Reader Aloud: sample start callback failed", e);
				}
			},
			onWord: () => undefined,
			onEnd: (t) => { if (mine(t)) run.finish(null); },
			onStalled: () => undefined,
			onPaused: (t) => { if (mine(t)) run.finish(null); },
			onResumed: () => undefined,
			onError: (t, err) => { if (mine(t)) run.finish(sampleErrorText(err, device)); },
		};
		try {
			engine.speak({ chunk, fromChar: 0, rate: device.rate, volume: device.volume, token }, cb);
		} catch (e) {
			console.error("Reader Aloud: sample failed", e);
			run.finish(MSG_FAILED);
		}
	});
}

/** Stop the sample that is playing, if any. Safe to call at any time. */
export function stopSample(): void {
	current?.finish(null);
}
