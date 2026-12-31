// reader-aloud: the server voice engine (OpenRouter and local speech servers).

import type {
	ChunkPolicy, ClipSink, EngineAvailability, EngineCaps, EngineEnv, PausePoint, PlatformInfo, SinkEvents,
	SpeakCallbacks, SpeakRequest, SpeechChunk, Transport, TtsEngine,
} from "./types";
import { CHARS_PER_SECOND, RATE_MAX, RATE_MIN } from "./types";

export type SinkFactory = (kind: "swap" | "stream", events: SinkEvents) => ClipSink;

/** Real sinks on the main window. */
export function browserSinkFactory(_platform: PlatformInfo): SinkFactory {
	return () => {
		throw new Error("not built");
	};
}

export interface EngineClock {
	setTimeout(fn: () => void, ms: number): number;
	clearTimeout(id: number): void;
	now(): number;
}

export class HttpEngine implements TtsEngine {
	readonly kind = "server" as const;

	constructor(
		protected readonly env: EngineEnv,
		protected readonly transport: Transport,
		protected readonly makeSink: SinkFactory,
		protected readonly streamOk: () => boolean,
		protected readonly clock?: EngineClock,
	) {}

	prime(): void {}
	availability(): Promise<EngineAvailability> {
		return Promise.resolve({ ok: false, reason: "no-endpoint", message: "Server voices are not built yet." });
	}
	caps(): EngineCaps {
		return { wordEvents: "estimated", resumeInPlace: true, rate: { min: RATE_MIN, max: RATE_MAX }, volume: this.env.platform.os !== "ios" };
	}
	policy(): ChunkPolicy {
		return { maxChars: 1000, mergeUpTo: 400 };
	}
	speak(req: SpeakRequest, cb: SpeakCallbacks): void {
		cb.onError(req.token, { kind: "setup", message: "Server voices are not built yet." });
	}
	pause(): PausePoint | null {
		return null;
	}
	resume(): boolean {
		return false;
	}
	stop(): void {}
	hush(): void {}
	prefetch(_chunks: SpeechChunk[]): void {}
	hasAudio(_chunkId: string): boolean {
		return false;
	}
	setRate(_rate: number): "live" | "restart" {
		return "live";
	}
	setVolume(_volume: number): "live" | "restart" {
		return "live";
	}
	estimateSeconds(chars: number, rate: number): number {
		return chars / (CHARS_PER_SECOND * rate);
	}
	voiceLabel(_lang: string): string {
		return "Server voice";
	}
	dispose(): void {}
}
