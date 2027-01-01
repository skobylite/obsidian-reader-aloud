// reader-aloud: fakes of what the real engines play through, shared by tests/http-engine.test.ts,
// tests/system-engine.test.ts and tests/fallback-real-engines.test.ts: MP3 frames and a clip sink for the
// HttpEngine, a speechSynthesis for the SystemEngine.

import type { ClipSink, SinkClip, SinkEvents } from "../../tts/types";
import { parseWav } from "../../tts/wav";

/* ── HttpEngine: audio and sink ───────────────────────────────────────── */

export const FRAME = 417;
export const FRAME_SECONDS = 1152 / 44100;

/** MPEG-1 layer III frames, 128 kbps, 44.1 kHz. */
export function mp3(seconds: number): ArrayBuffer {
	const frames = Math.max(2, Math.round(seconds / FRAME_SECONDS));
	const out = new Uint8Array(frames * FRAME);
	for (let i = 0; i < frames; i++) {
		out[i * FRAME] = 0xff;
		out[i * FRAME + 1] = 0xfb;
		out[i * FRAME + 2] = 0x90;
		out[i * FRAME + 3] = 0x64;
	}
	return out.buffer;
}

export class FakeSink implements ClipSink {
	calls: string[] = [];
	clips: SinkClip[] = [];
	pos: { clipId: string; time: number } | null = null;
	playResult: () => Promise<void> = () => Promise.resolve();
	appendResult: ((clip: SinkClip) => Promise<number>) | null = null;
	constructor(readonly kind: "swap" | "stream", readonly events: SinkEvents) {}
	prime(): void {
		this.calls.push("prime");
	}
	reset(): void {
		this.calls.push("reset");
		this.clips = [];
	}
	append(clip: SinkClip): Promise<number> {
		this.calls.push(`append:${clip.id}`);
		this.clips.push(clip);
		if (this.appendResult) return this.appendResult(clip);
		const d = clip.format === "wav" ? (parseWav(clip.bytes)?.duration ?? 0) : (clip.bytes.byteLength / FRAME) * FRAME_SECONDS;
		return Promise.resolve(d);
	}
	play(): Promise<void> {
		this.calls.push("play");
		return this.playResult();
	}
	pause(): void {
		this.calls.push("pause");
	}
	position(): { clipId: string; time: number } | null {
		return this.pos;
	}
	seek(clipId: string, time: number): boolean {
		this.calls.push(`seek:${clipId}:${time.toFixed(2)}`);
		this.pos = { clipId, time };
		return true;
	}
	setRate(rate: number): void {
		this.calls.push(`rate:${rate}`);
	}
	setVolume(volume: number): void {
		this.calls.push(`volume:${volume}`);
	}
	trimBefore(clipId: string): void {
		this.calls.push(`trim:${clipId}`);
	}
	dispose(): void {
		this.calls.push("dispose");
	}
	/** Calls other than rate and volume. */
	actions(): string[] {
		return this.calls.filter((c) => !c.startsWith("rate:") && !c.startsWith("volume:"));
	}
}

/* ── SystemEngine: speechSynthesis ────────────────────────────────────── */

export interface FakeUtt {
	text: string;
	lang: string;
	voice: SpeechSynthesisVoice | null;
	rate: number;
	volume: number;
	onstart: ((e: unknown) => void) | null;
	onend: ((e: unknown) => void) | null;
	onerror: ((e: unknown) => void) | null;
	onboundary: ((e: unknown) => void) | null;
	onpause?: ((e: unknown) => void) | null;
}

export class FakeSynth {
	speaking = false;
	paused = false;
	pending = false;
	spoken: FakeUtt[] = [];
	cancels = 0;
	queue: FakeUtt[] = [];
	voices: SpeechSynthesisVoice[] = [];
	listeners: (() => void)[] = [];
	/** Blink and shipped WebKit deliver the cancelled utterance's error later, not inside cancel(). */
	asyncCancel = false;
	late: Array<() => void> = [];
	getVoices(): SpeechSynthesisVoice[] {
		return this.voices;
	}
	speak(u: FakeUtt): void {
		this.spoken.push(u);
		this.queue.push(u);
		this.speaking = true;
	}
	cancel(): void {
		this.cancels++;
		const q = this.queue.splice(0);
		this.speaking = false;
		this.paused = false;
		const fire = (): void => q.forEach((u, i) => u.onerror?.({ error: i === 0 ? "interrupted" : "canceled" }));
		if (this.asyncCancel) this.late.push(fire);
		else fire();
	}
	/** Deliver the queued late cancel errors. */
	deliverLate(): void {
		for (const fn of this.late.splice(0)) fn();
	}
	addEventListener(_type: string, fn: () => void): void {
		this.listeners.push(fn);
	}
	removeEventListener(_type: string, fn: () => void): void {
		this.listeners = this.listeners.filter((f) => f !== fn);
	}
	get last(): FakeUtt {
		return this.spoken[this.spoken.length - 1];
	}
	start(u = this.last): void {
		u.onstart?.({});
	}
	word(charIndex: number, charLength?: number, u = this.last, name = "word"): void {
		u.onboundary?.({ name, charIndex, charLength });
	}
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

export function voice(name: string, lang: string, isDefault = false): SpeechSynthesisVoice {
	return { name, lang, voiceURI: name, localService: true, default: isDefault };
}
