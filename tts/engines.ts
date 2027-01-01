// reader-aloud: engine choice. One engine of each kind for the whole window,
// because speechSynthesis is global and two engines would cancel each other.

import { OPENROUTER_PROBE_URL } from "./catalog";
import { HttpEngine, browserSinkFactory } from "./http-engine";
import { streamSupported } from "./sinks";
import { SystemEngine, browserSpeechBackend } from "./system-engine";
import { fingerprint } from "./text";
import { obsidianTransport } from "./transport";
import type {
	EngineEnv, FallbackHooks, ProbeResult, ReadAloudSettings, SourceProbe, Transport, TtsEngine, VoiceSource,
} from "./types";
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

/* ── Fallback to the system voice ─────────────────────────────────────────── */

/** Voice sources that fall back to the system voice. system and local: never. */
export const FALLBACK_SOURCES: readonly VoiceSource[] = ["openrouter"];

export function hasFallback(source: VoiceSource): boolean {
	return FALLBACK_SOURCES.indexOf(source) >= 0;
}

const PROBE_TIMEOUT_MS = 5000;

/** One GET with no key and no header of ours: any HTTP status means the service can be reached. */
export function probeOpenRouter(transport: Transport): SourceProbe {
	let settle: ((result: ProbeResult) => void) | null = null;
	const done = new Promise<ProbeResult>((resolve) => { settle = resolve; });
	const finish = (result: ProbeResult): void => {
		const fn = settle;
		settle = null;
		if (fn) fn(result);
	};
	try {
		transport({ url: OPENROUTER_PROBE_URL, method: "GET", timeoutMs: PROBE_TIMEOUT_MS })
			.then(() => finish("ok"), () => finish("down"));
	} catch {
		finish("down");
	}
	return { done, cancel: () => finish("down") };
}

/** The shared system engine; null when the device has no speech synthesis. */
function fallbackSystem(env: EngineEnv): SystemEngine | null {
	const backend = browserSpeechBackend(window);
	if (!backend) return null;
	latestSettings = env.settings();
	if (!systemEngine) systemEngine = new SystemEngine(windowEnv(env), backend);
	return systemEngine;
}

function secretPrint(env: EngineEnv, id: string): string {
	if (!id) return "";
	try {
		const v = env.app.secretStorage.getSecret(id);
		return typeof v === "string" && v ? fingerprint(v) : "";
	} catch {
		return "";
	}
}

export function defaultFallbackHooks(): FallbackHooks {
	return {
		online: () => typeof navigator === "undefined" || navigator.onLine !== false,
		onOnline: (fn) => {
			if (typeof window === "undefined" || typeof window.addEventListener !== "function") return () => undefined;
			window.addEventListener("online", fn);
			return () => window.removeEventListener("online", fn);
		},
		systemUsable: () => browserSpeechBackend(window) !== null,
		system: (env) => fallbackSystem(env),
		probe: (env) => {
			const source = env.device.get().source;
			return source === "openrouter" && hasFallback(source) ? probeOpenRouter(obsidianTransport()) : null;
		},
		configKey: (env) => {
			const id = env.device.get().openrouterKeyId;
			return [id, secretPrint(env, id), env.settings().openrouterModel].join("\n");
		},
		unlockSystem: (env) => {
			// Only iOS needs the unlock: elsewhere no system engine is made for it.
			if (env.platform.os === "ios") fallbackSystem(env)?.unlock();
		},
	};
}
