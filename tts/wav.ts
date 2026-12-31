// reader-aloud: audio byte helpers for server voices. Pure: no DOM, no Obsidian, no Node.

export type DetectedAudio = "mp3" | "wav" | "ogg" | "flac" | "json" | "unknown";

export interface WavInfo {
	rate: number;
	channels: number;
	bits: number;
	dataOffset: number;
	dataLength: number;
	duration: number;
}

const FORMAT_PCM = 1;
const FORMAT_FLOAT = 3;
const FORMAT_EXTENSIBLE = 0xfffe;

function tag(view: DataView, offset: number): string {
	if (offset + 4 > view.byteLength) return "";
	return String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));
}

/** An MPEG audio frame header: sync, a real version, layer, bitrate and sample rate. */
function isMpegFrame(b: Uint8Array): boolean {
	if (b.length < 4 || b[0] !== 0xff || (b[1] & 0xe0) !== 0xe0) return false;
	const version = (b[1] >> 3) & 3;
	const layer = (b[1] >> 1) & 3;
	const bitrate = b[2] >> 4;
	const sampleRate = (b[2] >> 2) & 3;
	// Version 1 and layer 0 are reserved; bitrate 15 is invalid and 0 (free format) is too rare to trust.
	return version !== 1 && layer !== 0 && bitrate !== 0 && bitrate !== 15 && sampleRate !== 3;
}

export function detectAudio(bytes: ArrayBuffer): DetectedAudio {
	const b = new Uint8Array(bytes);
	if (b.length === 0) return "unknown";
	const view = new DataView(bytes);
	const head = tag(view, 0);
	if (head.slice(0, 3) === "ID3") return "mp3";
	if (head === "RIFF" && tag(view, 8) === "WAVE") return "wav";
	if (head === "OggS") return "ogg";
	if (head === "fLaC") return "flac";
	if (isMpegFrame(b)) return "mp3";
	let i = 0;
	if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) i = 3;
	while (i < b.length && (b[i] === 0x20 || b[i] === 0x09 || b[i] === 0x0a || b[i] === 0x0d)) i++;
	if (i < b.length && (b[i] === 0x7b || b[i] === 0x5b)) return "json";
	return "unknown";
}

function looksLikeChunkId(view: DataView, offset: number): boolean {
	if (offset + 8 > view.byteLength) return false;
	for (let k = 0; k < 4; k++) {
		const c = view.getUint8(offset + k);
		if (c < 0x20 || c > 0x7e) return false;
	}
	return true;
}

interface Fmt { format: number; channels: number; rate: number; bits: number }

function readFmt(view: DataView, body: number, size: number): Fmt | null {
	if (size < 16 || body + 16 > view.byteLength) return null;
	let format = view.getUint16(body, true);
	const channels = view.getUint16(body + 2, true);
	const rate = view.getUint32(body + 4, true);
	const bits = view.getUint16(body + 14, true);
	if (format === FORMAT_EXTENSIBLE) {
		// The real format is the first two bytes of the sub-format GUID.
		if (size < 40 || body + 26 > view.byteLength) return null;
		format = view.getUint16(body + 24, true);
	}
	if (format !== FORMAT_PCM && format !== FORMAT_FLOAT) return null;
	if (!channels || !rate || !bits) return null;
	return { format, channels, rate, bits };
}

export function parseWav(bytes: ArrayBuffer): WavInfo | null {
	if (bytes.byteLength < 12) return null;
	const view = new DataView(bytes);
	if (tag(view, 0) !== "RIFF" || tag(view, 8) !== "WAVE") return null;
	const len = bytes.byteLength;
	let fmt: Fmt | null = null;
	let dataOffset = -1;
	let dataLength = 0;
	let placeholder = false;
	let off = 12;
	while (off + 8 <= len) {
		const id = tag(view, off);
		const size = view.getUint32(off + 4, true);
		const body = off + 8;
		const runsPast = size === 0xffffffff || body + size > len;
		if (id === "fmt ") {
			fmt = readFmt(view, body, size);
			if (!fmt) return null;
		} else if (id === "data") {
			dataOffset = body;
			placeholder = size === 0 || runsPast;
			dataLength = placeholder ? len - body : size;
			if (placeholder) break;
		}
		if (runsPast) break;
		let next = body + size;
		// Chunks are padded to an even length, but some writers skip the pad byte.
		if (size & 1 && (looksLikeChunkId(view, next + 1) || !looksLikeChunkId(view, next))) next++;
		off = next;
	}
	if (!fmt || dataOffset < 0) return null;
	const frame = fmt.channels * Math.ceil(fmt.bits / 8);
	if (placeholder) dataLength -= dataLength % frame;
	return {
		rate: fmt.rate,
		channels: fmt.channels,
		bits: fmt.bits,
		dataOffset,
		dataLength,
		duration: dataLength / (fmt.rate * frame),
	};
}

export function fixWavSizes(bytes: ArrayBuffer): ArrayBuffer {
	const info = parseWav(bytes);
	if (!info) return bytes;
	const view = new DataView(bytes);
	const riff = bytes.byteLength - 8;
	const sizeAt = info.dataOffset - 4;
	if (view.getUint32(4, true) === riff && view.getUint32(sizeAt, true) === info.dataLength) return bytes;
	const copy = bytes.slice(0);
	const out = new DataView(copy);
	out.setUint32(4, riff, true);
	out.setUint32(sizeAt, info.dataLength, true);
	return copy;
}

function writeHeader(view: DataView, rate: number, channels: number, bits: number, dataLength: number, riff: number): void {
	const ascii = (offset: number, text: string): void => {
		for (let k = 0; k < 4; k++) view.setUint8(offset + k, text.charCodeAt(k));
	};
	const align = channels * (bits / 8);
	ascii(0, "RIFF");
	view.setUint32(4, riff, true);
	ascii(8, "WAVE");
	ascii(12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, FORMAT_PCM, true);
	view.setUint16(22, channels, true);
	view.setUint32(24, rate, true);
	view.setUint32(28, rate * align, true);
	view.setUint16(32, align, true);
	view.setUint16(34, bits, true);
	ascii(36, "data");
	view.setUint32(40, dataLength, true);
}

function positiveInt(n: number, fallback: number): number {
	return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

export function pcmToWav(pcm: ArrayBuffer, rate: number, channels = 1): ArrayBuffer {
	const ch = positiveInt(channels, 1);
	const hz = positiveInt(rate, 24000);
	const frame = ch * 2;
	// A partial last frame would make players reject the file.
	const length = pcm.byteLength - (pcm.byteLength % frame);
	const out = new ArrayBuffer(44 + length);
	writeHeader(new DataView(out), hz, ch, 16, length, 36 + length);
	new Uint8Array(out, 44).set(new Uint8Array(pcm, 0, length));
	return out;
}

export function silentWav(seconds: number, rate = 8000): ArrayBuffer {
	const hz = positiveInt(rate, 8000);
	const length = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * hz) : 0;
	const pad = length & 1;
	const out = new ArrayBuffer(44 + length + pad);
	writeHeader(new DataView(out), hz, 1, 8, length, 36 + length + pad);
	// 8-bit WAV is unsigned: 128 is the zero line.
	new Uint8Array(out, 44, length).fill(128);
	return out;
}

let decodeTable: Int8Array | null = null;

function table(): Int8Array {
	if (decodeTable) return decodeTable;
	const t = new Int8Array(128).fill(-1);
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	for (let k = 0; k < alphabet.length; k++) t[alphabet.charCodeAt(k)] = k;
	t[0x2d] = 62; // "-" in the URL-safe alphabet
	t[0x5f] = 63; // "_" in the URL-safe alphabet
	decodeTable = t;
	return t;
}

export function base64ToBytes(text: string): ArrayBuffer {
	let start = 0;
	if (text.slice(0, 64).trimStart().toLowerCase().startsWith("data:")) {
		const comma = text.indexOf(",");
		start = comma < 0 ? text.length : comma + 1;
	}
	const t = table();
	const out = new Uint8Array(Math.ceil(((text.length - start) * 3) / 4));
	let n = 0;
	let acc = 0;
	let bits = 0;
	const end = text.length;
	let i = start;
	for (; i < end; i++) {
		// Fast path: four clean characters make three bytes.
		if (bits === 0 && i + 4 <= end) {
			const a = text.charCodeAt(i), b = text.charCodeAt(i + 1), c = text.charCodeAt(i + 2), d = text.charCodeAt(i + 3);
			if ((a | b | c | d) < 128) {
				const va = t[a], vb = t[b], vc = t[c], vd = t[d];
				if ((va | vb | vc | vd) >= 0) {
					const v = (va << 18) | (vb << 12) | (vc << 6) | vd;
					out[n++] = v >> 16;
					out[n++] = (v >> 8) & 0xff;
					out[n++] = v & 0xff;
					i += 3;
					continue;
				}
			}
		}
		const c = text.charCodeAt(i);
		if (c === 0x3d) break; // "=" ends the data
		const v = c < 128 ? t[c] : -1;
		// Whitespace and any other stray character are skipped.
		if (v < 0) continue;
		acc = ((acc << 6) | v) & 0xffffff;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			out[n++] = (acc >> bits) & 0xff;
		}
	}
	return out.buffer.slice(0, n);
}

export function headerValue(headers: Record<string, string>, name: string): string | undefined {
	if (!headers) return undefined;
	const wanted = name.toLowerCase();
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() === wanted) return headers[key];
	}
	return undefined;
}

export function pcmRateFromContentType(contentType: string | undefined): number | null {
	if (!contentType) return null;
	const parts = contentType.split(";");
	for (let k = 1; k < parts.length; k++) {
		const eq = parts[k].indexOf("=");
		if (eq < 0) continue;
		const key = parts[k].slice(0, eq).trim().toLowerCase();
		if (key !== "rate" && key !== "samplerate" && key !== "sample_rate" && key !== "sample-rate") continue;
		const raw = parts[k].slice(eq + 1).trim().replace(/^"|"$/g, "");
		if (!/^\d+$/.test(raw)) return null;
		const rate = parseInt(raw, 10);
		return rate >= 1000 && rate <= 768000 ? rate : null;
	}
	return null;
}

/* ── MP3 frames ──────────────────────────────────────────────────────────── */

const BITRATES: Record<string, number[]> = {
	"1-1": [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
	"1-2": [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
	"1-3": [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
	"2-1": [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
	"2-2": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
	"2-3": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};

interface Mp3Frame {
	length: number;
	samples: number;
	rate: number;
}

function mp3Frame(b: Uint8Array, off: number): Mp3Frame | null {
	if (off + 4 > b.length || b[off] !== 0xff || (b[off + 1] & 0xe0) !== 0xe0) return null;
	const version = (b[off + 1] >> 3) & 3; // 0: 2.5, 2: 2, 3: 1
	const layerBits = (b[off + 1] >> 1) & 3; // 1: III, 2: II, 3: I
	const brIndex = b[off + 2] >> 4;
	const srIndex = (b[off + 2] >> 2) & 3;
	if (version === 1 || layerBits === 0 || brIndex === 0 || brIndex === 15 || srIndex === 3) return null;
	const layer = 4 - layerBits;
	const v1 = version === 3;
	const kbps = BITRATES[`${v1 ? 1 : 2}-${layer}`][brIndex];
	const rate = [44100, 48000, 32000][srIndex] / (v1 ? 1 : version === 2 ? 2 : 4);
	const pad = (b[off + 2] >> 1) & 1;
	const samples = layer === 1 ? 384 : layer === 3 && !v1 ? 576 : 1152;
	const length = layer === 1 ? (Math.floor((12 * kbps * 1000) / rate) + pad) * 4 : Math.floor(((samples / 8) * kbps * 1000) / rate) + pad;
	return length > 4 ? { length, samples, rate } : null;
}

function hasTag(b: Uint8Array, from: number, to: number): boolean {
	for (let i = from; i + 4 <= to; i++) {
		const t = String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
		if (t === "Xing" || t === "Info" || t === "VBRI") return true;
	}
	return false;
}

/** Bytes of an ID3v2 tag at `off` (header, body and footer), or 0 when none starts there. */
function id3Size(b: Uint8Array, off: number): number {
	if (off + 10 > b.length || b[off] !== 0x49 || b[off + 1] !== 0x44 || b[off + 2] !== 0x33) return 0;
	const size = ((b[off + 6] & 0x7f) << 21) | ((b[off + 7] & 0x7f) << 14) | ((b[off + 8] & 0x7f) << 7) | (b[off + 9] & 0x7f);
	return 10 + size + (b[off + 5] & 0x10 ? 10 : 0);
}

/** An ID3v1 tag: "TAG" in the last 128 bytes. */
function isId3v1(b: Uint8Array, off: number): boolean {
	return off === b.length - 128 && b[off] === 0x54 && b[off + 1] === 0x41 && b[off + 2] === 0x47;
}

/** Seconds of MPEG audio in the bytes, or null when they are not MP3. Walks the frames, so no element is needed.
 *  ID3v2 tags between frames (MP3 files joined together) are skipped; a Xing, Info or VBRI frame carries no sound. */
export function mp3Duration(bytes: ArrayBuffer): number | null {
	const b = new Uint8Array(bytes);
	let start = 0;
	for (let n = id3Size(b, start); n > 0; n = id3Size(b, start)) start += n;
	// The first frame must chain to a second one (or end the data), so random bytes are not taken for audio.
	let first = -1;
	const scanTo = Math.min(b.length, start + 8192);
	for (let i = start; i < scanTo; i++) {
		const f = mp3Frame(b, i);
		if (!f) continue;
		const next = i + f.length;
		if (next === b.length || mp3Frame(b, next) || id3Size(b, next) > 0) {
			first = i;
			break;
		}
	}
	if (first < 0) return null;
	let off = first;
	let seconds = 0;
	let frames = 0;
	// Tag bytes between frames: not sound, and not counted against the coverage check.
	let tags = 0;
	while (off < b.length) {
		const tagLen = id3Size(b, off);
		if (tagLen > 0) {
			off += tagLen;
			tags += tagLen;
			// Each joined file may start with its own Xing or Info frame.
			frames = 0;
			continue;
		}
		// A trailing ID3v1 tag ends the audio (the check below already allows 128 bytes for it).
		if (isId3v1(b, off)) break;
		const f = mp3Frame(b, off);
		if (!f || off + f.length > b.length) break;
		if (!(frames === 0 && hasTag(b, off + 4, Math.min(off + f.length, off + 64)))) seconds += f.samples / f.rate;
		frames++;
		off += f.length;
	}
	const covered = Math.min(off, b.length) - first - tags;
	if (seconds <= 0 || covered < 0.8 * (b.length - start - tags - 128)) return null;
	return seconds;
}
