// reader-aloud: audio byte helpers for server voices. Pure: no DOM, no Obsidian.

export type DetectedAudio = "mp3" | "wav" | "ogg" | "flac" | "json" | "unknown";

export interface WavInfo {
	rate: number;
	channels: number;
	bits: number;
	dataOffset: number;
	dataLength: number;
	duration: number;
}

export function detectAudio(_bytes: ArrayBuffer): DetectedAudio {
	return "unknown";
}

export function parseWav(_bytes: ArrayBuffer): WavInfo | null {
	return null;
}

export function fixWavSizes(bytes: ArrayBuffer): ArrayBuffer {
	return bytes;
}

export function pcmToWav(pcm: ArrayBuffer, _rate: number, _channels = 1): ArrayBuffer {
	return pcm;
}

export function silentWav(_seconds: number, _rate = 8000): ArrayBuffer {
	return new ArrayBuffer(0);
}

export function base64ToBytes(_text: string): ArrayBuffer {
	return new ArrayBuffer(0);
}

export function headerValue(_headers: Record<string, string>, _name: string): string | undefined {
	return undefined;
}

export function pcmRateFromContentType(_contentType: string | undefined): number | null {
	return null;
}
