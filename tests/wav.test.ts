import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	base64ToBytes, detectAudio, fixWavSizes, headerValue, mp3Duration, parseWav, pcmRateFromContentType, pcmToWav, silentWav,
} from "../tts/wav";

function buf(...parts: (number[] | string | Uint8Array)[]): ArrayBuffer {
	const bytes: number[] = [];
	for (const p of parts) {
		if (typeof p === "string") for (let i = 0; i < p.length; i++) bytes.push(p.charCodeAt(i));
		else bytes.push(...Array.from(p));
	}
	return new Uint8Array(bytes).buffer;
}

function u32(n: number): number[] {
	return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
}

function u16(n: number): number[] {
	return [n & 0xff, (n >>> 8) & 0xff];
}

function fmtChunk(format: number, channels: number, rate: number, bits: number): number[] {
	const align = channels * Math.ceil(bits / 8);
	return [...Array.from(new TextEncoder().encode("fmt ")), ...u32(16), ...u16(format), ...u16(channels), ...u32(rate), ...u32(rate * align), ...u16(align), ...u16(bits)];
}

function chunk(id: string, size: number, body: number[]): number[] {
	return [...Array.from(new TextEncoder().encode(id)), ...u32(size), ...body];
}

function wav(riff: number, chunks: number[][]): ArrayBuffer {
	return buf("RIFF", u32(riff), "WAVE", ...chunks.map((c) => Uint8Array.from(c)));
}

function zeros(n: number): number[] {
	return new Array<number>(n).fill(0);
}

function u32At(b: ArrayBuffer, offset: number): number {
	return new DataView(b).getUint32(offset, true);
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** A plain reference encoder, so the tests do not lean on Node globals. */
function toBase64(bytes: Uint8Array): string {
	const out: string[] = [];
	for (let i = 0; i < bytes.length; i += 3) {
		const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
		out.push(ALPHABET[(n >> 18) & 63], ALPHABET[(n >> 12) & 63]);
		out.push(i + 1 < bytes.length ? ALPHABET[(n >> 6) & 63] : "=");
		out.push(i + 2 < bytes.length ? ALPHABET[n & 63] : "=");
	}
	return out.join("");
}

describe("detectAudio", () => {
	test("known magic bytes", () => {
		assert.equal(detectAudio(buf("ID3", [4, 0, 0])), "mp3");
		assert.equal(detectAudio(buf([0xff, 0xfb, 0x90, 0x64])), "mp3");
		assert.equal(detectAudio(buf([0xff, 0xf3, 0x84, 0xc4])), "mp3");
		assert.equal(detectAudio(buf("RIFF", u32(4), "WAVE")), "wav");
		assert.equal(detectAudio(buf("OggS", [0, 2])), "ogg");
		assert.equal(detectAudio(buf("fLaC", [0])), "flac");
	});
	test("json after whitespace or a byte order mark", () => {
		assert.equal(detectAudio(buf("{\"a\":1}")), "json");
		assert.equal(detectAudio(buf(" \r\n\t[1]")), "json");
		assert.equal(detectAudio(buf([0xef, 0xbb, 0xbf], "{}")), "json");
		assert.equal(detectAudio(buf([0xef, 0xbb, 0xbf], "  {}")), "json");
	});
	test("unknown for empty, text, AAC and invalid frame headers", () => {
		assert.equal(detectAudio(new ArrayBuffer(0)), "unknown");
		assert.equal(detectAudio(buf("Hello there")), "unknown");
		assert.equal(detectAudio(buf("<html>")), "unknown");
		assert.equal(detectAudio(buf("RIFF", u32(4), "AVI ")), "unknown");
		assert.equal(detectAudio(buf([0xff, 0xf1, 0x50, 0x80])), "unknown", "ADTS AAC has layer 0");
		assert.equal(detectAudio(buf([0xff, 0xfb, 0xf0, 0x00])), "unknown", "bitrate index 15");
		assert.equal(detectAudio(buf([0xff, 0xfb, 0x0c, 0x00])), "unknown", "free format and reserved sample rate");
		assert.equal(detectAudio(buf([0xff, 0xeb, 0x90, 0x00])), "unknown", "reserved version");
		assert.equal(detectAudio(buf([0xff, 0xff])), "unknown", "too short for a frame header");
		assert.equal(detectAudio(buf([0xff, 0x1b, 0x90, 0x00])), "unknown", "no sync");
	});
	test("random bytes are rarely called audio", () => {
		let seed = 12345;
		let hits = 0;
		for (let n = 0; n < 2000; n++) {
			const b = new Uint8Array(16);
			for (let i = 0; i < b.length; i++) {
				seed = (seed * 1103515245 + 12345) & 0x7fffffff;
				b[i] = seed & 0xff;
			}
			if (detectAudio(b.buffer) !== "unknown") hits++;
		}
		// Only "{", "[" or whitespace starts (about 2.7%) and the rare frame sync can match.
		assert.ok(hits < 100, `hits ${hits}`);
	});
});

describe("parseWav", () => {
	test("plain 16-bit mono", () => {
		const b = wav(36 + 8, [fmtChunk(1, 1, 8000, 16), chunk("data", 8, zeros(8))]);
		const info = parseWav(b);
		assert.deepEqual(info, { rate: 8000, channels: 1, bits: 16, dataOffset: 44, dataLength: 8, duration: 8 / 16000 });
	});
	test("JUNK, LIST and bext chunks before fmt, with odd sizes padded", () => {
		const b = wav(0, [chunk("JUNK", 3, [1, 2, 3, 0]), chunk("LIST", 5, [1, 2, 3, 4, 5, 0]), chunk("bext", 2, [9, 9]), fmtChunk(1, 2, 24000, 16), chunk("data", 16, zeros(16))]);
		const info = parseWav(b);
		assert.ok(info);
		assert.equal(info.channels, 2);
		assert.equal(info.rate, 24000);
		assert.equal(info.dataLength, 16);
		assert.equal(info.dataOffset, b.byteLength - 16);
		assert.equal(info.duration, 16 / (24000 * 4));
	});
	test("odd chunk written without its pad byte", () => {
		const b = wav(0, [chunk("JUNK", 3, [1, 2, 3]), fmtChunk(1, 1, 8000, 16), chunk("data", 4, zeros(4))]);
		const info = parseWav(b);
		assert.ok(info);
		assert.equal(info.dataLength, 4);
	});
	test("float and extensible formats", () => {
		const f = parseWav(wav(0, [fmtChunk(3, 1, 48000, 32), chunk("data", 8, zeros(8))]));
		assert.equal(f?.bits, 32);
		assert.equal(f?.duration, 2 / 48000);
		const extBody = [...u16(0xfffe), ...u16(1), ...u32(22050), ...u32(44100), ...u16(2), ...u16(16), ...u16(22), ...u16(16), ...u32(4), ...u16(1), ...zeros(14)];
		const ext = parseWav(wav(0, [chunk("fmt ", 40, extBody), chunk("data", 4, zeros(4))]));
		assert.equal(ext?.rate, 22050);
		const extAdpcm = [...extBody];
		extAdpcm[24] = 2;
		assert.equal(parseWav(wav(0, [chunk("fmt ", 40, extAdpcm), chunk("data", 4, zeros(4))])), null);
	});
	test("other codecs are refused", () => {
		assert.equal(parseWav(wav(0, [fmtChunk(2, 1, 8000, 4), chunk("data", 4, zeros(4))])), null);
		assert.equal(parseWav(wav(0, [fmtChunk(1, 0, 8000, 16), chunk("data", 4, zeros(4))])), null);
	});
	test("placeholder data sizes run to the end in whole frames", () => {
		for (const size of [0, 0xffffffff, 1000]) {
			const info = parseWav(wav(0xffffffff, [fmtChunk(1, 1, 8000, 16), chunk("data", size, zeros(11))]));
			assert.ok(info, `size ${size}`);
			assert.equal(info.dataLength, 10, `size ${size}`);
			assert.equal(info.dataOffset, 44);
		}
	});
	test("zero-length data at the end", () => {
		const info = parseWav(wav(36, [fmtChunk(1, 1, 8000, 16), chunk("data", 0, [])]));
		assert.ok(info);
		assert.equal(info.dataLength, 0);
		assert.equal(info.duration, 0);
	});
	test("data before fmt and chunks after data", () => {
		const info = parseWav(wav(0, [chunk("data", 4, zeros(4)), fmtChunk(1, 1, 8000, 16), chunk("LIST", 4, zeros(4))]));
		assert.equal(info?.dataOffset, 20);
		assert.equal(info?.dataLength, 4);
	});
	test("null for missing chunks, truncation and garbage", () => {
		assert.equal(parseWav(new ArrayBuffer(0)), null);
		assert.equal(parseWav(buf("RIFF", u32(4), "WAVE")), null);
		assert.equal(parseWav(wav(0, [fmtChunk(1, 1, 8000, 16)])), null, "no data chunk");
		assert.equal(parseWav(wav(0, [chunk("data", 4, zeros(4))])), null, "no fmt chunk");
		assert.equal(parseWav(wav(0, [chunk("LIST", 99, zeros(4)), fmtChunk(1, 1, 8000, 16)])), null, "chunk runs past the end");
		const full = wav(0, [fmtChunk(1, 1, 8000, 16), chunk("data", 8, zeros(8))]);
		assert.equal(parseWav(full.slice(0, 30)), null, "cut inside fmt");
		assert.equal(parseWav(full.slice(0, 40)), null, "cut inside the data header");
		assert.equal(parseWav(full.slice(0, 46))?.dataLength, 2, "cut inside data");
		assert.equal(parseWav(buf("not a wav file at all")), null);
		assert.equal(parseWav(buf("RIFF", u32(4), "WAVE", [0xff, 0xfe, 0x00])), null);
	});
});

describe("fixWavSizes", () => {
	test("returns the same buffer when the sizes are right", () => {
		const b = wav(36 + 8, [fmtChunk(1, 1, 8000, 16), chunk("data", 8, zeros(8))]);
		assert.equal(fixWavSizes(b), b);
	});
	test("repairs placeholder sizes in a copy", () => {
		const b = wav(0xffffffff, [fmtChunk(1, 1, 8000, 16), chunk("data", 0xffffffff, zeros(8))]);
		const fixed = fixWavSizes(b);
		assert.notEqual(fixed, b);
		assert.equal(u32At(b, 4), 0xffffffff, "input untouched");
		assert.equal(u32At(fixed, 4), fixed.byteLength - 8);
		assert.equal(u32At(fixed, 40), 8);
		assert.equal(fixWavSizes(fixed), fixed);
	});
	test("repairs a zero data size, a wrong RIFF size and a truncated file", () => {
		const zero = fixWavSizes(wav(36 + 6, [fmtChunk(1, 1, 8000, 16), chunk("data", 0, zeros(6))]));
		assert.equal(u32At(zero, 40), 6);
		const wrongRiff = fixWavSizes(wav(5, [fmtChunk(1, 1, 8000, 16), chunk("data", 4, zeros(4))]));
		assert.equal(u32At(wrongRiff, 4), 40);
		const truncated = fixWavSizes(wav(36 + 1000, [fmtChunk(1, 1, 8000, 16), chunk("data", 1000, zeros(7))]));
		assert.equal(u32At(truncated, 40), 6);
		assert.equal(parseWav(truncated)?.dataLength, 6);
	});
	test("repairs the data size after a LIST chunk", () => {
		const b = wav(0, [chunk("LIST", 4, zeros(4)), fmtChunk(1, 1, 8000, 16), chunk("data", 0xffffffff, zeros(4))]);
		const fixed = fixWavSizes(b);
		const info = parseWav(fixed);
		assert.ok(info);
		assert.equal(u32At(fixed, info.dataOffset - 4), 4);
	});
	test("leaves non-WAV input alone", () => {
		const b = buf("ID3", [4, 0]);
		assert.equal(fixWavSizes(b), b);
		const empty = new ArrayBuffer(0);
		assert.equal(fixWavSizes(empty), empty);
	});
});

describe("pcmToWav and silentWav", () => {
	test("pcmToWav writes a 44-byte header", () => {
		const pcm = Uint8Array.from([1, 2, 3, 4, 5, 6]).buffer;
		const out = pcmToWav(pcm, 24000);
		assert.equal(out.byteLength, 50);
		assert.equal(detectAudio(out), "wav");
		assert.deepEqual(parseWav(out), { rate: 24000, channels: 1, bits: 16, dataOffset: 44, dataLength: 6, duration: 3 / 24000 });
		assert.deepEqual(Array.from(new Uint8Array(out, 44)), [1, 2, 3, 4, 5, 6]);
		assert.equal(u32At(out, 28), 48000, "byte rate");
		assert.equal(fixWavSizes(out), out);
	});
	test("pcmToWav stereo drops a partial frame; empty input", () => {
		const out = pcmToWav(new Uint8Array(10).buffer, 44100, 2);
		assert.equal(parseWav(out)?.dataLength, 8);
		assert.equal(parseWav(out)?.channels, 2);
		const empty = pcmToWav(new ArrayBuffer(0), 24000);
		assert.equal(empty.byteLength, 44);
		assert.equal(parseWav(empty)?.duration, 0);
	});
	test("silentWav is 8-bit unsigned silence", () => {
		const out = silentWav(0.5);
		const info = parseWav(out);
		assert.deepEqual(info, { rate: 8000, channels: 1, bits: 8, dataOffset: 44, dataLength: 4000, duration: 0.5 });
		assert.ok(new Uint8Array(out, 44).every((v) => v === 128));
		assert.equal(fixWavSizes(out), out);
	});
	test("silentWav pads an odd length and handles zero and bad input", () => {
		const odd = silentWav(1 / 8000);
		assert.equal(odd.byteLength, 46);
		assert.equal(parseWav(odd)?.dataLength, 1);
		assert.equal(fixWavSizes(odd), odd);
		assert.equal(silentWav(0).byteLength, 44);
		assert.equal(silentWav(Number.NaN).byteLength, 44);
		assert.equal(parseWav(silentWav(1, 16000))?.rate, 16000);
	});
});

describe("base64ToBytes", () => {
	const sample = Uint8Array.from([0, 1, 2, 250, 251, 252, 253, 254, 255, 62, 63, 64, 10]);
	test("standard, padded and unpadded", () => {
		for (let len = 0; len <= sample.length; len++) {
			const part = sample.slice(0, len);
			const b64 = toBase64(part);
			assert.deepEqual(new Uint8Array(base64ToBytes(b64)), part, b64);
			assert.deepEqual(new Uint8Array(base64ToBytes(b64.replace(/=+$/, ""))), part, b64);
		}
	});
	test("URL-safe alphabet, whitespace and data prefixes", () => {
		const b64 = toBase64(sample);
		const url = b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
		assert.deepEqual(new Uint8Array(base64ToBytes(url)), sample);
		const spaced = b64.replace(/(.{4})/g, "$1\n ") + "\r\n";
		assert.deepEqual(new Uint8Array(base64ToBytes(spaced)), sample);
		const misaligned = b64.replace(/(.{3})/g, "$1 \t");
		assert.deepEqual(new Uint8Array(base64ToBytes(misaligned)), sample);
		assert.deepEqual(new Uint8Array(base64ToBytes("Q\u00e9UJD")), Uint8Array.from([65, 66, 67]), "a stray non-ASCII character is skipped");
		assert.deepEqual(new Uint8Array(base64ToBytes("data:audio/mpeg;base64," + b64)), sample);
		assert.deepEqual(new Uint8Array(base64ToBytes(" DATA:audio/wav;base64," + b64)), sample);
	});
	test("empty and odd input", () => {
		assert.equal(base64ToBytes("").byteLength, 0);
		assert.equal(base64ToBytes("data:audio/mpeg;base64,").byteLength, 0);
		assert.equal(base64ToBytes("====").byteLength, 0);
		assert.equal(base64ToBytes("Q").byteLength, 0, "a lone character holds no full byte");
		assert.deepEqual(new Uint8Array(base64ToBytes("QUJD")), Uint8Array.from([65, 66, 67]));
	});
	test("a megabyte decodes and matches", () => {
		const big = new Uint8Array(1 << 20);
		for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 0xff;
		const out = new Uint8Array(base64ToBytes(toBase64(big)));
		assert.equal(out.length, big.length);
		let same = true;
		for (let i = 0; i < big.length; i++) if (out[i] !== big[i]) same = false;
		assert.ok(same);
	});
	test("matches a known vector", () => {
		assert.equal(toBase64(Uint8Array.from([77, 97, 110, 77, 97])), "TWFuTWE=");
	});
	test("decoded mp3 bytes are detected", () => {
		assert.equal(detectAudio(base64ToBytes("SUQzBAAAAAAAI1RTU0U=")), "mp3");
	});
});

describe("headerValue and pcmRateFromContentType", () => {
	test("headerValue ignores case", () => {
		const h = { "Content-Type": "audio/wav", "x-other": "1" };
		assert.equal(headerValue(h, "content-type"), "audio/wav");
		assert.equal(headerValue(h, "CONTENT-TYPE"), "audio/wav");
		assert.equal(headerValue(h, "X-Other"), "1");
		assert.equal(headerValue(h, "missing"), undefined);
		assert.equal(headerValue({}, "content-type"), undefined);
	});
	test("rates from content types", () => {
		assert.equal(pcmRateFromContentType("audio/pcm;rate=24000"), 24000);
		assert.equal(pcmRateFromContentType("audio/L16; rate=24000; channels=1"), 24000);
		assert.equal(pcmRateFromContentType("audio/pcm;rate=24000;channels=1"), 24000);
		assert.equal(pcmRateFromContentType("audio/L16;channels=1;RATE=44100"), 44100);
		assert.equal(pcmRateFromContentType("audio/pcm; sample_rate=\"16000\""), 16000);
	});
	test("null when absent or invalid", () => {
		assert.equal(pcmRateFromContentType(undefined), null);
		assert.equal(pcmRateFromContentType(""), null);
		assert.equal(pcmRateFromContentType("audio/pcm"), null);
		assert.equal(pcmRateFromContentType("audio/wav; charset=binary"), null);
		assert.equal(pcmRateFromContentType("audio/pcm;rate=abc"), null);
		assert.equal(pcmRateFromContentType("audio/pcm;rate=12"), null);
		assert.equal(pcmRateFromContentType("audio/pcm;rate=-24000"), null);
		assert.equal(pcmRateFromContentType("audio/pcm;rate"), null);
	});
});

/* ── mp3Duration (one frame walker for the engine and the sinks) ──────────── */

function mp3Frames(seconds: number, opts: { id3?: boolean; xing?: boolean } = {}): Uint8Array {
	const FRAME = 417;
	const frames = Math.max(2, Math.round(seconds / (1152 / 44100)));
	const head = opts.id3 ? 10 : 0;
	const out = new Uint8Array(head + frames * FRAME);
	if (opts.id3) out.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]);
	for (let i = 0; i < frames; i++) {
		const o = head + i * FRAME;
		out.set([0xff, 0xfb, 0x90, 0x64], o);
	}
	if (opts.xing) out.set([0x49, 0x6e, 0x66, 0x6f], head + 36);
	return out;
}

function join(...parts: Uint8Array[]): ArrayBuffer {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let off = 0;
	for (const p of parts) {
		out.set(p, off);
		off += p.length;
	}
	return out.buffer;
}

const FRAME_S = 1152 / 44100;

test("mp3Duration: MP3 files joined together, each with its own ID3 tag, count in full (SNK-3, NET-5)", () => {
	const a = mp3Duration(join(mp3Frames(2, { id3: true }), mp3Frames(3, { id3: true })));
	const b = mp3Duration(join(mp3Frames(3, { id3: true }), mp3Frames(2, { id3: true })));
	const c = mp3Duration(join(mp3Frames(2, { id3: true }), mp3Frames(2, { id3: true }), mp3Frames(3, { id3: true })));
	assert.ok(a !== null && Math.abs(a - 5) < 0.05, String(a));
	assert.ok(b !== null && Math.abs(b - 5) < 0.05, String(b));
	assert.ok(c !== null && Math.abs(c - 7) < 0.05, String(c));
});

test("mp3Duration: an Info frame carries no sound, in each joined file too (HYG-3)", () => {
	const one = mp3Duration(join(mp3Frames(1, { xing: true })));
	const frames = Math.round(1 / FRAME_S);
	assert.ok(one !== null && Math.abs(one - (frames - 1) * FRAME_S) < 1e-6, String(one));
	const two = mp3Duration(join(mp3Frames(1, { id3: true, xing: true }), mp3Frames(1, { id3: true, xing: true })));
	assert.ok(two !== null && Math.abs(two - 2 * (frames - 1) * FRAME_S) < 1e-6, String(two));
});

test("mp3Duration: trailing junk is refused; a trailing ID3v1 tag is not (HYG-3)", () => {
	assert.equal(mp3Duration(join(mp3Frames(0.26), new Uint8Array(3000))), null);
	const tag = new Uint8Array(128);
	tag.set([0x54, 0x41, 0x47]);
	const d = mp3Duration(join(mp3Frames(1), tag));
	assert.ok(d !== null && Math.abs(d - Math.round(1 / FRAME_S) * FRAME_S) < 1e-6, String(d));
	assert.equal(mp3Duration(new ArrayBuffer(4000)), null);
});
