// reader-aloud: engine choice. One engine of each kind for the whole window,
// because speechSynthesis is global and two engines would cancel each other.

import { SystemEngine, browserSpeechBackend } from "./system-engine";
import type { EngineEnv, ReadAloudSettings, TtsEngine } from "./types";
import type { SystemVoiceInfo } from "./voices";

let systemEngine: SystemEngine | null = null;
/** The plugin's settings object, as the latest caller saw it; never a view's closure. */
let latestSettings: ReadAloudSettings | null = null;

/** Window-level inputs only, so the engine never keeps a closed reader view alive. */
function windowEnv(env: EngineEnv): EngineEnv {
	const fallback = env.settings();
	return {
		app: env.app,
		device: env.device,
		platform: env.platform,
		settings: () => latestSettings ?? fallback,
	};
}

/** Stage 1: the system engine when the device uses system voices, else null. */
export function resolveEngine(env: EngineEnv): TtsEngine | null {
	latestSettings = env.settings();
	if (env.device.get().source !== "system") return null;
	if (!systemEngine) systemEngine = new SystemEngine(windowEnv(env), browserSpeechBackend(window));
	return systemEngine;
}

/** The system voices of this device. Empty when the platform has no speech synthesis. */
export function systemVoiceList(env: EngineEnv): Promise<SystemVoiceInfo[]> {
	latestSettings = env.settings();
	if (!systemEngine) systemEngine = new SystemEngine(windowEnv(env), browserSpeechBackend(window));
	return systemEngine.listVoices();
}

/** A private engine of the current voice source, for samples. The caller disposes it.
 *  Stage 2 placeholder: system voices only; server sources return null until they are wired. */
export function newSampleEngine(env: EngineEnv): TtsEngine | null {
	latestSettings = env.settings();
	if (env.device.get().source !== "system") return null;
	return new SystemEngine(windowEnv(env), browserSpeechBackend(window));
}

export function disposeEngines(): void {
	systemEngine?.dispose();
	systemEngine = null;
	latestSettings = null;
}
