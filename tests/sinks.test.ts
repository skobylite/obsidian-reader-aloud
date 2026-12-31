// reader-aloud: StreamSink and SwapSink against a fake audio element, MediaSource and SourceBuffer.

import assert from "node:assert/strict";
import { test } from "node:test";
import { StreamSink, SwapSink, streamSupported } from "../tts/sinks";
import type { PlatformInfo, SinkEvents } from "../tts/types";
import { pcmToWav } from "../tts/wav";
import { fakeWindow, mp3, settle, type FakeAudio, type FakeWindow } from "./helpers/fake-media";

const MAC: PlatformInfo = { os: "mac", mobile: false, phone: false };

interface Rig {
	f: FakeWindow;
	log: string[];
	events: SinkEvents;
}

function rig(opts: { managed?: boolean; mediaSource?: boolean } = {}): Rig {
	const f = fakeWindow(opts);
	const log: string[] = [];
	const events: SinkEvents = {
		onTick: () => undefined,
		onClipEnd: (id) => log.push(`end:${id}`),
		onWaiting: (w) => log.push(`waiting:${w}`),
		onExternalPause: () => log.push("extPause"),
		onExternalPlay: () => log.push("extPlay"),
		onError: (kind, message) => log.push(`error:${kind}:${message}`),
	};
	return { f, log, events };
}

/** A stream sink with an open source and one clip of `seconds`, playing. */
async function playingStream(r: Rig, seconds = 20): Promise<{ sink: StreamSink; audio: FakeAudio }> {
	const sink = new StreamSink(r.f.win, r.events, MAC);
	sink.prime();
	r.f.mediaSources[0].open();
	await sink.append({ id: "c1", bytes: mp3(seconds), format: "mp3" });
	await sink.play();
	await settle();
	return { sink, audio: r.f.audios[0] };
}

/** The clock moves for `ms` in 50 ms steps. */
function run(r: Rig, audio: FakeAudio, ms: number): void {
	for (let t = 0; t < ms; t += 50) {
		audio.playTo(audio.currentTime + 0.05);
		r.f.tick(50);
	}
}

function errors(r: Rig): string[] {
	return r.log.filter((l) => l.startsWith("error:"));
}

test("streamSupported: MediaSource or ManagedMediaSource with audio/mpeg", () => {
	assert.equal(streamSupported(fakeWindow().win), true);
	assert.equal(streamSupported(fakeWindow({ managed: true }).win), true);
	assert.equal(streamSupported(fakeWindow({ mediaSource: false }).win), false);
});

test("stream: appends are serialised in sequence mode and positions follow the clips", async () => {
	const r = rig();
	const sink = new StreamSink(r.f.win, r.events, MAC);
	sink.prime();
	r.f.mediaSources[0].open();
	const [a, b] = await Promise.all([
		sink.append({ id: "a", bytes: mp3(1), format: "mp3" }),
		sink.append({ id: "b", bytes: mp3(2), format: "mp3" }),
	]);
	assert.ok(Math.abs(a - 1) < 0.03 && Math.abs(b - 2) < 0.03);
	assert.equal(r.f.mediaSources[0].sb?.mode, "sequence");
	const audio = r.f.audios[0];
	audio.currentTime = 1.5;
	assert.equal(sink.position()?.clipId, "b");
});

test("stream: a sequential clip end is sent once the play head reaches the next clip", async () => {
	const r = rig();
	const { sink, audio } = await playingStream(r, 1);
	await sink.append({ id: "c2", bytes: mp3(1), format: "mp3" });
	run(r, audio, 1100);
	assert.deepEqual(r.log.filter((l) => l.startsWith("end:")), ["end:c1"]);
	assert.deepEqual(errors(r), []);
});

test("stream: a natural end pause is not external; an OS pause and play are", async () => {
	const r = rig();
	const { audio } = await playingStream(r, 2);
	audio.ended = true;
	audio.paused = true;
	audio.fire("pause");
	assert.ok(!r.log.includes("extPause"));
	audio.ended = false;
	audio.externalPlay();
	audio.externalPause();
	assert.deepEqual(r.log.filter((l) => l.startsWith("ext")), ["extPlay", "extPause"]);
});

test("TST-1: a resume after a short OS pause gives the audio device time to start", async () => {
	const r = rig();
	const { audio } = await playingStream(r);
	run(r, audio, 1000);
	audio.externalPause();
	await settle();
	// Shorter than the checker's sleep gap, so only the resume itself restarts the stuck clock.
	r.f.tick(1500);
	audio.externalPlay();
	await settle();
	// The device takes about 2 s to start: the element's clock stands still.
	for (let i = 0; i < 40; i++) r.f.tick(50);
	assert.deepEqual(errors(r), []);
});

test("TST-1: a headset or lock-screen resume after a long pause is not a stuck stream", async () => {
	const r = rig();
	const { audio } = await playingStream(r);
	run(r, audio, 1000);
	audio.externalPause();
	await settle();
	r.f.tick(10_000);
	audio.externalPlay();
	await settle();
	r.f.tick(60);
	assert.deepEqual(errors(r), []);
});

test("SNK-1: an underrun longer than 3 s, then an append, then a tick before the element moves: no error", async () => {
	const r = rig();
	const { sink, audio } = await playingStream(r, 2);
	run(r, audio, 2000);
	// The play head waits at the end of the data while the next clip is fetched.
	audio.fire("waiting");
	r.f.tick(4000);
	await sink.append({ id: "c2", bytes: mp3(3), format: "mp3" });
	r.f.tick(50);
	assert.deepEqual(errors(r), []);
});

test("SNK-1: a clock that really stands still with sound buffered ahead still fails", async () => {
	const r = rig();
	const { audio } = await playingStream(r);
	run(r, audio, 500);
	r.f.tick(3200);
	assert.deepEqual(errors(r), ["error:failed:The audio stream stopped moving."]);
});

test("H1: a 10 s sleep of the page with the clock unmoved is not a stuck stream at wake-up", async () => {
	const r = rig();
	const { audio } = await playingStream(r);
	run(r, audio, 500);
	r.f.sleep(10_000);
	r.f.tick(0);
	assert.deepEqual(errors(r), []);
	run(r, audio, 1000);
	assert.deepEqual(errors(r), []);
});

test("H1: a real stall after the wake-up still fails", async () => {
	const r = rig();
	const { audio } = await playingStream(r);
	run(r, audio, 500);
	r.f.sleep(10_000);
	r.f.tick(0);
	assert.deepEqual(errors(r), []);
	r.f.tick(3200);
	assert.deepEqual(errors(r), ["error:failed:The audio stream stopped moving."]);
});

test("H1: a hidden page that ticks once a second still detects a stall", async () => {
	const r = rig();
	const { audio } = await playingStream(r);
	run(r, audio, 500);
	for (let i = 0; i < 5; i++) {
		r.f.sleep(1000);
		r.f.tick(0);
	}
	assert.deepEqual(errors(r), ["error:failed:The audio stream stopped moving."]);
});

test("H1: evicted sound seen only after a sleep is measured from the wake-up", async () => {
	const r = rig();
	const { audio } = await playingStream(r, 2);
	const sb = r.f.mediaSources[0].sb;
	assert.ok(sb);
	run(r, audio, 500);
	sb.evict(0, 1.5);
	audio.currentTime = 1.0;
	r.f.tick(50);
	r.f.sleep(10_000);
	r.f.tick(0);
	assert.deepEqual(errors(r), []);
	r.f.tick(1100);
	assert.deepEqual(errors(r), ["error:failed:The audio stream lost its buffered sound."]);
});

test("SNK-2: sound evicted ahead of the play head is reported, not waited for for ever", async () => {
	const r = rig();
	const { sink, audio } = await playingStream(r, 2);
	await sink.append({ id: "c2", bytes: mp3(3), format: "mp3" });
	const sb = r.f.mediaSources[0].sb;
	assert.ok(sb);
	const end = sb.ranges[0][1];
	// The platform drops the tail of the queued clip.
	sb.evict(3, end + 1);
	audio.currentTime = 2.9;
	audio.fire("waiting");
	r.f.tick(1100);
	assert.deepEqual(errors(r), ["error:failed:The audio stream lost its buffered sound."]);
});

test("H1: waiting short of a hole when the page sleeps: the hole is timed from the wake-up", async () => {
	const r = rig();
	const { audio } = await playingStream(r, 20);
	const sb = r.f.mediaSources[0].sb;
	assert.ok(sb);
	run(r, audio, 500);
	// The platform drops the sound ahead; the element waits at the edge of what is left.
	sb.evict(3, 21);
	audio.playTo(2.9);
	audio.fire("waiting");
	r.f.tick(50);
	r.f.sleep(10_000);
	r.f.tick(0);
	assert.deepEqual(errors(r), [], "not at the wake-up");
	r.f.tick(1100);
	assert.deepEqual(errors(r), ["error:failed:The audio stream lost its buffered sound."]);
});

test("SNK-2: waiting at the end of the last clip (more to come) is not an eviction", async () => {
	const r = rig();
	const { audio } = await playingStream(r, 2);
	audio.currentTime = 2.0;
	audio.fire("waiting");
	r.f.tick(2000);
	assert.deepEqual(errors(r), []);
	assert.deepEqual(r.log.filter((l) => l.startsWith("end:")), ["end:c1"]);
});

const ends = (r: Rig): string[] => r.log.filter((l) => l.startsWith("end:"));

test("SNK-4: waiting short of the last clip's end flushes the tail; the clip ends on ended, not before", async () => {
	const r = rig();
	const { audio } = await playingStream(r, 2);
	const ms = r.f.mediaSources[0];
	const end = ms.sb?.ranges[0][1] ?? 0;
	// The element stalls about 0.09 s short of the buffered end.
	audio.currentTime = end - 0.09;
	audio.fire("waiting");
	assert.equal(ms.eosCalls, 1, "endOfStream lets the last frames play");
	assert.equal(ms.readyState, "ended");
	r.f.tick(200);
	assert.deepEqual(ends(r), [], "the tail is still playing");
	audio.currentTime = end;
	audio.finish();
	assert.deepEqual(ends(r), ["end:c1"]);
	assert.deepEqual(errors(r), []);
});

test("SNK-4: an append after the flush reopens the stream and play goes on", async () => {
	const r = rig();
	const { sink, audio } = await playingStream(r, 2);
	const ms = r.f.mediaSources[0];
	const end = ms.sb?.ranges[0][1] ?? 0;
	audio.currentTime = end - 0.09;
	audio.fire("waiting");
	assert.equal(ms.readyState, "ended");
	const d = await sink.append({ id: "c2", bytes: mp3(1), format: "mp3" });
	assert.ok(d > 0.9);
	assert.equal(ms.readyState, "open");
	assert.ok(Math.abs((ms.sb?.ranges[0][1] ?? 0) - (end + d)) < 0.01, "one continuous range");
	audio.currentTime = end + 0.02;
	r.f.tick(50);
	assert.deepEqual(ends(r), ["end:c1"]);
	// The next run after a reset still starts (abort is skipped on an ended source).
	audio.currentTime = end + d - 0.09;
	audio.fire("waiting");
	assert.equal(ms.readyState, "ended");
	sink.reset();
	await sink.append({ id: "n1", bytes: mp3(1), format: "mp3" });
	assert.equal(sink.position()?.clipId, "n1");
	assert.deepEqual(errors(r), []);
});

test("SNK-4: after the element ended, the next clip plays from its own start, not from 0", async () => {
	const r = rig();
	const { sink, audio } = await playingStream(r, 2);
	const end = r.f.mediaSources[0].sb?.ranges[0][1] ?? 0;
	audio.playTo(end - 0.09);
	audio.fire("waiting");
	audio.playTo(end);
	audio.finish();
	// Play pressed while nothing new is buffered: the element is not restarted (it would replay from 0).
	const plays = audio.plays;
	await sink.play();
	assert.equal(audio.plays, plays);
	// The fake element, like a browser, seeks to 0 if play() finds it ended.
	await sink.append({ id: "c2", bytes: mp3(1), format: "mp3" });
	await settle();
	assert.ok(Math.abs(audio.currentTime - end) < 0.001, String(audio.currentTime));
	assert.equal(audio.paused, false);
	assert.equal(sink.position()?.clipId, "c2");
});

test("SNK-4: with no ended event, the last clip still ends after a second", async () => {
	const r = rig();
	const { audio } = await playingStream(r, 2);
	const end = r.f.mediaSources[0].sb?.ranges[0][1] ?? 0;
	audio.currentTime = end - 0.09;
	audio.fire("waiting");
	r.f.tick(900);
	assert.deepEqual(ends(r), []);
	r.f.tick(200);
	assert.deepEqual(ends(r), ["end:c1"]);
});

test("stream: bytes that are not MP3 are refused with a DecodeError, and the stream does not fail", async () => {
	const r = rig();
	const { sink } = await playingStream(r, 2);
	const e = await sink.append({ id: "bad", bytes: new ArrayBuffer(4000), format: "mp3" }).then(() => null, (x: unknown) => x as Error);
	assert.ok(e);
	assert.equal(e.name, "DecodeError");
	assert.deepEqual(errors(r), []);
});

test("RL-5: a valid MP3 that buffers nothing is a stream failure, not a bad clip", async () => {
	const r = rig();
	const { sink } = await playingStream(r, 2);
	const sb = r.f.mediaSources[0].sb;
	assert.ok(sb);
	const orig = sb.appendBuffer.bind(sb);
	sb.appendBuffer = (bytes: ArrayBuffer): void => {
		const kept = sb.ranges.map((x): [number, number] => [x[0], x[1]]);
		orig(bytes);
		sb.ranges = kept;
	};
	const e = await sink.append({ id: "c2", bytes: mp3(1), format: "mp3" }).then(() => null, (x: unknown) => x as Error);
	assert.ok(e);
	assert.notEqual(e.name, "DecodeError");
});

test("stream: reset starts a fresh run past the old data and seeks there", async () => {
	const r = rig();
	const { sink, audio } = await playingStream(r, 2);
	sink.reset();
	assert.equal(sink.position(), null);
	await sink.append({ id: "n1", bytes: mp3(1), format: "mp3" });
	assert.ok(audio.currentTime >= 4 - 0.1, String(audio.currentTime));
	assert.equal(sink.position()?.clipId, "n1");
});

test("stream: trimBefore removes the data of earlier clips", async () => {
	const r = rig();
	const { sink } = await playingStream(r, 3);
	await sink.append({ id: "c2", bytes: mp3(3), format: "mp3" });
	sink.trimBefore("c2");
	await settle();
	const sb = r.f.mediaSources[0].sb;
	assert.ok(sb && sb.ranges[0][0] >= 1.9, JSON.stringify(sb?.ranges));
});

test("swap: clips play one after the other; each end is sent; URLs are revoked on reset", async () => {
	const r = rig();
	const sink = new SwapSink(r.f.win, r.events, MAC);
	const wav = (s: number): ArrayBuffer => pcmToWav(new ArrayBuffer(Math.round(s * 8000) * 2), 8000);
	assert.ok(Math.abs((await sink.append({ id: "a", bytes: wav(1), format: "wav" })) - 1) < 0.01);
	await sink.append({ id: "b", bytes: wav(1), format: "wav" });
	await sink.play();
	await settle();
	const audio = r.f.audios[0];
	assert.equal(sink.position()?.clipId, "a");
	audio.finish();
	await settle();
	assert.deepEqual(r.log.filter((l) => l.startsWith("end:")), ["end:a"]);
	assert.ok(!r.log.includes("extPause"), "the natural end is not an outside pause");
	assert.equal(sink.position()?.clipId, "b");
	sink.reset();
	assert.ok(r.f.urls.revoked.length >= 2);
	const e = await sink.append({ id: "x", bytes: new ArrayBuffer(10), format: "wav" }).then(() => null, (x: unknown) => x as Error);
	assert.equal(e?.name, "DecodeError");
});

test("F2-TST-4: after a reset the stream is muted until the new run's seek lands, then it sounds again", async () => {
	const r = rig();
	const { sink, audio } = await playingStream(r, 2);
	sink.reset();
	assert.equal(audio.muted, true, "the old run's sound is silenced");
	const seeks = audio.seeks;
	await sink.append({ id: "n1", bytes: mp3(1), format: "mp3" });
	await settle();
	const sb = r.f.mediaSources[0].sb;
	assert.ok(sb);
	assert.ok(audio.seeks > seeks, "the element seeks to the new run");
	assert.ok(Math.abs(audio.currentTime - sb.ranges[0][0]) < 0.001, `${audio.currentTime} ${JSON.stringify(sb.ranges)}`);
	assert.equal(audio.muted, false);
	assert.deepEqual(errors(r), []);
});

/** Run `during` once, right after the next appendBuffer starts, while the source buffer is updating. */
function duringNextAppend(r: Rig, during: () => void): void {
	const sb = r.f.mediaSources[0].sb;
	assert.ok(sb);
	const orig = sb.appendBuffer.bind(sb);
	sb.appendBuffer = (bytes: ArrayBuffer): void => {
		orig(bytes);
		sb.appendBuffer = orig;
		assert.ok(sb.updating);
		during();
	};
}

// A buffer operation outside the queue can leave an append waiting for ever: fail, do not hang.
test("F2-TST-5: trimBefore and reset while an append is still updating wait their turn", { timeout: 5000 }, async () => {
	const r = rig();
	const { sink } = await playingStream(r, 3);
	await sink.append({ id: "c2", bytes: mp3(3), format: "mp3" });
	duringNextAppend(r, () => sink.trimBefore("c2"));
	await sink.append({ id: "c3", bytes: mp3(3), format: "mp3" });
	await settle();
	const sb = r.f.mediaSources[0].sb;
	assert.ok(sb && sb.ranges[0][0] >= 1.9, JSON.stringify(sb?.ranges));
	duringNextAppend(r, () => sink.reset());
	assert.equal(await sink.append({ id: "c4", bytes: mp3(1), format: "mp3" }).then(() => "kept", () => "dropped"), "dropped");
	await sink.append({ id: "n1", bytes: mp3(1), format: "mp3" });
	await settle();
	assert.equal(sink.position()?.clipId, "n1");
	assert.deepEqual(errors(r), []);
});
