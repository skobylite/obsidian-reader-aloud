#!/usr/bin/env node
// Development-only speech server. It answers the OpenAI-compatible
// `POST /v1/audio/speech` request with real speech from the macOS `say`
// command, so the server-voice engine can be tested with no account, no key
// and no network. Special model names simulate provider quirks and errors.
//
//   node scripts/dev-speech-server.mjs [port]        (default port 8899)
//
// Models:
//   say            mp3, wav or pcm; word timestamps when asked
//   say-nomp3      rejects mp3 with HTTP 400 (like some providers)
//   say-pcm-only   accepts pcm only
//   say-slow       waits 2.5 s before it answers
//   say-nolength   wav with "unknown length" header fields
//   say-noctype    audio sent as application/octet-stream
//   err-401, err-402, err-429, err-500    always fail with that status
//   flaky-429      fails twice with 429 for each new text, then works
//   say-truncated  always sends only the first 15% of the audio bytes
//   flaky-truncated  sends truncated audio once for each new text, then works
//   say-empty      HTTP 200 with an empty body
//   say-jsonerror  HTTP 200 with a JSON error body
//
// Also: POST /dev/captioned_speech (Kokoro-FastAPI shape: audio with word
// timestamps), GET /v1/audio/voices, GET /_stats, POST /_reset, and
// POST /_config {"captioned": false, "delayMs": 0} to change behaviour in tests (delayMs up to
// 120000, so a client timeout can be tested).
import http from "node:http";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const run = promisify(execFile);
const PORT = Number(process.argv[2] ?? 8899);
const RATE = 24000;
const stats = { requests: 0, speech: 0, chars: 0, byModel: {}, log: [] };
const flaky = new Map();
const config = { captioned: true, delayMs: 0 };
let queue = Promise.resolve();
let voicesCache = null;

async function listVoices() {
	if (voicesCache) return voicesCache;
	try {
		const { stdout } = await run("say", ["-v", "?"]);
		voicesCache = stdout.split("\n").map((line) => /^(.+?)\s{2,}([a-z]{2}_[A-Z0-9]{2,3})/.exec(line)).filter(Boolean)
			.map((m) => ({ id: m[1].trim(), lang: m[2].replace("_", "-") }));
	} catch { voicesCache = [{ id: "Daniel", lang: "en-GB" }]; }
	return voicesCache;
}

function pcmFromWav(buf) {
	let off = 12;
	while (off + 8 <= buf.length) {
		const id = buf.toString("ascii", off, off + 4);
		const size = buf.readUInt32LE(off + 4);
		if (id === "data") return buf.subarray(off + 8, Math.min(buf.length, off + 8 + size));
		off += 8 + size + (size % 2);
	}
	throw new Error("no data chunk");
}

function wavFromPcm(pcm, unknownLength = false) {
	const h = Buffer.alloc(44);
	h.write("RIFF", 0); h.writeUInt32LE(unknownLength ? 0xffffffff : 36 + pcm.length, 4); h.write("WAVE", 8);
	h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
	h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
	h.write("data", 36); h.writeUInt32LE(unknownLength ? 0xffffffff : pcm.length, 40);
	return Buffer.concat([h, pcm]);
}

function mp3FromPcm(pcm) {
	return new Promise((resolve, reject) => {
		const ff = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "s16le", "-ar", String(RATE), "-ac", "1", "-i", "pipe:0", "-f", "mp3", "-b:a", "64k", "pipe:1"]);
		const out = [];
		ff.stdout.on("data", (d) => out.push(d));
		ff.on("error", reject);
		ff.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error("ffmpeg exit " + code))));
		ff.stdin.end(pcm);
	});
}

async function synth(text, voice) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dev-speech-"));
	const file = path.join(dir, "out.wav");
	try {
		await run("say", ["-v", voice, "-o", file, `--data-format=LEI16@${RATE}`, "--", text]);
		return pcmFromWav(await fs.readFile(file));
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

/** Word times spread over the clip in proportion to word length. */
function wordTimes(text, seconds) {
	const words = [...text.matchAll(/\S+/g)].map((m) => m[0]);
	const total = words.reduce((n, w) => n + w.length + 1, 0) || 1;
	let at = 0;
	return words.map((w) => {
		const start = (at / total) * seconds;
		at += w.length + 1;
		return { text: w, start: Number(start.toFixed(3)), end: Number(((at / total) * seconds).toFixed(3)) };
	});
}

function json(res, status, body, headers = {}) {
	const data = Buffer.from(JSON.stringify(body));
	res.writeHead(status, { "content-type": "application/json", "content-length": data.length, ...headers });
	res.end(data);
}
const fail = (res, status, message, headers) => json(res, status, { error: { message, code: status } }, headers);

async function speech(req, res, body, captioned = false) {
	const model = String(body.model ?? "");
	const input = typeof body.input === "string" ? body.input : "";
	const format = body.response_format ?? "pcm";
	const wantWords = Array.isArray(body.timestamp_granularities) && body.timestamp_granularities.includes("word");
	stats.speech++; stats.chars += input.length; stats.byModel[model] = (stats.byModel[model] ?? 0) + 1;
	stats.log.push({ path: captioned ? "captioned" : "speech", model, format, chars: input.length, words: wantWords, voice: body.voice ?? null, speed: body.speed ?? null, stream: body.stream ?? null, lang_code: body.lang_code ?? null, keys: Object.keys(body), auth: req.headers.authorization ? "present" : "none" });
	if (stats.log.length > 400) stats.log.shift();
	if (!input.trim()) return fail(res, 400, "input is required");
	if (body.speed !== undefined && body.speed !== 1) return fail(res, 400, "speed is not supported by this model");
	const err = /^err-(\d{3})$/.exec(model);
	if (err) return fail(res, Number(err[1]), `simulated error ${err[1]}`, err[1] === "429" ? { "retry-after": "1" } : {});
	if (model === "flaky-429") {
		const seen = flaky.get(input) ?? 0;
		flaky.set(input, seen + 1);
		if (seen < 2) return fail(res, 429, "rate limited (simulated)", { "retry-after": "1" });
	}
	if (model === "say-nomp3" && format === "mp3") return fail(res, 400, "response_format mp3 is not supported by this model");
	if (model === "say-pcm-only" && format !== "pcm") return fail(res, 400, `response_format ${format} is not supported by this model`);
	if (!["mp3", "wav", "pcm"].includes(format)) return fail(res, 400, `response_format ${format} is not supported`);
	if (model === "say-slow") await new Promise((r) => setTimeout(r, 2500));
	if (config.delayMs > 0) await new Promise((r) => setTimeout(r, config.delayMs));
	if (model === "say-empty") { res.writeHead(200, { "content-type": "audio/mpeg", "content-length": 0 }); return res.end(); }
	if (model === "say-jsonerror") return json(res, 200, { error: { message: "provider failed (simulated)", code: 502 } });
	const known = await listVoices();
	const voice = known.some((v) => v.id === body.voice) ? body.voice : "Daniel";
	const pcm = await (queue = queue.catch(() => {}).then(() => synth(input, voice)));
	const seconds = pcm.length / 2 / RATE;
	let audio; let type;
	if (format === "pcm") { audio = pcm; type = `audio/pcm;rate=${RATE};channels=1`; }
	else if (format === "wav") { audio = wavFromPcm(pcm, model === "say-nolength"); type = "audio/wav"; }
	else { audio = await mp3FromPcm(pcm); type = "audio/mpeg"; }
	let cut = model === "say-truncated";
	if (model === "flaky-truncated") { const seen = flaky.get("t:" + input) ?? 0; flaky.set("t:" + input, seen + 1); cut = seen < 1; }
	if (cut) audio = audio.subarray(0, Math.max(64, Math.floor(audio.length * 0.15)));
	if (captioned) return json(res, 200, { audio: audio.toString("base64"), audio_format: type.split(";")[0], timestamps: wordTimes(input, seconds).map((w) => ({ word: w.text, start_time: w.start, end_time: w.end })) });
	if (wantWords) return json(res, 200, { audio: audio.toString("base64"), media_type: type.split(";")[0], words: wordTimes(input, seconds) });
	res.writeHead(200, { "content-type": model === "say-noctype" ? "application/octet-stream" : type, "content-length": audio.length, "x-generation-id": "dev-" + stats.speech });
	res.end(audio);
}

const server = http.createServer(async (req, res) => {
	stats.requests++;
	try {
		const url = new URL(req.url ?? "/", "http://localhost");
		if (req.method === "GET" && url.pathname === "/_stats") return json(res, 200, stats);
		if (req.method === "POST" && url.pathname === "/_reset") { stats.requests = 0; stats.speech = 0; stats.chars = 0; stats.byModel = {}; stats.log = []; flaky.clear(); config.captioned = true; config.delayMs = 0; return json(res, 200, { ok: true }); }
		if (req.method === "GET" && url.pathname === "/v1/models") return json(res, 200, { object: "list", data: ["say", "say-nomp3", "say-pcm-only", "say-slow"].map((id) => ({ id, object: "model" })) });
		if (req.method === "GET" && url.pathname === "/v1/audio/voices") return json(res, 200, { voices: (await listVoices()).map((v) => v.id) });
		if (req.method === "POST" && (url.pathname === "/v1/audio/speech" || url.pathname === "/dev/captioned_speech" || url.pathname === "/_config")) {
			const chunks = [];
			for await (const c of req) chunks.push(c);
			let body;
			try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return fail(res, 400, "body is not JSON"); }
			if (url.pathname === "/_config") {
				if (typeof body.captioned === "boolean") config.captioned = body.captioned;
				if (typeof body.delayMs === "number") config.delayMs = Math.max(0, Math.min(120000, body.delayMs));
				return json(res, 200, config);
			}
			if (url.pathname === "/dev/captioned_speech") {
				if (!config.captioned) return fail(res, 404, "not found");
				return await speech(req, res, body, true);
			}
			return await speech(req, res, body);
		}
		fail(res, 404, "not found");
	} catch (e) {
		fail(res, 500, String(e?.message ?? e));
	}
});
server.listen(PORT, "127.0.0.1", () => console.log(`dev speech server on http://127.0.0.1:${PORT}/v1`));
