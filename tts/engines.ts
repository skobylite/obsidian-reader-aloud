// reader-aloud: engine choice. One engine of each kind for the whole window,
// because speechSynthesis is global and two engines would cancel each other.

import { SystemEngine, browserSpeechBackend } from "./system-engine";
import type { EngineEnv, ReadAloudSettings, TtsEngine } from "./types";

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

export function disposeEngines(): void {
	systemEngine?.dispose();
	systemEngine = null;
	latestSettings = null;
}
