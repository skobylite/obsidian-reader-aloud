// reader-aloud: engine choice. One engine of each kind for the whole window,
// because speechSynthesis is global and two engines would cancel each other.

import { HttpEngine, browserSinkFactory } from "./http-engine";
import { streamSupported } from "./sinks";
import { SystemEngine, browserSpeechBackend } from "./system-engine";
import { obsidianTransport } from "./transport";
import type { EngineEnv, ReadAloudSettings, TtsEngine } from "./types";
import type { SystemVoiceInfo } from "./voices";

let systemEngine: SystemEngine | null = null;
let serverEngine: HttpEngine | null = null;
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

function newServerEngine(env: EngineEnv): HttpEngine {
	return new HttpEngine(env, obsidianTransport(), browserSinkFactory(env.platform),
		() => streamSupported(window) && env.device.get().useStream);
}

/** The system engine for system voices; one shared server engine for OpenRouter and local servers. */
export function resolveEngine(env: EngineEnv): TtsEngine | null {
	latestSettings = env.settings();
	const source = env.device.get().source;
	if (source === "system") {
		if (!systemEngine) systemEngine = new SystemEngine(windowEnv(env), browserSpeechBackend(window));
		return systemEngine;
	}
	if (source === "openrouter" || source === "local") {
		if (!serverEngine) serverEngine = newServerEngine(windowEnv(env));
		return serverEngine;
	}
	return null;
}

/** The system voices of this device. Empty when the platform has no speech synthesis. */
export function systemVoiceList(env: EngineEnv): Promise<SystemVoiceInfo[]> {
	latestSettings = env.settings();
	if (!systemEngine) systemEngine = new SystemEngine(windowEnv(env), browserSpeechBackend(window));
	return systemEngine.listVoices();
}

/** A private engine of the current voice source, for samples. The caller disposes it.
 *  It reads `env` as given (a picker may pass an overlay with the voice to try), and leaves
 *  the session engines' settings alone. */
export function newSampleEngine(env: EngineEnv): TtsEngine | null {
	const source = env.device.get().source;
	if (source === "system") return new SystemEngine(env, browserSpeechBackend(window));
	if (source === "openrouter" || source === "local") return newServerEngine(env);
	return null;
}

export function disposeEngines(): void {
	systemEngine?.dispose();
	systemEngine = null;
	serverEngine?.dispose();
	serverEngine = null;
	latestSettings = null;
}
