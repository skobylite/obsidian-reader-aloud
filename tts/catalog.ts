// reader-aloud: OpenRouter catalogue, local server presets, endpoint checks and request profiles.
// No DOM and no runtime Obsidian import, so Node tests can load this file.

import type {
	DeviceStore, EngineEnv, LocalPreset, ModelInfo, PlatformInfo, ProfileResult, Transport, VoiceInfo,
} from "./types";

export const BUILTIN_MODELS: readonly ModelInfo[] = [];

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

export function parseOpenRouterCatalog(_speechModels: unknown, _models: unknown, _today: string): ModelInfo[] {
	return [];
}

export function cachedOpenRouterModels(_device: DeviceStore): ModelInfo[] {
	return BUILTIN_MODELS.slice();
}

export function loadOpenRouterModels(_transport: Transport, device: DeviceStore, _force?: boolean): Promise<ModelInfo[]> {
	return Promise.resolve(cachedOpenRouterModels(device));
}

export function findModel(models: readonly ModelInfo[], id: string): ModelInfo | null {
	for (const model of models) if (model.id === id) return model;
	return null;
}

export function defaultVoiceFor(_model: ModelInfo | null, _modelId: string, _lang: string): string | null {
	return null;
}

export function hourlyCostLabel(_model: ModelInfo | null): string {
	return "no estimate";
}

export function normaliseEndpoint(url: string): string {
	return url.trim();
}

export function isLocalHost(_hostname: string): boolean {
	return false;
}

export function endpointProblem(_url: string, _platform: PlatformInfo, _sendsKey: boolean): string | null {
	return null;
}

export function resolveProfile(_env: EngineEnv, _lang: string): ProfileResult {
	return { ok: false, reason: "no-endpoint", message: "Server voices are not built yet." };
}

export function listLocalVoices(_transport: Transport, _env: EngineEnv): Promise<VoiceInfo[]> {
	return Promise.resolve([]);
}
