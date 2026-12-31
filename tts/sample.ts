// reader-aloud: short voice samples for the settings page and the voice pickers.
// Must not import controller.ts: the controller imports this file.

import type { EngineEnv } from "./types";

let beforeSample: (() => void) | null = null;

/** The controller registers "pause the playing session" here. */
export function onBeforeSample(fn: (() => void) | null): void {
	beforeSample = fn;
}

/** Speak a short sample with the current voice source. Null when it played, else a sentence to show. */
export function playSample(_env: EngineEnv, _text: string, _lang: string): Promise<string | null> {
	beforeSample?.();
	return Promise.resolve("Voice samples are not built yet.");
}

export function stopSample(): void {}
