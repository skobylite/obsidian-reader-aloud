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
