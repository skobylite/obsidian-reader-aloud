// reader-aloud: audio sinks for server voices. Each plays clips one after the other on one <audio> element.

import type { ClipSink, PlatformInfo, SinkClip, SinkEvents } from "./types";

/** A continuous MP3 stream is possible in this window. */
export function streamSupported(_win: Window): boolean {
	return false;
}

abstract class StubSink implements ClipSink {
	abstract readonly kind: "swap" | "stream";
	constructor(protected readonly win: Window, protected readonly events: SinkEvents, protected readonly platform: PlatformInfo) {}
	prime(): void {}
	reset(): void {}
	append(_clip: SinkClip): Promise<number> {
		return Promise.reject(new Error("not built"));
	}
	play(): Promise<void> {
		return Promise.resolve();
	}
	pause(): void {}
	position(): { clipId: string; time: number } | null {
		return null;
	}
	seek(_clipId: string, _time: number): boolean {
		return false;
	}
	setRate(_rate: number): void {}
	setVolume(_volume: number): void {}
	trimBefore(_clipId: string): void {}
	dispose(): void {}
}

/** One blob URL for each clip. Works for every format the element can play. */
export class SwapSink extends StubSink {
	readonly kind = "swap" as const;
}

/** One continuous MP3 stream (MediaSource or ManagedMediaSource). */
export class StreamSink extends StubSink {
	readonly kind = "stream" as const;
}
