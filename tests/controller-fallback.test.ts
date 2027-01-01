import "./helpers/controller-env";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ReadAloudController, activeReadAloud, fallbackText } from "../tts/controller";
import { defaultFallbackHooks } from "../tts/engines";
import { playSample } from "../tts/sample";
import { clock, fakeDocument } from "./helpers/controller-env";
import {
	FakeEngine, FakeUi, chunkId, flush, keyEvent, makeRig, makeSpines, type Rig,
} from "./helpers/controller-world";
import type { TtsError, TtsErrorKind, VoiceSource } from "../tts/types";

// The fallback from the OpenRouter voice to the system voice (design 5.1 to 5.8, lead rulings F1 to F12, R1).
// The server engine reads with the OpenRouter policy (1000/700): the first chunk after a start is one sentence,
// the next one merges the rest of spine 0. The system engine reads one sentence per chunk (400/0).

/* ── Rig ──────────────────────────────────────────────────────────────── */

const made: ReadAloudController[] = [];

function controller(rig: Rig): ReadAloudController {
	const c = new ReadAloudController(rig.host, rig.deps);
	c.load();
	made.push(c);
	return c;
}

type FbRig = Rig & { c: ReadAloudController; server: FakeEngine; system: FakeEngine };

function fbRig(opts: {
	source?: VoiceSource; mobile?: boolean; os?: "mac" | "ios"; system?: boolean; estimated?: boolean; spines?: number[];
} = {}): FbRig {
	const server = new FakeEngine("server").withHush();
	server.policyValue = { maxChars: 1000, mergeUpTo: 700 };
	if (opts.estimated) server.capsValue = { ...server.capsValue, wordEvents: "estimated" };
	const system = new FakeEngine("system");
	const rig = makeRig({
		engine: server, system: opts.system === false ? undefined : system, mobile: opts.mobile, os: opts.os,
		spines: opts.spines ? makeSpines(opts.spines) : undefined,
	});
	rig.device.data.source = opts.source ?? "openrouter";
	rig.device.data.priceNoticeShown = true;
	// The one-time screen-lock Notice for system voices on phones is not under test here.
	rig.device.writeCache("notice:screen-lock", true);
	return { ...rig, c: controller(rig), server, system };
}

/** Play from the first sentence and let the server voice start. */
function play(r: FbRig): void {
	r.c.userToggle();
	r.server.start();
}

/** The server voice reads the second chunk (the rest of spine 0). */
function toSecondChunk(r: FbRig): void {
	play(r);
	r.server.end();
	r.server.start();
}

const NOTICE_NETWORK = "Can't reach the OpenRouter voice. Reading with the system voice.";
const NOTICE_REFUSED = "OpenRouter refused the request. Reading with the system voice.";
const NOTICE_KEY = "OpenRouter refused the API key. Reading with the system voice.";
const NOTICE_CREDIT = "Your OpenRouter account is out of credit. Reading with the system voice.";
const NOTICE_DAILY = "The free daily limit for this OpenRouter model is used up. Reading with the system voice.";
const NOTICE_BUSY = "OpenRouter is busy. Reading with the system voice.";
const NOTICE_ENGINE = "This device could not play the OpenRouter audio. Reading with the system voice.";

/** Fall back with a network error at bind and let the system voice start. */
function fallBackNetwork(r: FbRig): void {
	play(r);
	r.server.error("network");
	r.system.start();
}

/** Listening time: tick the clock in whole seconds. */
function listen(ms: number): void {
	clock.tick(ms);
}

/** L5: the watchdog waits 9 s plus 10 ms for each character of the chunk the server voice was asked for. */
function stallLimit(r: FbRig): number {
	return 9000 + 10 * r.server.last.req.chunk.text.length;
}

/** Stop and check that nothing of the fallback is left: no timer, no open probe. */
function stopClean(r: FbRig): void {
	r.c.userStop();
	assert.equal(r.c.snapshot().status, "idle");
	assert.equal(clock.pending, 0, "no timer may outlive the session");
	assert.equal(r.fb.openProbes, 0, "no probe may be left uncancelled");
}

const cleanups: Array<() => void> = [];

function t(name: string, fn: () => void | Promise<void>): void {
	test(name, async () => {
		clock.install();
		fakeDocument.reset();
		try {
			await fn();
		} finally {
			for (const c of made.splice(0)) c.unload();
			for (const undo of cleanups.splice(0).reverse()) undo();
			clock.uninstall();
			fakeDocument.reset();
		}
	});
}

/* ── The switch ───────────────────────────────────────────────────────── */

describe("fallback: the switch", () => {
	t("F1 a network error at bind: the system voice reads that sentence from its start; one Notice at its start", () => {
		const r = fbRig();
		r.c.userToggle();
		const stops = r.server.stops;
		r.server.error("network");
		assert.equal(r.server.stops, stops + 1, "the server voice is stopped once");
		assert.equal(r.system.speaks.length, 1);
		assert.equal(r.system.last.req.chunk.id, chunkId(0, 0, "a"));
		assert.equal(r.system.last.req.fromChar, 0);
		assert.deepEqual(r.notes, [], "no Notice before the system voice starts");
		const snap = r.c.snapshot();
		assert.equal(snap.engine, "system");
		assert.equal(snap.fallback, true);
		assert.equal(snap.fallbackPending, false);
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK]);
		assert.equal(r.c.snapshot().status, "playing");
		stopClean(r);
	});

	t("F2 a failure mid-clip with exact words: the system voice starts at the sentence of the last word", () => {
		const r = fbRig();
		toSecondChunk(r);
		// The second chunk: "X00b…" at 0, "X01a…" at 21. The last word heard is at 25, in "X01a…".
		r.server.word(25, 29);
		r.server.error("network");
		assert.equal(r.system.last.req.chunk.id, chunkId(0, 1, "a"));
		assert.equal(r.system.last.req.fromChar, 0);
		stopClean(r);
	});

	t("F2 with estimated words near a sentence start: the system voice starts at the sentence before", () => {
		const r = fbRig({ estimated: true });
		toSecondChunk(r);
		r.server.word(30, 34);
		r.server.error("network");
		assert.equal(r.system.last.req.chunk.id, chunkId(0, 0, "b"));
		stopClean(r);
	});

	t("F2 with estimated words well inside a sentence: that sentence", () => {
		const r = fbRig({ estimated: true });
		toSecondChunk(r);
		r.server.word(42 + 15, 42 + 19);
		r.server.error("network");
		assert.equal(r.system.last.req.chunk.id, chunkId(0, 1, "b"));
		stopClean(r);
	});

	t("case A: a resume inside a sentence that then fails at bind: the system voice starts at that sentence", () => {
		const r = fbRig();
		toSecondChunk(r);
		r.server.word(25, 29);
		r.c.userToggle();
		r.c.userToggle();
		assert.equal(r.server.last.req.fromChar, 25);
		r.server.error("timeout");
		assert.equal(r.system.last.req.chunk.id, chunkId(0, 1, "a"));
		assert.equal(r.system.last.req.fromChar, 0);
		stopClean(r);
	});

	t("F3 not-allowed and setup do not fall back: today's Notice and setup modal", async () => {
		const r = fbRig();
		play(r);
		r.server.error("not-allowed");
		assert.deepEqual(r.notes, ["Read aloud paused. Press P to try again."]);
		assert.equal(r.system.speaks.length, 0);
		assert.equal(r.c.snapshot().fallback, false);
		r.c.userToggle();
		r.server.error("setup", "Add an OpenRouter API key in Read aloud settings to use this voice.");
		await flush();
		assert.equal(r.system.speaks.length, 0);
		assert.equal(r.setups.length, 1);
		assert.equal(r.c.snapshot().status, "idle");
	});

	t("S18 two failures close together: the old engine's late callbacks are dropped; one Notice", () => {
		const r = fbRig();
		play(r);
		const old = r.server.token;
		r.server.error("network");
		r.server.error("network", "", old);
		r.server.start(old);
		r.server.end(old);
		assert.equal(r.system.speaks.length, 1);
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK]);
		stopClean(r);
	});

	t("S13 a hidden window on a computer: the system voice reads on", () => {
		const r = fbRig();
		play(r);
		fakeDocument.hidden = true;
		fakeDocument.dispatch("visibilitychange");
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.equal(r.c.snapshot().status, "playing");
		stopClean(r);
	});
});

/* ── Sources that never fall back ─────────────────────────────────────── */

describe("fallback: other sources", () => {
	for (const source of ["local", "system"] as const) {
		t(`F4 a ${source} session with the same failures never falls back and never calls a hook`, () => {
			const r = fbRig({ source });
			if (source === "system") r.engineRef.current = r.engine = new FakeEngine("system");
			const engine = r.engineRef.current as FakeEngine;
			r.fb.calls.length = 0;
			r.c.userToggle();
			engine.start();
			const resolves = r.resolves.count;
			engine.end();
			engine.start();
			assert.equal(r.resolves.count, resolves, "no engine lookup per chunk");
			engine.stall(true);
			listen(60_000);
			assert.equal(r.c.snapshot().fallback, false, "no watchdog");
			engine.error("network");
			assert.equal(r.c.snapshot().status, "paused");
			assert.equal(r.notes.length, 1);
			assert.notEqual(r.notes[0], NOTICE_NETWORK);
			r.c.userToggle();
			engine.error("rate");
			r.c.userToggle();
			engine.error("auth");
			assert.equal(r.system.speaks.length, 0, "the fallback system engine never speaks");
			assert.equal(r.fb.probes.length, 0);
			assert.deepEqual(r.fb.calls, [], "no fallback hook is called");
			stopClean(r);
		});
	}

	t("F4 local: the same errors give today's paused texts", () => {
		const r = fbRig({ source: "local" });
		play(r);
		r.server.error("network");
		assert.deepEqual(r.notes, [
			"Read aloud paused. Can't reach the voice server at localhost:8880. Check that it is running and that the address is right.",
		]);
		assert.equal(r.c.snapshot().engine, "server");
	});

	t("an openrouter session that never fails: reads, pauses, skips and stops as before, with no probe or system speech", () => {
		const r = fbRig();
		r.host.settingsValue.skipSeconds = 1;
		play(r);
		r.server.stall(true);
		listen(5000);
		r.server.stall(false);
		listen(10_000);
		r.server.end();
		r.server.start();
		r.c.userToggle();
		r.c.userToggle();
		r.server.start();
		r.c.userSkip(1);
		listen(350);
		r.server.start();
		assert.equal(r.system.speaks.length, 0);
		assert.equal(r.fb.probes.length, 0);
		assert.deepEqual(r.notes, []);
		assert.equal(r.c.snapshot().fallback, false);
		assert.equal(r.c.snapshot().engine, "server");
		stopClean(r);
	});

	t("F22 no system engine: the OpenRouter paused text for each kind, as today", () => {
		const expected: Array<[Parameters<FakeEngine["error"]>[0], string]> = [
			["network", "Read aloud paused. Can't reach OpenRouter. Check your internet connection."],
			["credit", "Read aloud paused. Your OpenRouter account is out of credit."],
			["timeout", "Read aloud paused. The voice server took too long to answer. Press P to try again."],
			["rate", "Read aloud paused. The voice server is busy. Press P to try again."],
		];
		for (const [kind, text] of expected) {
			const r = fbRig({ system: false });
			play(r);
			r.server.error(kind);
			assert.deepEqual(r.notes, [text], kind);
			assert.equal(r.c.snapshot().fallback, false);
			r.c.userStop();
			for (const c of made.splice(0)) c.unload();
		}
	});
});

/* ── Offline ──────────────────────────────────────────────────────────── */

describe("fallback: offline", () => {
	t("F5 S1 offline at play start: the system voice reads inside the tap, no server request; a probe only after online", async () => {
		const r = fbRig();
		r.fb.onlineValue = false;
		r.c.userToggle();
		assert.equal(r.server.speaks.length, 0, "no request");
		assert.equal(r.system.speaks.length, 1, "inside the gesture");
		assert.equal(r.system.last.req.chunk.id, chunkId(0, 0, "a"));
		assert.equal(r.system.last.req.fromChar, 0);
		assert.equal(r.fb.unlocks, 0, "the real utterance is the unlock");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK]);
		listen(120_000);
		assert.equal(r.fb.probes.length, 0, "no probe while offline");
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 1);
		r.fb.lastProbe.resolve("down");
		await flush();
		for (let i = 0; i < 5; i++) {
			listen(1000);
			r.fb.goOnline();
		}
		assert.equal(r.fb.probes.length, 1, "at most one probe per 15 s");
		listen(11_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 2);
		stopClean(r);
	});

	t("F6 S2 S24 offline at a later chunk: a fetched chunk plays on the server voice, the next one without audio on the system voice", async () => {
		const r = fbRig();
		play(r);
		const next = r.server.prefetched[r.server.prefetched.length - 1][0];
		r.server.audio.add(next.id);
		r.fb.onlineValue = false;
		r.server.end();
		assert.equal(r.server.last.req.chunk.id, next.id, "the fetched chunk plays");
		r.server.start();
		const speaks = r.server.speaks.length;
		r.server.end();
		await flush();
		assert.equal(r.server.speaks.length, speaks, "no request for the chunk without audio");
		assert.equal(r.c.snapshot().engine, "system");
		assert.equal(r.system.last.req.chunk.id, chunkId(1, 0, "a"));
		stopClean(r);
	});

	t("offline during a probe: it ends down and the wait doubles", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		assert.equal(r.fb.probes.length, 1);
		r.fb.onlineValue = false;
		r.fb.lastProbe.resolve("down");
		await flush();
		r.fb.onlineValue = true;
		listen(119_000);
		assert.equal(r.fb.probes.length, 1);
		listen(1000);
		assert.equal(r.fb.probes.length, 2);
		stopClean(r);
	});
});

/* ── The watchdog ─────────────────────────────────────────────────────── */

describe("fallback: the stall watchdog", () => {
	t("F7 S3 a stall: nothing for 9,199 ms, then the system voice", () => {
		const r = fbRig();
		r.c.userToggle();
		assert.equal(r.server.last.req.chunk.text.length, 20);
		r.server.stall(true);
		listen(stallLimit(r) - 1);
		assert.equal(r.system.speaks.length, 0);
		listen(1);
		assert.equal(r.system.speaks.length, 1);
		assert.equal(r.c.snapshot().fallback, true);
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK]);
		stopClean(r);
	});

	t("F7 the stall ends, or the listener pauses, before 9 s: no fallback", () => {
		const r = fbRig();
		r.c.userToggle();
		r.server.stall(true);
		listen(5000);
		r.server.stall(false);
		listen(20_000);
		assert.equal(r.system.speaks.length, 0);
		r.server.start();
		r.server.stall(true);
		listen(5000);
		r.c.userToggle();
		listen(20_000);
		assert.equal(r.system.speaks.length, 0);
		assert.equal(r.c.snapshot().fallback, false);
		stopClean(r);
	});

	t("a word or a start clears the watchdog", () => {
		const r = fbRig();
		play(r);
		r.server.stall(true);
		listen(5000);
		r.server.word(5, 9);
		listen(20_000);
		r.server.stall(true);
		listen(5000);
		r.server.start();
		listen(20_000);
		assert.equal(r.system.speaks.length, 0);
		stopClean(r);
	});

	t("TEST-U13 B10 worst silence: a skip on a dead link that still says online, the system voice within 9.55 s of the press", () => {
		const r = fbRig();
		r.host.settingsValue.skipSeconds = 3;
		toSecondChunk(r);
		r.server.word(0, 4);
		const speaks = r.server.speaks.length;
		r.c.userSkip(1);
		listen(350);
		assert.equal(r.server.speaks.length, speaks + 1, "the skip window of 350 ms comes first");
		// The link is dead but online: the server engine waits and never answers.
		r.server.stall(true);
		assert.equal(r.server.last.req.chunk.text.length, 20);
		listen(stallLimit(r) - 1);
		assert.equal(r.system.speaks.length, 0);
		listen(1);
		assert.equal(r.system.speaks.length, 1, "9,550 ms after the press the system voice is asked to speak");
		assert.equal(r.c.snapshot().fallback, true);
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK]);
		stopClean(r);
	});

	t("the watchdog is not armed while the system voice reads a fallback", () => {
		const r = fbRig();
		fallBackNetwork(r);
		r.system.stall(true);
		listen(30_000);
		assert.equal(r.system.speaks.length, 1);
		stopClean(r);
	});
});

/* ── Causes ───────────────────────────────────────────────────────────── */

describe("fallback: causes", () => {
	const refusedNotice = { auth: NOTICE_KEY, blocked: NOTICE_REFUSED, request: NOTICE_REFUSED, credit: NOTICE_CREDIT, capability: NOTICE_REFUSED };
	for (const kind of ["auth", "blocked", "request", "credit", "capability"] as const) {
		t(`F9 S5 S19 ${kind}: the refused Notice and no probe in 10 minutes`, () => {
			const r = fbRig();
			play(r);
			r.server.error(kind);
			r.system.start();
			assert.deepEqual(r.notes, [refusedNotice[kind]]);
			r.fb.goOnline();
			for (let i = 0; i < 20; i++) {
				listen(29_000);
				r.system.end();
				r.system.start();
			}
			assert.equal(r.fb.probes.length, 0);
			assert.equal(r.c.snapshot().engine, "system");
			stopClean(r);
		});
	}

	t("F4 a daily free limit: refused, no return this session", () => {
		const r = fbRig();
		play(r);
		r.server.fail({ kind: "rate", message: "The free daily limit for this voice model is used up.", status: 429, daily: true });
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_DAILY]);
		listen(600_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 0);
		stopClean(r);
	});

	t("F10 a per-minute rate limit holds 60 s: no probe at 30 s, one at 60 s; a new session tries the server first", async () => {
		const r = fbRig();
		play(r);
		r.server.fail({ kind: "rate", message: "", status: 429 });
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_BUSY]);
		listen(30_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 0, "held");
		listen(30_000);
		assert.equal(r.fb.probes.length, 1);
		r.fb.lastProbe.resolve("down");
		await flush();
		r.c.userStop();
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server", "no hold across sessions");
		assert.equal(r.server.last.req.chunk.id, chunkId(0, 0, "a"));
		stopClean(r);
	});

	t("F27 S26 a clip that does not play (engine): the network Notice, the system voice, no probe in 10 minutes", () => {
		const r = fbRig();
		play(r);
		r.server.error("engine", "The clip could not be played.");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_ENGINE]);
		listen(600_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 0);
		stopClean(r);
	});

	for (const kind of ["server", "routing", "timeout"] as const) {
		t(`F5 ${kind}: cause network, with a probe`, () => {
			const r = fbRig();
			play(r);
			r.server.error(kind);
			r.system.start();
			assert.deepEqual(r.notes, [NOTICE_NETWORK]);
			listen(60_000);
			assert.equal(r.fb.probes.length, 1);
			stopClean(r);
		});
	}
});

/* ── Probe and return ─────────────────────────────────────────────────── */

describe("fallback: probe and return", () => {
	t("F11 probe cadence: 60 s of listening, then 120 s and 240 s after each down; none while paused; one in flight", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(59_000);
		assert.equal(r.fb.probes.length, 0);
		listen(1000);
		assert.equal(r.fb.probes.length, 1);
		r.fb.goOnline();
		listen(30_000);
		assert.equal(r.fb.probes.length, 1, "one in flight");
		r.fb.lastProbe.resolve("down");
		await flush();
		listen(119_000);
		assert.equal(r.fb.probes.length, 1);
		listen(1000);
		assert.equal(r.fb.probes.length, 2);
		r.fb.lastProbe.resolve("down");
		await flush();
		listen(239_000);
		assert.equal(r.fb.probes.length, 2);
		r.c.userToggle();
		listen(600_000);
		assert.equal(r.fb.probes.length, 2, "no probe while paused");
		stopClean(r);
	});

	t("F12 S4 a good probe returns at the chunk end: the server voice from the next sentence, no Notice", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		assert.equal(r.c.snapshot().fallback, true, "the system sentence ends first");
		const speaks = r.server.speaks.length;
		r.system.end();
		assert.equal(r.server.speaks.length, speaks + 1);
		assert.equal(r.server.last.req.chunk.id.startsWith("0:b0:21:"), true, "the next sentence");
		assert.equal(r.server.last.req.fromChar, 0);
		const snap = r.c.snapshot();
		assert.equal(snap.engine, "server");
		assert.equal(snap.fallback, false);
		r.server.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK], "no Notice on a return");
		stopClean(r);
	});

	t("a return at the end of a spine item goes on with the server voice in the next one", async () => {
		const r = fbRig({ spines: [4, 1, 1] });
		play(r);
		r.server.end();
		r.server.start();
		r.server.end();
		await flush();
		r.server.start();
		// Spine 1 has one block: fall back there and return at its end.
		r.server.word(21, 25);
		r.server.error("network");
		// Spine 1 is not mounted: its plan for the system voice loads first.
		await flush();
		assert.equal(r.system.last.req.chunk.id, chunkId(1, 0, "b"));
		r.system.start();
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		await flush();
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.server.last.req.chunk.spine, 2);
		assert.equal(r.c.snapshot().fallback, false);
		stopClean(r);
	});

	t("F13 S6 a good probe while paused: P returns to the server voice at the pause word", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		r.system.word(10, 14);
		r.c.userToggle();
		assert.equal(r.c.snapshot().status, "paused");
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.c.snapshot().fallback, false);
		assert.equal(r.server.last.req.chunk.id, chunkId(0, 0, "a"));
		assert.equal(r.server.last.req.fromChar, 10);
		stopClean(r);
	});

	t("F13 a resume during a fallback without a good probe: the system voice, both engines primed, and a probe", () => {
		const r = fbRig();
		fallBackNetwork(r);
		r.system.word(10, 14);
		r.c.userToggle();
		listen(20_000);
		const sys = r.system.primes;
		const srv = r.server.primes;
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "system");
		assert.equal(r.system.last.req.fromChar, 10);
		assert.equal(r.system.primes, sys + 1);
		assert.equal(r.server.primes, srv + 1, "the server voice is primed for a return outside a gesture");
		assert.equal(r.fb.probes.length, 1);
		stopClean(r);
	});

	t("F15 three counted returns, then a network failure: no more probes, no second Notice", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		for (let i = 0; i < 3; i++) {
			listen(600_000);
			r.fb.lastProbe.resolve("ok");
			await flush();
			r.system.end();
			assert.equal(r.c.snapshot().engine, "server", `return ${i + 1}`);
			r.server.error("network");
			r.system.start();
		}
		assert.equal(r.fb.probes.length, 3);
		listen(3_600_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 3);
		assert.deepEqual(r.notes, [NOTICE_NETWORK]);
		stopClean(r);
	});

	t("F16 a failed return doubles the wait: the next probe 120 s later", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		r.server.error("network");
		r.system.start();
		listen(119_000);
		assert.equal(r.fb.probes.length, 1);
		listen(1000);
		assert.equal(r.fb.probes.length, 2);
		stopClean(r);
	});

	t("F28 S20 rate returns are not counted: four 429 episodes each return after their hold (60, 120, 240, 480 s)", async () => {
		const r = fbRig();
		play(r);
		const holds = [60_000, 120_000, 240_000, 480_000];
		for (const hold of holds) {
			r.server.fail({ kind: "rate", message: "", status: 429 });
			r.system.start();
			const probes = r.fb.probes.length;
			listen(hold - 1000);
			r.fb.goOnline();
			assert.equal(r.fb.probes.length, probes, `held ${hold} ms`);
			listen(1000);
			assert.equal(r.fb.probes.length, probes + 1, `probe after ${hold} ms`);
			r.fb.lastProbe.resolve("ok");
			await flush();
			r.system.end();
			assert.equal(r.c.snapshot().engine, "server");
			r.server.start();
		}
		assert.deepEqual(r.notes, [NOTICE_BUSY]);
		stopClean(r);
	});

	t("F17 S9 a probe result after stop is ignored and the probe is cancelled", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		const probe = r.fb.lastProbe;
		stopClean(r);
		assert.equal(probe.cancelled, true);
		probe.resolve("ok");
		await flush();
		assert.equal(r.c.snapshot().status, "idle");
		assert.equal(r.server.speaks.length, 1);
	});

	for (const reason of ["view-closed", "book-closed", "unload"] as const) {
		t(`F17 S9 detach (${reason}) cancels the probe and leaves no timer`, async () => {
			const r = fbRig();
			fallBackNetwork(r);
			r.server.stall(true);
			listen(60_000);
			const probe = r.fb.lastProbe;
			r.c.detach(reason);
			assert.equal(probe.cancelled, true);
			assert.equal(clock.pending, 0);
			assert.equal(activeReadAloud(), null);
			await flush();
			assert.equal(r.system.speaks.length, 1);
		});
	}

	t("S17 sleep and wake: a long gap counts as one minute at most; the online event probes", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		r.fb.lastProbe.resolve("down");
		await flush();
		// 120 s to the next probe; a sleep of an hour counts as 60 s.
		clock.sleep(3_600_000);
		listen(1000);
		assert.equal(r.fb.probes.length, 1, "the gap counts as one minute at most");
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 2);
		stopClean(r);
	});
});

/* ── Lifecycle during a fallback ──────────────────────────────────────── */

describe("fallback: lifecycle", () => {
	t("pause: the system voice stops; tick and watchdog stop; a probe in flight is kept and may set the return", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		const probe = r.fb.lastProbe;
		r.c.userToggle();
		assert.equal(r.c.snapshot().status, "paused");
		assert.equal(probe.cancelled, false);
		probe.resolve("ok");
		await flush();
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server");
		stopClean(r);
	});

	t("F14 S7 skip and click during a fallback stay on the system voice", () => {
		const r = fbRig();
		r.host.settingsValue.skipSeconds = 1;
		fallBackNetwork(r);
		r.c.userSkip(1);
		listen(350);
		assert.equal(r.c.snapshot().engine, "system");
		assert.equal(r.system.speaks.length, 2);
		r.host.page = 2;
		r.c.userReadFromHere();
		assert.equal(r.c.snapshot().engine, "system");
		assert.equal(r.system.last.req.chunk.id, chunkId(0, 2, "a"));
		stopClean(r);
	});

	t("F14 with a good probe, a skip and a click return to the server voice first", async () => {
		const r = fbRig();
		r.host.settingsValue.skipSeconds = 1;
		fallBackNetwork(r);
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.c.userSkip(1);
		listen(350);
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.c.snapshot().fallback, false);
		stopClean(r);
	});

	/** Where two skip presses from the first word of the second chunk land on the server voice. */
	function skipTargetOnServer(): string {
		const r = fbRig();
		r.host.settingsValue.skipSeconds = 2;
		toSecondChunk(r);
		r.server.word(0, 4);
		r.c.userSkip(1);
		r.c.userSkip(1);
		listen(350);
		const id = r.server.last.req.chunk.id;
		r.c.userStop();
		return id;
	}

	t("F14 S21 skip presses made 100 ms before a switch land at their target", () => {
		const target = skipTargetOnServer();
		assert.notEqual(target, chunkId(0, 1, "a"), "the target is not where the failure is");
		const r = fbRig();
		r.host.settingsValue.skipSeconds = 2;
		toSecondChunk(r);
		r.server.word(0, 4);
		r.c.userSkip(1);
		r.c.userSkip(1);
		listen(100);
		r.server.fail({ kind: "rate", message: "", status: 429 });
		assert.equal(r.system.last.req.chunk.id, target);
		listen(1000);
		assert.equal(r.system.speaks.length, 1, "the presses are not applied a second time");
		stopClean(r);
	});

	t("F14 skip presses made 100 ms before a return land at their target", async () => {
		// Where three presses of 3 s land on the system voice with no return.
		const control = fbRig();
		control.host.settingsValue.skipSeconds = 3;
		fallBackNetwork(control);
		for (let i = 0; i < 3; i++) control.c.userSkip(1);
		listen(350);
		const target = control.system.last.req.chunk.id;
		control.c.userStop();
		assert.notEqual(target, chunkId(0, 0, "b"), "the target is not the next sentence");

		const r = fbRig();
		r.host.settingsValue.skipSeconds = 3;
		fallBackNetwork(r);
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		for (let i = 0; i < 3; i++) r.c.userSkip(1);
		listen(100);
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.server.last.req.chunk.id, target);
		listen(1000);
		assert.equal(r.server.speaks.length, 2, "the presses are not applied a second time");
		stopClean(r);
	});

	t("speed during a fallback: the system voice restarts at the word; volume and rate follow the engine", () => {
		const r = fbRig();
		fallBackNetwork(r);
		r.system.word(5, 9);
		r.c.userNudgeRate(1);
		listen(250);
		assert.equal(r.system.speaks.length, 2);
		assert.equal(r.system.last.req.fromChar, 5);
		assert.equal(r.system.last.req.rate, 1.1);
		assert.equal(r.c.snapshot().engine, "system");
		stopClean(r);
	});

	t("S14 the rate of each speak is clamped to the engine: iOS system voices at most 2", () => {
		const r = fbRig({ mobile: true });
		r.device.data.rate = 2.5;
		r.system.capsValue = { ...r.system.capsValue, rate: { min: 0.5, max: 2 } };
		play(r);
		assert.equal(r.server.last.req.rate, 2.5);
		r.server.error("network");
		assert.equal(r.system.last.req.rate, 2);
		stopClean(r);
	});

	t("F25 S15 S16 paint and media follow the engine: server, system, server", async () => {
		const r = fbRig({ estimated: true });
		play(r);
		r.server.word(5, 9);
		const serverPaint = r.painter.lastCall;
		assert.ok(serverPaint && serverPaint.kind === "paint" && serverPaint.word === null, "estimated words: the sentence only");
		r.server.error("network");
		r.system.start();
		r.system.word(5, 9);
		const systemPaint = r.painter.lastCall;
		assert.ok(systemPaint && systemPaint.kind === "paint" && systemPaint.word !== null, "system words are exact");
		assert.equal(r.media[r.media.length - 1].engine, "system");
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		r.server.start();
		const engines = r.media.map((m) => m.engine).filter((e, i, a) => e && e !== a[i - 1]);
		assert.deepEqual(engines, ["server", "system", "server"]);
		stopClean(r);
	});

	t("F25 LC-15 an OpenRouter voice change during a fallback does not restart the system sentence", () => {
		const r = fbRig();
		fallBackNetwork(r);
		r.host.settingsValue.openrouterVoices = { en: "af_bella" };
		r.c.settingsChanged();
		listen(1000);
		assert.equal(r.system.speaks.length, 1);
		assert.equal(r.server.speaks.length, 1);
		stopClean(r);
	});

	t("F20 a source change to system clears the fallback: today's restart path", () => {
		const r = fbRig();
		fallBackNetwork(r);
		r.system.word(5, 9);
		r.engineRef.current = r.system;
		r.device.update({ source: "system" });
		const snap = r.c.snapshot();
		assert.equal(snap.fallback, false);
		assert.equal(snap.engine, "system");
		assert.equal(r.system.last.req.fromChar, 5);
		r.system.error("network");
		assert.equal(r.c.snapshot().status, "paused");
		listen(600_000);
		assert.equal(r.fb.probes.length, 0);
		stopClean(r);
	});

	t("F20 a source change to local clears the fallback and the probe", () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		const probe = r.fb.lastProbe;
		const local = new FakeEngine("server").withHush();
		r.engineRef.current = local;
		r.device.update({ source: "local" });
		assert.equal(probe.cancelled, true);
		assert.equal(r.c.snapshot().fallback, false);
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(local.speaks.length, 1);
		local.error("network");
		assert.equal(r.c.snapshot().status, "paused");
		stopClean(r);
	});

	t("F19 S8 M2 a key change resets the fallback and tries the server voice at once; a new cause shows its Notice", () => {
		const r = fbRig();
		play(r);
		r.server.error("auth");
		r.system.start();
		r.fb.config = "key-2";
		r.device.update({ openrouterKeyId: "another-key" });
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.c.snapshot().fallback, false);
		assert.equal(r.server.speaks.length, 2);
		r.server.error("network");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_KEY, NOTICE_NETWORK]);
		listen(60_000);
		assert.equal(r.fb.probes.length, 1, "the refused memory is gone");
		stopClean(r);
	});

	t("F19 LC-14 a corrected secret under the same key id clears noReturn at the next resume", () => {
		const r = fbRig();
		play(r);
		r.server.error("auth");
		r.system.start();
		r.c.userToggle();
		r.fb.config = "key-1-corrected";
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.c.snapshot().fallback, false);
		stopClean(r);
	});

	t("F19 a model change during a fallback tries the server voice at once", () => {
		const r = fbRig();
		fallBackNetwork(r);
		r.fb.config = "key-1-other-model";
		r.host.settingsValue.openrouterModel = "other/model";
		r.c.settingsChanged();
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.c.snapshot().fallback, false);
		stopClean(r);
	});

	t("F19 a changed config found by a tick probe moves a playing fallback to the server voice", () => {
		const r = fbRig();
		fallBackNetwork(r);
		r.fb.config = "key-1-pasted-again";
		listen(60_000);
		assert.equal(r.fb.probes.length, 0, "no probe: the server voice is tried directly");
		assert.equal(r.c.snapshot().engine, "server");
		stopClean(r);
	});

	t("F29 S27 M2 a reload in place during a fallback: a new cause shows its Notice, noReturn and the back-off kept", async () => {
		const r = fbRig();
		play(r);
		r.server.error("auth");
		r.system.start();
		r.system.word(5, 9);
		r.c.suspend();
		assert.equal(clock.pending, 0);
		r.c.resume();
		await flush();
		assert.equal(r.c.snapshot().engine, "server", "the new session tries the server voice");
		r.server.error("network");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_KEY, NOTICE_NETWORK]);
		listen(600_000);
		assert.equal(r.fb.probes.length, 0, "noReturn held");
		stopClean(r);
	});

	t("F29 a reload in place keeps the doubled wait", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		r.fb.lastProbe.resolve("down");
		await flush();
		r.c.suspend();
		r.c.resume();
		await flush();
		r.server.error("network");
		r.system.start();
		listen(119_000);
		assert.equal(r.fb.probes.length, 1, "waitMs 120 s was kept");
		listen(1000);
		assert.equal(r.fb.probes.length, 2);
		stopClean(r);
	});

	t("F26 one online listener per view; only the owner probes", () => {
		const r = fbRig();
		const other = controller(r);
		assert.equal(r.fb.listenerCount, 2);
		fallBackNetwork(r);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 1);
		other.unload();
		assert.equal(r.fb.listenerCount, 1);
		stopClean(r);
	});

	t("S10 a voice sample during a fallback pauses the session and leaves its fallback state alone", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		const env = {
			app: r.host.app, settings: () => r.host.settings(), device: r.device,
			platform: { os: "mac" as const, mobile: false, phone: false },
		};
		// The sample path of the existing sample test: system voices, none under Node.
		r.device.data.source = "system";
		const message = await playSample(env, "A sample.", "en");
		r.device.data.source = "openrouter";
		assert.equal(typeof message, "string");
		assert.equal(r.c.snapshot().status, "paused");
		assert.equal(r.c.snapshot().fallback, true, "the session's fallback waits for P");
		assert.equal(r.system.speaks.length, 1);
		assert.equal(r.server.speaks.length, 1);
		assert.equal(r.fb.probes.length, 0);
		stopClean(r);
	});
});

/* ── System voice failures ────────────────────────────────────────────── */

describe("fallback: the system voice fails", () => {
	t("F21 S12 setup: the OpenRouter paused text, no modal; P tries the server voice", async () => {
		const r = fbRig();
		play(r);
		r.server.error("network");
		r.system.error("setup", "No system voices.");
		await flush();
		assert.deepEqual(r.notes, ["Read aloud paused. Can't reach OpenRouter. Check your internet connection."]);
		assert.equal(r.setups.length, 0);
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.error("network");
		assert.equal(r.c.snapshot().status, "paused", "no system voice this session");
		assert.equal(r.system.speaks.length, 1);
		stopClean(r);
	});

	t("F21 not-allowed: Tap play, and the tap resumes on the system voice", () => {
		const r = fbRig({ mobile: true });
		play(r);
		r.server.error("network");
		r.system.error("not-allowed");
		assert.deepEqual(r.notes, ["Read aloud paused. Tap play to try again."]);
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "system");
		assert.equal(r.system.speaks.length, 2);
		r.system.start();
		assert.deepEqual(r.notes, ["Read aloud paused. Tap play to try again.", NOTICE_NETWORK]);
		stopClean(r);
	});

	t("F21 S25 LC-2 on a phone an engine error asks for a tap; a second one ends the fallback", () => {
		const r = fbRig({ mobile: true });
		play(r);
		r.server.error("network");
		r.system.error("engine", "System speech did not start.");
		assert.deepEqual(r.notes, ["Read aloud paused. Tap play to try again."]);
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "system");
		r.system.error("engine", "System speech did not start.");
		assert.equal(r.notes[1], "Read aloud paused. Can't reach OpenRouter. Check your internet connection.");
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server");
		stopClean(r);
	});

	t("F21 on a phone a system start resets the tries", () => {
		const r = fbRig({ mobile: true });
		play(r);
		r.server.error("network");
		r.system.error("engine");
		r.c.userToggle();
		r.system.start();
		r.system.error("engine");
		assert.equal(r.notes[r.notes.length - 1], "Read aloud paused. Tap play to try again.");
		stopClean(r);
	});

	t("F21 on a computer an engine error acts as setup", () => {
		const r = fbRig();
		play(r);
		r.server.error("timeout");
		r.system.error("engine");
		assert.deepEqual(r.notes, ["Read aloud paused. The voice server took too long to answer. Press P to try again."]);
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server");
		stopClean(r);
	});
});

/* ── Phones ───────────────────────────────────────────────────────────── */

function hide(hidden: boolean): void {
	fakeDocument.hidden = hidden;
	fakeDocument.dispatch("visibilitychange");
}

describe("fallback: phones", () => {
	t("F23 S23 hidden phone, resume while hidden with a working server voice: no switch to the system voice later", () => {
		const r = fbRig({ mobile: true });
		play(r);
		hide(true);
		r.server.error("network");
		let snap = r.c.snapshot();
		assert.equal(snap.status, "paused");
		assert.equal(snap.pauseReason, "external");
		assert.equal(snap.fallback, false);
		assert.equal(snap.fallbackPending, true);
		assert.equal(r.system.speaks.length, 0, "no system speech behind a locked phone");
		// Play on the lock screen: the server voice.
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.error("network");
		assert.equal(r.c.snapshot().fallbackPending, true, "an engine error: pending again");
		r.c.userToggle();
		r.server.start();
		snap = r.c.snapshot();
		assert.equal(snap.fallbackPending, false, "the server start clears it");
		hide(false);
		r.server.end();
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.system.speaks.length, 0);
		stopClean(r);
	});

	t("F23 hidden phone, the server voice fails again: on the shown page P reads with the system voice inside the tap", () => {
		const r = fbRig({ mobile: true });
		play(r);
		hide(true);
		r.server.error("network");
		r.c.userToggle();
		r.server.error("network");
		assert.equal(r.c.snapshot().fallbackPending, true);
		hide(false);
		assert.deepEqual(r.notes, ["Paused while Obsidian was in the background."]);
		const unlocks = r.fb.unlocks;
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "system");
		assert.equal(r.c.snapshot().fallback, true);
		assert.equal(r.system.speaks.length, 1);
		assert.equal(r.fb.unlocks, unlocks, "the real utterance is the unlock");
		r.system.start();
		assert.deepEqual(r.notes, ["Paused while Obsidian was in the background.", NOTICE_NETWORK]);
		stopClean(r);
	});

	t("F30 a phone hidden while the system voice reads: P while hidden parks the fallback and the server voice reads", () => {
		const r = fbRig({ mobile: true });
		fallBackNetwork(r);
		hide(true);
		assert.equal(r.c.snapshot().status, "paused");
		r.c.userToggle();
		const snap = r.c.snapshot();
		assert.equal(snap.engine, "server");
		assert.equal(snap.fallback, false);
		assert.equal(snap.fallbackPending, true);
		stopClean(r);
	});

	t("F24 priming during a fallback: start, resume and read-from-here prime the server voice; no system utterance to prime", () => {
		const r = fbRig({ mobile: true });
		fallBackNetwork(r);
		const speaks = r.system.speaks.length;
		r.c.userToggle();
		const primes = r.server.primes;
		r.c.userToggle();
		assert.equal(r.server.primes, primes + 1);
		r.system.start();
		r.host.page = 2;
		r.c.userReadFromHere();
		assert.equal(r.server.primes, primes + 2);
		assert.equal(r.system.speaks.length, speaks + 2, "only real utterances");
		stopClean(r);
	});
});

/* ── R1: the iPhone unlock ────────────────────────────────────────────── */

describe("fallback: the system voice unlock (R1)", () => {
	t("called once in a play tap for openrouter when the server voice will speak, before prime", () => {
		const r = fbRig({ mobile: true, os: "ios" });
		let primedAt = -1;
		const prime = r.server.prime.bind(r.server);
		r.server.prime = (): void => {
			primedAt = r.fb.unlocks;
			prime();
		};
		r.c.userToggle();
		assert.equal(r.fb.unlocks, 1);
		assert.equal(primedAt, 1, "the unlock comes before prime");
		r.server.start();
		r.c.userToggle();
		r.c.userToggle();
		assert.equal(r.fb.unlocks, 2, "resume is a play tap too");
		stopClean(r);
	});

	t("not called for system or local", () => {
		for (const source of ["system", "local"] as const) {
			const r = fbRig({ source, mobile: true, os: "ios" });
			r.c.userToggle();
			r.c.userToggle();
			r.c.userToggle();
			assert.equal(r.fb.unlocks, 0, source);
			r.c.userStop();
		}
	});

	t("not called when offline at play start", () => {
		const r = fbRig({ mobile: true, os: "ios" });
		r.fb.onlineValue = false;
		r.c.userToggle();
		assert.equal(r.fb.unlocks, 0);
		stopClean(r);
	});

	t("not called on resume during a fallback, nor by read-from-here while the server voice plays", () => {
		const r = fbRig({ mobile: true, os: "ios" });
		play(r);
		assert.equal(r.fb.unlocks, 1);
		r.host.page = 1;
		r.c.userReadFromHere();
		assert.equal(r.fb.unlocks, 1, "an OpenRouter clip may be sounding");
		r.server.error("network");
		r.system.start();
		r.c.userToggle();
		r.c.userToggle();
		assert.equal(r.fb.unlocks, 1);
		stopClean(r);
	});
});

/* ── Review repairs ───────────────────────────────────────────────────── */

/** A chunk id without its end: the same place in a plan of another engine. */
function placeOf(id: string): string {
	return id.split(":").slice(0, 3).join(":");
}

/** Where three 3 s skip presses made while paused land on the system voice with no return. */
function pausedSkipTargetOnSystem(): string {
	const r = fbRig();
	r.host.settingsValue.skipSeconds = 3;
	fallBackNetwork(r);
	r.c.userToggle();
	for (let i = 0; i < 3; i++) r.c.userSkip(1);
	listen(350);
	r.c.userToggle();
	const id = r.system.last.req.chunk.id;
	r.c.userStop();
	return id;
}

describe("fallback: review repairs", () => {
	t("LIFE-2 skip presses made while paused, then P within 350 ms, during a return: the server voice starts at their target", async () => {
		const target = pausedSkipTargetOnSystem();
		assert.notEqual(placeOf(target), placeOf(chunkId(0, 0, "a")), "the target is not the pause point");
		const r = fbRig();
		r.host.settingsValue.skipSeconds = 3;
		fallBackNetwork(r);
		listen(60_000);
		r.c.userToggle();
		r.fb.lastProbe.resolve("ok");
		await flush();
		for (let i = 0; i < 3; i++) r.c.userSkip(1);
		listen(100);
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(placeOf(r.server.last.req.chunk.id), placeOf(target));
		const speaks = r.server.speaks.length;
		listen(1000);
		assert.equal(r.server.speaks.length, speaks, "the presses are not applied a second time");
		stopClean(r);
	});

	t("LIFE-2 a speed restart with a return due inside a skip window: the server voice starts at the skip target", async () => {
		// Where three presses of 3 s land on the system voice with no return.
		const control = fbRig();
		control.host.settingsValue.skipSeconds = 3;
		fallBackNetwork(control);
		for (let i = 0; i < 3; i++) control.c.userSkip(1);
		listen(350);
		const target = control.system.last.req.chunk.id;
		control.c.userStop();

		const r = fbRig();
		r.host.settingsValue.skipSeconds = 3;
		fallBackNetwork(r);
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		for (let i = 0; i < 3; i++) r.c.userSkip(1);
		r.c.userNudgeRate(1);
		listen(250);
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(placeOf(r.server.last.req.chunk.id), placeOf(target));
		const speaks = r.server.speaks.length;
		listen(1000);
		assert.equal(r.server.speaks.length, speaks, "the presses are not applied a second time");
		stopClean(r);
	});

	t("LIFE-U1 skip presses made while paused on a hidden phone survive P that parks the fallback", () => {
		const target = pausedSkipTargetOnSystem();
		const r = fbRig({ mobile: true });
		r.host.settingsValue.skipSeconds = 3;
		fallBackNetwork(r);
		hide(true);
		assert.equal(r.c.snapshot().status, "paused");
		for (let i = 0; i < 3; i++) r.c.userSkip(1);
		listen(100);
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(placeOf(r.server.last.req.chunk.id), placeOf(target));
		stopClean(r);
	});

	t("LIFE-1 a wrong key at the first play, then the key pasted again under the same id: the server voice is tried while the system voice reads", () => {
		const r = fbRig();
		play(r);
		r.server.error("auth");
		r.system.start();
		const speaks = r.server.speaks.length;
		const reads = r.fb.calls.filter((c) => c === "configKey").length;
		r.fb.config = "key-1-corrected";
		listen(59_000);
		assert.equal(r.server.speaks.length, speaks, "nothing before the first tick check");
		listen(1000);
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.c.snapshot().fallback, false);
		assert.equal(r.server.speaks.length, speaks + 1);
		assert.equal(r.fb.probes.length, 0, "no probe: the server voice is tried directly");
		assert.equal(r.fb.calls.filter((c) => c === "configKey").length - reads <= 2, true);
		stopClean(r);
	});

	t("LIFE-1 while a refused fallback reads, the secret is read at most once per 15 s", () => {
		const r = fbRig();
		play(r);
		r.server.error("auth");
		r.system.start();
		listen(60_000);
		const reads = r.fb.calls.filter((c) => c === "configKey").length;
		listen(150_000);
		const more = r.fb.calls.filter((c) => c === "configKey").length - reads;
		assert.equal(more <= 10, true, `${more} reads in 150 s`);
		assert.equal(more >= 9, true, `${more} reads in 150 s`);
		assert.equal(r.c.snapshot().engine, "system");
		stopClean(r);
	});

	t("TEST-1 a model change during a playing fallback asks the server voice once", () => {
		const r = fbRig();
		fallBackNetwork(r);
		const speaks = r.server.speaks.length;
		r.fb.config = "key-1-other-model";
		r.host.settingsValue.openrouterModel = "other/model";
		r.c.settingsChanged();
		listen(1000);
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.server.speaks.length, speaks + 1);
		stopClean(r);
	});

	t("TEST-2 D30 three rate returns, then a network failure: it still probes and returns", async () => {
		const r = fbRig();
		play(r);
		for (const hold of [60_000, 120_000, 240_000]) {
			r.server.fail({ kind: "rate", message: "", status: 429 });
			r.system.start();
			listen(hold);
			r.fb.lastProbe.resolve("ok");
			await flush();
			r.system.end();
			r.server.start();
			assert.equal(r.c.snapshot().engine, "server");
		}
		const probes = r.fb.probes.length;
		r.server.error("network");
		r.system.start();
		listen(600_000);
		assert.equal(r.fb.probes.length, probes + 1, "a network fallback after rate returns still probes");
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		stopClean(r);
	});

	t("TEST-4 R1 read from here on a paused openrouter session on iOS unlocks once, before prime", () => {
		const r = fbRig({ mobile: true, os: "ios" });
		play(r);
		r.c.userToggle();
		assert.equal(r.c.snapshot().status, "paused");
		const unlocks = r.fb.unlocks;
		let primedAt = -1;
		const prime = r.server.prime.bind(r.server);
		r.server.prime = (): void => {
			primedAt = r.fb.unlocks;
			prime();
		};
		r.host.page = 1;
		r.c.userReadFromHere();
		assert.equal(r.fb.unlocks, unlocks + 1);
		assert.equal(primedAt, unlocks + 1, "the unlock comes before prime");
		stopClean(r);
	});

	t("TEST-5 the back-off stops at 480 s: the fifth wait is 480 s again", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		const waits = [60_000, 120_000, 240_000, 480_000, 480_000];
		for (let i = 0; i < waits.length; i++) {
			listen(waits[i] - 1000);
			assert.equal(r.fb.probes.length, i, `no probe before ${waits[i]} ms`);
			listen(1000);
			assert.equal(r.fb.probes.length, i + 1, `a probe after ${waits[i]} ms`);
			r.fb.lastProbe.resolve("down");
			await flush();
		}
		stopClean(r);
	});

	t("LIFE-U3 a stall, then a skip that waits for its spine item to load: the watchdog leaves the move alone", async () => {
		const r = fbRig();
		r.host.settingsValue.skipSeconds = 3;
		toSecondChunk(r);
		r.server.stall(true);
		listen(5000);
		// The pane no longer shows spine 0: a skip to a place without audio must load it first.
		let release: (() => void) | null = null;
		r.host.mounted = [];
		r.host.spineRoot = (spine) => new Promise((resolve) => { release = () => resolve(r.host.root(spine)); });
		const speaks = r.server.speaks.length;
		const was = r.server.last.req.chunk.id;
		r.c.userSkip(1);
		listen(350);
		assert.ok(release, "the skip waits for its spine item");
		assert.equal(r.server.speaks.length, speaks);
		listen(20_000);
		assert.equal(r.system.speaks.length, 0, "no fallback while the move loads");
		assert.equal(r.c.snapshot().fallback, false);
		(release as () => void)();
		await flush();
		assert.equal(r.server.speaks.length, speaks + 1, "the server voice reads at the skip target");
		assert.notEqual(placeOf(r.server.last.req.chunk.id), placeOf(was));
		stopClean(r);
	});

	t("TEST-6 parking a fallback on a hidden phone cancels the probe in flight", () => {
		const r = fbRig({ mobile: true });
		fallBackNetwork(r);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 1);
		hide(true);
		r.c.userToggle();
		assert.equal(r.c.snapshot().fallbackPending, true);
		assert.equal(r.fb.lastProbe.cancelled, true);
		stopClean(r);
	});

	t("TEST-U3 R1 read from here on an idle openrouter session on iOS unlocks once, before prime", () => {
		const r = fbRig({ mobile: true, os: "ios" });
		let primedAt = -1;
		const prime = r.server.prime.bind(r.server);
		r.server.prime = (): void => {
			primedAt = r.fb.unlocks;
			prime();
		};
		r.host.page = 1;
		r.c.userReadFromHere();
		assert.equal(r.fb.unlocks, 1);
		assert.equal(primedAt, 1, "the unlock comes before prime");
		assert.equal(r.server.speaks.length, 1);
		stopClean(r);
	});

	t("TEST-U5 parking a fallback at a chunk end (the system voice gone) cancels the probe in flight", () => {
		const r = fbRig();
		fallBackNetwork(r);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 1);
		const probe = r.fb.lastProbe;
		// The system voice can no longer be used: the next chunk goes back to the server voice.
		r.fb.system = null;
		r.system.end();
		const snap = r.c.snapshot();
		assert.equal(snap.engine, "server");
		assert.equal(snap.fallback, false);
		assert.equal(snap.fallbackPending, true);
		assert.equal(probe.cancelled, true);
		stopClean(r);
	});

	t("TEST-U7 two windows: reading in another view cancels the probe in flight of the preempted view", async () => {
		const r = fbRig();
		const other = controller(r);
		fallBackNetwork(r);
		r.fb.goOnline();
		const probe = r.fb.lastProbe;
		other.userReadFromHere();
		assert.equal(probe.cancelled, true);
		assert.equal(r.c.snapshot().status, "idle");
		assert.equal(activeReadAloud(), other);
		probe.resolve("ok");
		await flush();
		other.userStop();
		assert.equal(clock.pending, 0, "no timer may outlive the session");
		assert.equal(r.fb.openProbes, 0);
	});

	t("TEST-U8 a skip clamped to the end at the moment of a switch is dropped: the system voice starts at the failure", () => {
		const r = fbRig();
		r.host.settingsValue.skipSeconds = 600;
		toSecondChunk(r);
		r.server.word(0, 4);
		r.c.userSkip(1);
		listen(100);
		r.server.error("network");
		assert.equal(r.system.speaks.length, 1);
		assert.equal(r.system.last.req.chunk.id, chunkId(0, 0, "b"), "the sentence that failed, not the end");
		listen(1000);
		assert.equal(r.system.speaks.length, 1, "the press is not applied after the switch");
		assert.equal(r.c.snapshot().engine, "system");
		stopClean(r);
	});

	t("TEST-U10 F3 through the default configKey: a key pasted again under the same id is seen while the system voice reads", () => {
		const r = fbRig();
		const secrets: Record<string, string> = {};
		(r.host.app as unknown as Record<string, unknown>).secretStorage = { getSecret: (id: string) => secrets[id] ?? null };
		r.device.data.openrouterKeyId = "openrouter-key";
		const hooks = r.deps.fallback;
		assert.ok(hooks);
		const real = defaultFallbackHooks();
		hooks.configKey = (env) => real.configKey(env);
		play(r);
		r.server.error("auth");
		r.system.start();
		const speaks = r.server.speaks.length;
		listen(60_000);
		assert.equal(r.c.snapshot().engine, "system", "the same secret: no return after a refused key");
		secrets["openrouter-key"] = "test-key-not-real";
		listen(60_000);
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.c.snapshot().fallback, false);
		assert.equal(r.server.speaks.length, speaks + 1);
		stopClean(r);
	});
});

/* ── Lead rulings 3 ───────────────────────────────────────────────────── */

describe("fallback: lead rulings 3", () => {
	t("L1 each return holds 10 minutes: every network fallback, the fourth too, probes after 60 s and returns", async () => {
		const r = fbRig();
		play(r);
		for (let i = 1; i <= 4; i++) {
			r.server.error("network");
			r.system.start();
			const probes = r.fb.probes.length;
			listen(59_000);
			assert.equal(r.fb.probes.length, probes, `fallback ${i}: no probe before 60 s`);
			listen(1000);
			assert.equal(r.fb.probes.length, probes + 1, `fallback ${i}: a probe after 60 s`);
			r.fb.lastProbe.resolve("ok");
			await flush();
			r.system.end();
			assert.equal(r.c.snapshot().engine, "server", `return ${i}`);
			r.server.start();
			if (i < 4) listen(600_000);
		}
		assert.deepEqual(r.notes, [NOTICE_NETWORK]);
		stopClean(r);
	});

	t("L1 a return that held 9 min 59 s does not clear the memory: the next fallback waits 120 s", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		r.server.start();
		listen(599_000);
		r.server.error("network");
		r.system.start();
		listen(119_000);
		assert.equal(r.fb.probes.length, 1);
		listen(1000);
		assert.equal(r.fb.probes.length, 2);
		stopClean(r);
	});

	t("L1 paused time does not count: 5 minutes, a 10-minute pause, then 4 min 59 s do not clear the memory", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		r.server.start();
		listen(300_000);
		r.c.userToggle();
		assert.equal(r.c.snapshot().status, "paused");
		listen(600_000);
		r.c.userToggle();
		r.server.start();
		listen(299_000);
		r.server.error("network");
		r.system.start();
		listen(119_000);
		assert.equal(r.fb.probes.length, 1, "the wait doubled: the memory was kept");
		listen(1000);
		assert.equal(r.fb.probes.length, 2);
		stopClean(r);
	});

	t("L1 a rate return counts the same way: after 10 minutes on the server voice the next hold is 60 s again", async () => {
		const r = fbRig();
		play(r);
		r.server.fail({ kind: "rate", message: "", status: 429 });
		r.system.start();
		listen(60_000);
		assert.equal(r.fb.probes.length, 1);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		listen(600_000);
		r.server.fail({ kind: "rate", message: "", status: 429 });
		r.system.start();
		listen(59_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 1, "held");
		listen(1000);
		assert.equal(r.fb.probes.length, 2, "a hold of 60 s, not 120 s");
		stopClean(r);
	});

	t("L2 past the limit a play tap gives one more try: one probe and a return; a failed return gets no tick probe; a second tap one more", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		for (let i = 0; i < 3; i++) {
			listen(600_000);
			r.fb.lastProbe.resolve("ok");
			await flush();
			r.system.end();
			assert.equal(r.c.snapshot().engine, "server", `return ${i + 1}`);
			r.server.error("network");
			r.system.start();
		}
		listen(1_800_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 3, "the limit: no probe in 30 minutes");
		r.c.userToggle();
		r.c.userToggle();
		assert.equal(r.fb.probes.length, 4, "the play tap starts one probe");
		r.system.start();
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server", "the server voice returns at the chunk end");
		r.server.error("network");
		r.system.start();
		listen(1_800_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 4, "the failed return: no tick or online probe");
		r.c.userToggle();
		r.c.userToggle();
		assert.equal(r.fb.probes.length, 5, "a second tap gives one more");
		assert.deepEqual(r.notes, [NOTICE_NETWORK]);
		stopClean(r);
	});

	t("L2 a refused fallback still gets no probe from a resume", () => {
		const r = fbRig();
		play(r);
		r.server.error("auth");
		r.system.start();
		r.c.userToggle();
		r.c.userToggle();
		listen(600_000);
		assert.equal(r.fb.probes.length, 0);
		assert.equal(r.c.snapshot().engine, "system");
		stopClean(r);
	});

	/** A phone: the server voice fails while the page is hidden, then the page is shown again. */
	function waitedForPage(r: FbRig, fail: () => void): void {
		play(r);
		hide(true);
		fail();
		const snap = r.c.snapshot();
		assert.equal(snap.status, "paused");
		assert.equal(snap.fallbackPending, true);
		hide(false);
	}

	t("L3 a fallback that waited for the page: the play tap starts the system voice and exactly one probe; ok returns at the chunk end", async () => {
		const r = fbRig({ mobile: true });
		waitedForPage(r, () => r.server.error("network"));
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "system");
		assert.equal(r.system.speaks.length, 1, "the system voice starts inside the tap");
		assert.equal(r.fb.probes.length, 1, "one probe from the tap");
		r.system.start();
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.c.snapshot().fallback, false);
		stopClean(r);
	});

	t("L3 the probe of that tap finds nothing: the wait doubles to 120 s", async () => {
		const r = fbRig({ mobile: true });
		waitedForPage(r, () => r.server.error("network"));
		r.c.userToggle();
		assert.equal(r.fb.probes.length, 1);
		r.system.start();
		r.fb.lastProbe.resolve("down");
		await flush();
		listen(119_000);
		assert.equal(r.fb.probes.length, 1);
		listen(1000);
		assert.equal(r.fb.probes.length, 2);
		stopClean(r);
	});

	t("L3 a rate fallback that waited for the page: no probe before the hold ends", () => {
		const r = fbRig({ mobile: true });
		waitedForPage(r, () => r.server.fail({ kind: "rate", message: "", status: 429 }));
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "system");
		assert.equal(r.fb.probes.length, 0);
		r.system.start();
		listen(59_000);
		assert.equal(r.fb.probes.length, 0);
		listen(1000);
		assert.equal(r.fb.probes.length, 1);
		stopClean(r);
	});

	t("L3 a refused fallback that waited for the page: no probe", () => {
		const r = fbRig({ mobile: true });
		waitedForPage(r, () => r.server.error("auth"));
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		listen(600_000);
		assert.equal(r.fb.probes.length, 0);
		stopClean(r);
	});

	t("L5 a short chunk: the 20-character first sentence falls back after 9,200 ms", () => {
		const r = fbRig();
		r.c.userToggle();
		assert.equal(r.server.last.req.chunk.text.length, 20);
		r.server.stall(true);
		listen(9199);
		assert.equal(r.system.speaks.length, 0);
		listen(1);
		assert.equal(r.system.speaks.length, 1);
		stopClean(r);
	});

	t("L5 a long chunk waits longer: the 146-character second chunk falls back after 10,460 ms, not 9,200 ms", () => {
		const r = fbRig();
		toSecondChunk(r);
		assert.equal(r.server.last.req.chunk.text.length, 146);
		r.server.stall(true);
		listen(9200);
		assert.equal(r.system.speaks.length, 0, "the short limit is not enough for a long chunk");
		listen(10_459 - 9200);
		assert.equal(r.system.speaks.length, 0);
		listen(1);
		assert.equal(r.system.speaks.length, 1);
		assert.equal(r.c.snapshot().fallback, true);
		stopClean(r);
	});

	t("L4 fallbackText gives the reason for every kind of error", () => {
		const rows: Array<[TtsError, string]> = [
			[{ kind: "auth", message: "" }, NOTICE_KEY],
			[{ kind: "credit", message: "" }, NOTICE_CREDIT],
			[{ kind: "rate", message: "", daily: true }, NOTICE_DAILY],
			[{ kind: "rate", message: "" }, NOTICE_BUSY],
			[{ kind: "engine", message: "" }, NOTICE_ENGINE],
		];
		for (const kind of ["blocked", "request", "capability", "no-voice"] as TtsErrorKind[]) {
			rows.push([{ kind, message: "" }, NOTICE_REFUSED]);
		}
		for (const kind of ["network", "timeout", "server", "routing"] as TtsErrorKind[]) {
			rows.push([{ kind, message: "" }, NOTICE_NETWORK]);
		}
		for (const [err, text] of rows) assert.equal(fallbackText(err), text, `${err.kind}${err.daily ? " daily" : ""}`);
	});

	const reasons: Array<[string, TtsError, string]> = [
		["a wrong key", { kind: "auth", message: "", status: 401 }, NOTICE_KEY],
		["an empty account", { kind: "credit", message: "", status: 402 }, NOTICE_CREDIT],
		["a daily limit", { kind: "rate", message: "The free daily limit for this voice model is used up.", status: 429, daily: true }, NOTICE_DAILY],
	];
	for (const [name, err, text] of reasons) {
		t(`L4 a fallback after ${name} shows its own text, once`, () => {
			const r = fbRig();
			play(r);
			r.server.fail(err);
			r.system.start();
			r.c.userToggle();
			r.c.userToggle();
			r.system.start();
			assert.equal(r.c.snapshot().engine, "system");
			assert.deepEqual(r.notes, [text]);
			stopClean(r);
		});
	}

	t("L4 a fallback after a second 429 shows the busy text, once across a return and a new 429", async () => {
		const r = fbRig();
		play(r);
		r.server.fail({ kind: "rate", message: "", status: 429 });
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_BUSY]);
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		r.server.start();
		r.server.fail({ kind: "rate", message: "", status: 429 });
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_BUSY]);
		stopClean(r);
	});
});

describe("fallback: review r2 repairs", () => {
	t("r2-LIFE-2 L1 a failure that waited for the page starts the hold again: 9 min, a pending failure, then 1 min do not clear", async () => {
		const r = fbRig({ mobile: true });
		fallBackNetwork(r);
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		listen(540_000);
		// The phone locks and the link fails: the fallback waits for the page, and the wait doubles to 120 s.
		hide(true);
		r.server.error("network");
		assert.equal(r.c.snapshot().fallbackPending, true);
		// Play on the lock screen: the server voice works again and clears the pending fallback.
		r.c.userToggle();
		r.server.start();
		assert.equal(r.c.snapshot().fallbackPending, false);
		hide(false);
		listen(61_000);
		r.server.error("network");
		r.system.start();
		const probes = r.fb.probes.length;
		listen(239_000);
		assert.equal(r.fb.probes.length, probes, "a failure a minute ago: the memory holds, the wait doubled twice to 240 s");
		listen(1000);
		assert.equal(r.fb.probes.length, probes + 1);
		stopClean(r);
	});

	t("r2-LIFE-3 a lock-screen play during a fallback sends no probe; the tap on the shown page 5 s later starts exactly one", () => {
		const r = fbRig({ mobile: true });
		fallBackNetwork(r);
		listen(30_000);
		hide(true);
		assert.equal(r.c.snapshot().status, "paused");
		const before = r.fb.probes.length;
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server", "the page is hidden: the server voice is tried");
		assert.equal(r.fb.probes.length, before, "no probe that the park would cancel at once");
		r.server.error("network");
		assert.equal(r.c.snapshot().fallbackPending, true);
		hide(false);
		listen(5000);
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "system");
		assert.equal(r.fb.probes.length, before + 1, "L3: one probe from the tap");
		assert.equal(r.fb.lastProbe.cancelled, false);
		stopClean(r);
	});

	t("r2-TEST-1 L1 the clear resets a doubled wait: after a down probe and a held return the next fallback probes at 60 s", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		assert.equal(r.fb.probes.length, 1);
		r.fb.lastProbe.resolve("down");
		await flush();
		listen(120_000);
		assert.equal(r.fb.probes.length, 2);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		listen(600_000);
		r.server.error("network");
		r.system.start();
		listen(59_000);
		assert.equal(r.fb.probes.length, 2);
		listen(1000);
		assert.equal(r.fb.probes.length, 3, "the wait is 60 s again after a return that held");
		stopClean(r);
	});

	t("r2-TEST-2 L1 a return starts the hold again: 9 min, a failure, a return, then 1 min do not clear", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		r.server.start();
		listen(540_000);
		r.server.error("network");
		r.system.start();
		listen(120_000);
		assert.equal(r.fb.probes.length, 2);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		listen(60_000);
		r.server.error("network");
		r.system.start();
		listen(239_000);
		assert.equal(r.fb.probes.length, 2, "two returns and no held return: the wait doubled to 240 s");
		listen(1000);
		assert.equal(r.fb.probes.length, 3);
		stopClean(r);
	});

	t("r2-TEST-3 L2 a play tap while the server voice reads grants nothing: after the limit a later fallback gets no probe", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		for (let i = 0; i < 3; i++) {
			listen(60_000 * 2 ** i);
			r.fb.lastProbe.resolve("ok");
			await flush();
			r.system.end();
			assert.equal(r.c.snapshot().engine, "server", `return ${i + 1}`);
			r.server.start();
			if (i < 2) {
				r.server.error("network");
				r.system.start();
			}
		}
		// Three counted returns and the server voice reads: pause and play.
		r.c.userToggle();
		r.c.userToggle();
		r.server.start();
		r.server.error("network");
		r.system.start();
		listen(1_800_000);
		assert.equal(r.fb.probes.length, 3, "the limit holds: the tap came while no fallback was on");
		stopClean(r);
	});

	t("r2-TEST-5 a key pasted again while offline is not tried until the device is online", () => {
		const r = fbRig();
		play(r);
		r.server.error("auth");
		r.system.start();
		const serverSpeaks = r.server.speaks.length;
		const systemSpeaks = r.system.speaks.length;
		r.fb.onlineValue = false;
		r.fb.config = "key-1-pasted-again";
		listen(120_000);
		assert.equal(r.c.snapshot().engine, "system");
		assert.equal(r.server.speaks.length, serverSpeaks, "no switch to the server voice while offline");
		assert.equal(r.system.speaks.length, systemSpeaks, "the system sentence does not restart");
		r.fb.onlineValue = true;
		listen(15_000);
		assert.equal(r.c.snapshot().engine, "server", "online again: the pasted key is tried");
		assert.equal(r.server.speaks.length, serverSpeaks + 1);
		stopClean(r);
	});
});

describe("fallback: review r2 repairs, batch 2", () => {
	/** A phone: the server voice fails while the page is hidden, then the page is shown again. */
	function waitForPage(r: FbRig, fail: () => void): void {
		play(r);
		hide(true);
		fail();
		assert.equal(r.c.snapshot().fallbackPending, true);
		hide(false);
	}

	t("r2-OWNER-3 iPhone at 2.5x: while the system voice stands in at 2, Speed up keeps the saved 2.5 and Slow down is heard at 1.9", async () => {
		const r = fbRig({ mobile: true, os: "ios" });
		r.device.data.rate = 2.5;
		r.system.capsValue = { ...r.system.capsValue, rate: { min: 0.5, max: 2 } };
		fallBackNetwork(r);
		assert.equal(r.system.last.req.rate, 2);
		const speaks = r.system.speaks.length;
		r.c.userNudgeRate(1);
		listen(250);
		assert.equal(r.device.data.rate, 2.5, "Speed up past what the system voice can read keeps the saved 2.5");
		assert.equal(r.ui.state?.rate, 2, "the pill shows the speed the listener hears");
		assert.equal(r.system.speaks.length, speaks, "the system voice still reads at 2: no restart for nothing");
		assert.deepEqual(r.system.rates, []);
		r.c.userNudgeRate(-1);
		listen(250);
		assert.equal(r.device.data.rate, 1.9, "the first Slow down steps down from the heard 2");
		assert.equal(r.ui.state?.rate, 1.9);
		assert.deepEqual(r.system.rates, [1.9]);
		assert.equal(r.system.speaks.length, speaks + 1, "the system voice restarts at 1.9");
		assert.equal(r.system.last.req.rate, 1.9);
		r.system.start();
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.server.last.req.rate, 1.9, "the OpenRouter voice comes back at the speed the listener chose");
		stopClean(r);
	});

	t("r2-LIFE-U1 L1 a stall of the server voice after a return counts as listening time", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		listen(599_000);
		r.server.stall(true);
		listen(2000);
		assert.equal(r.c.snapshot().fallback, false, "a short stall: no fallback");
		r.server.stall(false);
		r.server.error("network");
		r.system.start();
		listen(59_000);
		assert.equal(r.fb.probes.length, 1);
		listen(1000);
		assert.equal(r.fb.probes.length, 2, "599 s of reading and 2 s of spinner held: the wait is 60 s again");
		stopClean(r);
	});

	t("r2-LIFE-U2 L2 a lock-screen play with a pending fallback at the limit gives one more try", async () => {
		const r = fbRig({ mobile: true });
		fallBackNetwork(r);
		for (let i = 0; i < 3; i++) {
			listen(600_000);
			r.fb.lastProbe.resolve("ok");
			await flush();
			r.system.end();
			assert.equal(r.c.snapshot().engine, "server", `return ${i + 1}`);
			r.server.start();
			if (i < 2) {
				r.server.error("network");
				r.system.start();
			}
		}
		// Three counted returns. The phone locks and the link fails: the fallback waits for the page.
		hide(true);
		r.server.error("network");
		assert.equal(r.c.snapshot().fallbackPending, true);
		const probes = r.fb.probes.length;
		r.c.userToggle();
		assert.equal(r.fb.probes.length, probes, "the lock-screen play itself sends no probe");
		r.server.start();
		assert.equal(r.c.snapshot().fallbackPending, false);
		hide(false);
		r.server.error("network");
		r.system.start();
		listen(480_000);
		assert.equal(r.fb.probes.length, probes + 1, "the play tap on the lock screen lowered the limit by one");
		stopClean(r);
	});

	t("r2-LIFE-U3 read from here on the shown page while a fallback is pending: the server voice, and no probe", () => {
		const r = fbRig({ mobile: true });
		waitForPage(r, () => r.server.error("network"));
		const serverSpeaks = r.server.speaks.length;
		r.host.page = 1;
		r.c.userReadFromHere();
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.server.speaks.length, serverSpeaks + 1);
		assert.equal(r.system.speaks.length, 0, "not the system voice");
		assert.equal(r.fb.probes.length, 0, "no L3 probe");
		r.server.start();
		assert.equal(r.c.snapshot().fallbackPending, false);
		stopClean(r);
	});

	t("r2-LIFE-U4 L1 a failure 9 min after a return, the system voice fails, P on the server voice: 1 min does not clear", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		listen(540_000);
		r.server.error("network");
		r.system.start();
		r.system.error("setup", "No system voices.");
		await flush();
		assert.equal(r.c.snapshot().status, "paused");
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		listen(61_000);
		// A reload in place keeps the memory; the new session may use the system voice again.
		r.c.suspend();
		r.c.resume();
		await flush();
		r.server.error("network");
		r.system.start();
		const probes = r.fb.probes.length;
		listen(239_000);
		assert.equal(r.fb.probes.length, probes, "a failure a minute ago: the memory holds, the wait doubled twice to 240 s");
		listen(1000);
		assert.equal(r.fb.probes.length, probes + 1);
		stopClean(r);
	});

	t("r2-LIFE-U5 a rate fallback that waited for the page: the 60 s hold is counted from the tap", () => {
		const r = fbRig({ mobile: true });
		play(r);
		hide(true);
		r.server.fail({ kind: "rate", message: "", status: 429 });
		assert.equal(r.c.snapshot().fallbackPending, true);
		listen(45_000);
		hide(false);
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		listen(20_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 0, "65 s after the 429 but 20 s after the tap: held");
		listen(39_000);
		assert.equal(r.fb.probes.length, 0);
		listen(1000);
		assert.equal(r.fb.probes.length, 1, "60 s after the tap");
		stopClean(r);
	});

	t("r2-LIFE-U8 the online event while a fallback waits for the page sends no probe; the tap then starts one", () => {
		const r = fbRig({ mobile: true });
		waitForPage(r, () => r.server.error("network"));
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 0);
		assert.equal(r.c.snapshot().status, "paused");
		assert.equal(r.c.snapshot().fallbackPending, true);
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "system");
		assert.equal(r.fb.probes.length, 1, "L3: one probe from the tap");
		stopClean(r);
	});
});

describe("fallback: review r2 repairs, batch 3", () => {
	/** A phone: the server voice fails while the page is hidden, then the page is shown again. */
	function waitForPage(r: FbRig, fail: () => void): void {
		play(r);
		hide(true);
		fail();
		assert.equal(r.c.snapshot().fallbackPending, true);
		hide(false);
	}

	function configReads(r: FbRig): number {
		return r.fb.calls.filter((c) => c === "configKey").length;
	}

	t("r2-LIFE-U9 two windows: reading in another view cancels the L3 probe of the tap in the first view", async () => {
		const r = fbRig({ mobile: true });
		const other = controller(r);
		waitForPage(r, () => r.server.error("network"));
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "system");
		const probe = r.fb.lastProbe;
		assert.equal(probe.settled, false, "the L3 probe is in flight");
		other.userReadFromHere();
		assert.equal(probe.cancelled, true);
		assert.equal(r.c.snapshot().status, "idle");
		assert.equal(activeReadAloud(), other);
		probe.resolve("ok");
		await flush();
		assert.equal(r.fb.probes.length, 1, "the other view starts no probe of its own");
		other.userStop();
		assert.equal(clock.pending, 0, "no timer may outlive the session");
		assert.equal(r.fb.openProbes, 0);
	});

	t("r2-SAFE-U2 L3 keeps the 15 s gap: a tap 5 s after a probe started (cancelled by the lock-screen play) starts none; the tick probes 60 s later", () => {
		const r = fbRig({ mobile: true });
		fallBackNetwork(r);
		listen(60_000);
		assert.equal(r.fb.probes.length, 1, "the tick probe at 60 s");
		hide(true);
		r.c.userToggle();
		assert.equal(r.fb.lastProbe.cancelled, true, "the lock-screen play parks the fallback and cancels that probe");
		r.server.error("network");
		assert.equal(r.c.snapshot().fallbackPending, true);
		listen(5000);
		hide(false);
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "system");
		assert.equal(r.fb.probes.length, 1, "5 s after the last probe started: the gap holds");
		r.system.start();
		listen(59_000);
		assert.equal(r.fb.probes.length, 1);
		listen(1000);
		assert.equal(r.fb.probes.length, 2, "the tick probe after 60 s of listening");
		stopClean(r);
	});

	t("r2-SAFE-U5 a play tap while a voice sample sounds: the unlock is asked for before the sample is stopped", () => {
		const r = fbRig({ mobile: true, os: "ios" });
		let stopsAtUnlock = -1;
		const hooks = r.deps.fallback;
		if (!hooks) throw new Error("no fallback hooks");
		const unlock = hooks.unlockSystem.bind(hooks);
		hooks.unlockSystem = (env): void => {
			stopsAtUnlock = r.sampleStops.count;
			unlock(env);
		};
		r.c.userToggle();
		assert.equal(r.fb.unlocks, 1);
		assert.equal(stopsAtUnlock, 0, "the unlock comes first; SystemEngine.unlock() skips while the sample speaks");
		assert.equal(r.sampleStops.count, 1, "then the sample is stopped");
		stopClean(r);
	});

	t("r2-SAFE-U6 iPhone offline with the first chunk's audio at hand: no unlock, the server voice reads it; the next chunk's fallback outside a tap asks for a tap", () => {
		const r = fbRig({ mobile: true, os: "ios" });
		r.server.audio.add(chunkId(0, 0, "a"));
		r.fb.onlineValue = false;
		r.c.userToggle();
		assert.equal(r.fb.unlocks, 0, "R1: offline, no unlock");
		assert.equal(r.c.snapshot().engine, "server", "the audio at hand plays: no reroute inside the tap");
		assert.equal(r.system.speaks.length, 0);
		r.server.start();
		r.server.end();
		assert.equal(r.c.snapshot().engine, "system", "the next chunk has no audio: the system voice, outside a tap");
		assert.equal(r.system.speaks.length, 1);
		// A phone that ignores speech outside a tap: the safety net of 5.5 asks for one.
		r.system.error("engine", "System speech did not start.");
		assert.deepEqual(r.notes, ["Read aloud paused. Tap play to try again."]);
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "system");
		assert.equal(r.system.speaks.length, 2, "the tap reads with the system voice");
		stopClean(r);
	});

	t("r2-SAFE-U7 how often the secret is read: once by a fallback, twice by a resume, once by the L3 tap", () => {
		const r = fbRig({ mobile: true });
		play(r);
		const start = configReads(r);
		r.server.error("network");
		r.system.start();
		assert.equal(configReads(r) - start, 1, "a first fallback");
		r.c.userToggle();
		const paused = configReads(r);
		listen(20_000);
		r.c.userToggle();
		assert.equal(configReads(r) - paused, 2, "a resume during the fallback: its config check, and the probe's check (at most once per 15 s)");
		r.c.userToggle();
		hide(true);
		const locked = configReads(r);
		r.c.userToggle();
		r.server.error("network");
		assert.equal(r.c.snapshot().fallbackPending, true);
		assert.equal(configReads(r) - locked, 2, "a lock-screen play, then a fallback that waits for the page");
		hide(false);
		const shown = configReads(r);
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "system");
		assert.equal(configReads(r) - shown, 1, "the tap on the shown page");
		stopClean(r);
	});

	t("r2-SAFE-U8 online events every second for an hour of listening: at most one probe every 15 s", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		for (let i = 0; i < 3600; i++) {
			listen(1000);
			r.fb.goOnline();
			const p = r.fb.probes[r.fb.probes.length - 1];
			if (p && !p.settled) p.resolve("down");
			await flush();
		}
		assert.equal(r.c.snapshot().engine, "system");
		assert.equal(r.fb.probes.length, 240, "3600 s / 15 s");
		for (let i = 1; i < r.fb.probes.length; i++) assert.equal(r.fb.probes[i].cancelled, false);
		stopClean(r);
	});
});

describe("fallback: review r2 repairs, batch 4", () => {
	/** A return to the server voice after a probe found it; the server voice then speaks. */
	async function returnNow(r: FbRig): Promise<void> {
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
	}

	/** Three counted returns, then a fourth network fallback that gets no probe in 30 minutes. */
	async function atTheLimit(r: FbRig): Promise<void> {
		fallBackNetwork(r);
		for (let i = 0; i < 3; i++) {
			listen(600_000);
			r.fb.lastProbe.resolve("ok");
			await flush();
			r.system.end();
			assert.equal(r.c.snapshot().engine, "server", `return ${i + 1}`);
			r.server.error("network");
			r.system.start();
		}
		listen(1_800_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 3, "the limit: no probe in 30 minutes");
	}

	t("r2-TEST-U3 L1 a clear keeps noSystem: a system voice that failed is not tried again after 10 minutes on the server voice", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		await returnNow(r);
		r.server.error("network");
		r.system.start();
		r.system.error("setup", "No system voices.");
		await flush();
		assert.equal(r.c.snapshot().status, "paused");
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		listen(600_000);
		const speaks = r.system.speaks.length;
		r.server.error("network");
		assert.equal(r.c.snapshot().status, "paused", "no system voice this session, a clear or not");
		assert.equal(r.system.speaks.length, speaks);
		stopClean(r);
	});

	t("r2-TEST-U3 L1 a clear keeps noReturn: after a refused key, 10 minutes on the server voice and a network failure, no probe", async () => {
		const r = fbRig({ mobile: true });
		fallBackNetwork(r);
		listen(60_000);
		await returnNow(r);
		r.server.error("auth");
		r.system.start();
		// The phone hides; P on the lock screen parks the refused fallback and the server voice reads.
		hide(true);
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		assert.equal(r.c.snapshot().fallbackPending, false);
		hide(false);
		listen(600_000);
		r.server.error("network");
		r.system.start();
		assert.equal(r.c.snapshot().engine, "system");
		const probes = r.fb.probes.length;
		listen(600_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, probes, "noReturn outlives the clear");
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_KEY]);
		stopClean(r);
	});

	t("r2-TEST-U4 L1 a reload in place does not keep the hold: 9 min, a reload, then 1 min do not clear", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		await returnNow(r);
		listen(540_000);
		r.c.suspend();
		r.c.resume();
		await flush();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		listen(60_000);
		r.server.error("network");
		r.system.start();
		listen(119_000);
		assert.equal(r.fb.probes.length, 1, "the hold starts again after a reload: the wait doubled to 120 s");
		listen(1000);
		assert.equal(r.fb.probes.length, 2);
		stopClean(r);
	});

	t("r2-TEST-U7 L2 read from here past the limit gives no extra try; a play tap still does", async () => {
		const r = fbRig();
		await atTheLimit(r);
		r.host.page = 2;
		r.c.userReadFromHere();
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.equal(r.fb.probes.length, 3, "read from here starts no probe");
		listen(1_800_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 3, "and the tick or the online event starts none after it");
		r.c.userToggle();
		r.c.userToggle();
		assert.equal(r.fb.probes.length, 4, "the play tap gives its one more try");
		stopClean(r);
	});

	t("r2-TEST-U8 L2 the probe of that tap finds nothing: the tick probes on after the doubled wait, and a return then counts", async () => {
		const r = fbRig();
		await atTheLimit(r);
		r.c.userToggle();
		r.c.userToggle();
		assert.equal(r.fb.probes.length, 4);
		r.system.start();
		r.fb.lastProbe.resolve("down");
		await flush();
		listen(479_000);
		assert.equal(r.fb.probes.length, 4, "the wait is 480 s, its cap");
		listen(1000);
		assert.equal(r.fb.probes.length, 5, "the tick probes on: the tap lowered the count by one");
		await returnNow(r);
		r.server.error("network");
		r.system.start();
		listen(1_800_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 5, "that return counted: the limit again");
		stopClean(r);
	});

	t("r2-TEST-U9 L2 a tap that ends the third return counts it: a later fallback gets no tick probe", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		for (let i = 0; i < 2; i++) {
			listen(600_000);
			await returnNow(r);
			r.server.error("network");
			r.system.start();
		}
		listen(600_000);
		assert.equal(r.fb.probes.length, 3);
		r.fb.lastProbe.resolve("ok");
		await flush();
		// The third return is due at the chunk end; the listener pauses and plays first.
		r.c.userToggle();
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server", "the tap ends the fallback");
		r.server.start();
		r.server.error("network");
		r.system.start();
		listen(1_800_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 3, "three counted returns: the limit");
		r.c.userToggle();
		r.c.userToggle();
		assert.equal(r.fb.probes.length, 4, "a play tap past the limit gives one more");
		stopClean(r);
	});

	t("r2-TEST-U9 L2 a tap that ends the return granted by a tap counts it: a later fallback gets no tick probe", async () => {
		const r = fbRig();
		await atTheLimit(r);
		r.c.userToggle();
		r.c.userToggle();
		assert.equal(r.fb.probes.length, 4);
		r.system.start();
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.c.userToggle();
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server", "the tap ends the fallback");
		r.server.start();
		r.server.error("network");
		r.system.start();
		listen(1_800_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 4, "the granted return counted: no tick probe");
		stopClean(r);
	});
});

describe("fallback: review r2 repairs, batch 5", () => {
	t("r2-TEST-U11 L5 a resume deep inside a long chunk waits for the whole chunk: 10,460 ms, not the rest of it", () => {
		const r = fbRig();
		toSecondChunk(r);
		r.server.word(120, 125);
		r.c.userToggle();
		assert.equal(r.c.snapshot().status, "paused");
		r.c.userToggle();
		const req = r.server.last.req;
		assert.equal(req.chunk.text.length, 146, "the resume asks for the whole chunk");
		assert.ok(req.fromChar >= 100, `the resume starts deep inside it (at ${req.fromChar})`);
		r.server.stall(true);
		listen(10_459);
		assert.equal(r.system.speaks.length, 0, "the limit counts every character of the chunk, not only the rest");
		listen(1);
		assert.equal(r.system.speaks.length, 1);
		assert.equal(r.c.snapshot().fallback, true);
		stopClean(r);
	});
});

describe("fallback: review r2 repairs, batch 6", () => {
	/** The system voice reads the sentences of spine 0 to its end, one chunk each. */
	async function systemToSpineEnd(r: FbRig): Promise<void> {
		for (let i = 0; i < 7; i++) {
			r.system.end();
			await flush();
			r.system.start();
		}
		r.system.end();
		await flush();
	}

	t("r2-OWNER-U4 an online event 5 s after a failed probe sends none; one 15 s after it does, and it can return", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		assert.equal(r.fb.probes.length, 1);
		r.fb.lastProbe.resolve("down");
		await flush();
		listen(5000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 1, "within 15 s of the failed probe: none");
		listen(9999);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 1, "14,999 ms after it: still none");
		listen(1);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 2, "15 s after it: one");
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		stopClean(r);
	});

	for (const kind of ["credit", "auth"] as const) {
		t(`r2-OWNER-U5 M2 network, a return, then ${kind}: the system voice reads, the ${kind} Notice, and no probe after it`, async () => {
			const r = fbRig();
			fallBackNetwork(r);
			listen(60_000);
			r.fb.lastProbe.resolve("ok");
			await flush();
			r.system.end();
			assert.equal(r.c.snapshot().engine, "server");
			r.server.start();
			r.server.error(kind);
			const snap = r.c.snapshot();
			assert.equal(snap.engine, "system");
			assert.equal(snap.fallback, true);
			r.system.start();
			assert.deepEqual(r.notes, [NOTICE_NETWORK, kind === "credit" ? NOTICE_CREDIT : NOTICE_KEY], "each different text once");
			listen(1_800_000);
			r.fb.goOnline();
			assert.equal(r.fb.probes.length, 1, `${kind}: no return this session`);
			stopClean(r);
		});
	}

	t("r2-OWNER-U7 the sleep timer while the system voice stands in: it pauses on time; the next day a tap reads on with it and probes once", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		r.ui.act.setSleep({ kind: "minutes", minutes: 5 });
		listen(60_000);
		r.fb.lastProbe.resolve("down");
		await flush();
		listen(120_000);
		r.fb.lastProbe.resolve("down");
		await flush();
		listen(119_000);
		assert.equal(r.c.snapshot().status, "playing");
		listen(1000);
		let snap = r.c.snapshot();
		assert.equal(snap.status, "paused");
		assert.equal(snap.pauseReason, "sleep");
		assert.equal(snap.engine, "system");
		assert.equal(snap.fallback, true);
		assert.equal(r.notes[r.notes.length - 1], "Sleep timer: reading paused.");
		assert.equal(r.fb.probes.length, 2, "probes at 60 s and 180 s of listening");
		assert.equal(clock.pending, 0, "no timer runs while the sleep pause lasts");
		clock.tick(86_400_000);
		const speaks = r.system.speaks.length;
		r.c.userToggle();
		snap = r.c.snapshot();
		assert.equal(snap.engine, "system", "the next day the tap reads on with the system voice");
		assert.equal(r.system.speaks.length, speaks + 1);
		assert.equal(r.server.speaks.length, 1, "no speech request before a probe finds OpenRouter");
		assert.equal(r.fb.probes.length, 3, "the tap probes at once");
		r.system.start();
		assert.deepEqual(r.notes.filter((n) => n === NOTICE_NETWORK), [NOTICE_NETWORK], "no second Notice");
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server", "the return at the end of that sentence");
		stopClean(r);
	});

	t("r2-OWNER-U7 a chapter sleep while the system voice stands in: it pauses at the next chapter; the tap reads that chapter with it", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		r.ui.act.setSleep({ kind: "chapter" });
		await systemToSpineEnd(r);
		const snap = r.c.snapshot();
		assert.equal(snap.status, "paused");
		assert.equal(snap.pauseReason, "sleep");
		assert.equal(snap.planSpine, 1);
		assert.equal(snap.engine, "system");
		assert.equal(snap.fallback, true);
		assert.equal(r.notes[r.notes.length - 1], "Paused at the end of the chapter.");
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "system");
		assert.equal(r.system.last.req.chunk.id, chunkId(1, 0, "a"), "the tap reads the next chapter");
		assert.equal(r.fb.probes.length, 1, "and probes");
		stopClean(r);
	});

	t("r2-OWNER-U10 iPhone: while the system voice stands in, the controller reports the system engine to Now Playing, also after a resume primes the server voice", () => {
		const r = fbRig({ mobile: true, os: "ios" });
		play(r);
		assert.equal(r.media[r.media.length - 1].engine, "server");
		r.server.error("network");
		r.system.start();
		const from = r.media.length;
		r.c.userToggle();
		const primes = r.server.primes;
		r.c.userToggle();
		assert.equal(r.server.primes, primes + 1, "primeReturn primes the server voice");
		r.system.start();
		const after = r.media.slice(from);
		assert.ok(after.length > 0);
		for (const m of after) assert.equal(m.engine, "system", "the media controls never see the server engine during the fallback");
		assert.equal(after[after.length - 1].status, "playing");
		stopClean(r);
	});

	t("r2-OWNER-U11 a locked iPhone whose link failed: paused with the fallback pending, the server voice stays in Now Playing as paused; a lock-screen play an hour later asks OpenRouter", () => {
		const r = fbRig({ mobile: true, os: "ios" });
		play(r);
		hide(true);
		r.server.error("network");
		let snap = r.c.snapshot();
		assert.equal(snap.status, "paused");
		assert.equal(snap.fallbackPending, true);
		const m = r.media[r.media.length - 1];
		assert.equal(m.engine, "server", "the entry keeps the server voice, which iOS lets own Now Playing");
		assert.equal(m.status, "paused", "with a Play button");
		clock.tick(3_600_000);
		assert.equal(r.media[r.media.length - 1], m, "nothing changes the entry while paused");
		const speaks = r.server.speaks.length;
		r.c.userToggle();
		snap = r.c.snapshot();
		assert.equal(snap.engine, "server");
		assert.equal(r.server.speaks.length, speaks + 1, "the lock-screen play asks the OpenRouter voice");
		assert.equal(r.system.speaks.length, 0, "no system speech behind a locked phone");
		stopClean(r);
	});

	t("r2-OWNER-U12 iPhone: the phone locks while the system voice stands in: it pauses; on unlock the background Notice; one tap reads on with it", () => {
		const r = fbRig({ mobile: true, os: "ios" });
		fallBackNetwork(r);
		r.system.end();
		r.system.start();
		const id = r.system.last.req.chunk.id;
		hide(true);
		let snap = r.c.snapshot();
		assert.equal(snap.status, "paused");
		assert.equal(snap.pauseReason, "external");
		assert.equal(r.media[r.media.length - 1].engine, "system", "no Now Playing entry for iOS system speech");
		hide(false);
		assert.deepEqual(r.notes, [NOTICE_NETWORK, "Paused while Obsidian was in the background."]);
		const speaks = r.system.speaks.length;
		r.c.userToggle();
		snap = r.c.snapshot();
		assert.equal(snap.engine, "system");
		assert.equal(snap.fallback, true);
		assert.equal(r.system.speaks.length, speaks + 1, "one tap reads on");
		assert.equal(r.system.last.req.chunk.id, id, "from the sentence it paused in");
		r.system.start();
		assert.equal(r.c.snapshot().status, "playing");
		assert.equal(r.notes.length, 2, "no further Notice");
		stopClean(r);
	});

	t("r2-OWNER-U13 iPhone at 2.5x: while the system voice stands in at its most, 2, the pill shows the 2 it hears and the saved 2.5 is kept; the return reads at 2.5", async () => {
		const r = fbRig({ mobile: true, os: "ios" });
		r.device.data.rate = 2.5;
		r.system.capsValue = { ...r.system.capsValue, rate: { min: 0.5, max: 2 } };
		fallBackNetwork(r);
		assert.equal(r.system.last.req.rate, 2, "the iOS system voice reads at its most");
		assert.equal(r.ui.state?.rate, 2, "the pill shows the speed the listener hears");
		assert.deepEqual(r.ui.state?.rateRange, { min: 0.5, max: 2 }, "the speed menu offers what the system voice can read");
		assert.equal(r.device.data.rate, 2.5, "the saved speed is kept");
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.server.last.req.rate, 2.5);
		assert.equal(r.ui.state?.rate, 2.5);
		assert.deepEqual(r.ui.state?.rateRange, { min: 0.5, max: 3 });
		stopClean(r);
	});

	t("r2-OWNER-U14 iPhone: while the system voice stands in, the highlight and the page follow it, with and without word events", () => {
		const r = fbRig({ mobile: true, os: "ios" });
		fallBackNetwork(r);
		// A voice that sends no word events: each sentence is highlighted at its start and the page follows it.
		r.system.end();
		r.system.start();
		r.system.end();
		r.system.start();
		assert.equal(r.system.last.req.chunk.id, chunkId(0, 1, "a"));
		const sentence = r.painter.lastCall;
		assert.ok(sentence && sentence.kind === "paint" && sentence.sentence?.key === "b1" && sentence.word === null,
			"the sentence the system voice reads, with no word");
		assert.deepEqual(r.host.turns.map((x) => x[0]), [1], "the page turns to the sentence the system voice reads");
		// A voice with word events: the word is highlighted, and each word keeps the page on it.
		r.host.page = 0;
		r.system.word(0, 4);
		listen(10);
		const word = r.painter.lastCall;
		assert.ok(word && word.kind === "paint" && word.word?.key === "b1" && word.word.start === 0, "the spoken word");
		assert.deepEqual(r.host.turns.map((x) => x[0]), [1, 1], "a word on another page turns to it");
		assert.equal(r.host.page, 1);
		assert.equal(r.c.snapshot().engine, "system");
		stopClean(r);
	});

	t("r2-OWNER-U15 Wi-Fi back before its name lookup works: the online probe answers down, then 2 minutes more on the system voice", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(20_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 1, "the online event probes at once");
		r.fb.lastProbe.resolve("down");
		await flush();
		listen(119_999);
		assert.equal(r.fb.probes.length, 1, "no probe before 120 s of listening: the wait doubled");
		assert.equal(r.c.snapshot().engine, "system");
		listen(1);
		assert.equal(r.fb.probes.length, 2, "the next probe at 120 s");
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server", "the return at the end of that sentence");
		stopClean(r);
	});
});

describe("fallback: review d1 repairs, batch 1", () => {
	/** An iPhone at 2.5x whose system voice reads at 2 at most. */
	function iphoneAt25(): FbRig {
		const r = fbRig({ mobile: true, os: "ios" });
		r.device.data.rate = 2.5;
		r.system.capsValue = { ...r.system.capsValue, rate: { min: 0.5, max: 2 } };
		return r;
	}

	t("d1-CODE-1 iPhone at 2.5x: while the system voice stands in, the pill shows the 2 it hears and one Slow down is heard", () => {
		const r = iphoneAt25();
		fallBackNetwork(r);
		assert.equal(r.ui.state?.rate, r.system.last.req.rate, "the pill shows the speed the listener hears");
		const speaks = r.system.speaks.length;
		r.c.userNudgeRate(-1);
		listen(250);
		assert.deepEqual(r.system.rates, [1.9], "one Slow down press reaches the system voice");
		assert.equal(r.system.speaks.length, speaks + 1, "and restarts its sentence at 1.9");
		stopClean(r);
	});

	t("d1-CODE-U5 iPhone at 2.5x: while the system voice stands in, the speed menu offers up to 2; a speed above it changes neither the pill nor the sound, 1.5 is heard", async () => {
		const r = iphoneAt25();
		fallBackNetwork(r);
		assert.deepEqual(r.ui.state?.rateRange, { min: 0.5, max: 2 }, "the presets above 2 are not offered");
		const speaks = r.system.speaks.length;
		r.ui.act.setRate(3);
		listen(250);
		assert.equal(r.ui.state?.rate, 2, "the pill still shows what is heard");
		assert.equal(r.device.data.rate, 2.5, "the saved speed is kept for the return");
		assert.deepEqual(r.system.rates, []);
		assert.equal(r.system.speaks.length, speaks);
		r.ui.act.setRate(1.5);
		listen(250);
		assert.equal(r.device.data.rate, 1.5);
		assert.equal(r.ui.state?.rate, 1.5);
		assert.equal(r.system.last.req.rate, 1.5, "the system voice restarts at 1.5");
		r.system.start();
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.server.last.req.rate, 1.5, "the OpenRouter voice comes back at 1.5");
		stopClean(r);
	});

	t("d1-CODE-U1 iPhone at 2.5x: a speed change while a fallback waits for the page follows the OpenRouter voice; the tap reads at 2, the return at the new speed", async () => {
		const r = iphoneAt25();
		play(r);
		hide(true);
		r.server.error("network");
		assert.equal(r.c.snapshot().fallbackPending, true);
		hide(false);
		r.c.userNudgeRate(1);
		assert.equal(r.device.data.rate, 2.6, "paused on the OpenRouter voice: its range, not the system voice's 2");
		assert.equal(r.ui.state?.rate, 2.6);
		const speaks = r.system.speaks.length;
		r.c.userToggle();
		assert.equal(r.system.speaks.length, speaks + 1, "the tap starts the system voice");
		assert.equal(r.system.last.req.rate, 2, "at its most");
		r.system.start();
		assert.equal(r.ui.state?.rate, 2, "the pill shows what is heard");
		assert.equal(r.device.data.rate, 2.6);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.server.last.req.rate, 2.6, "the OpenRouter voice comes back at 2.6");
		stopClean(r);
	});

	t("d1-CODE-U2 iPhone at 2.5x: a Slow down during a rate hold is heard at once, lasts through the 60 s hold and comes back with the OpenRouter voice", async () => {
		const r = iphoneAt25();
		play(r);
		r.server.fail({ kind: "rate", message: "", status: 429 });
		r.system.start();
		assert.equal(r.system.last.req.rate, 2);
		r.c.userNudgeRate(-1);
		listen(250);
		assert.equal(r.system.last.req.rate, 1.9);
		r.system.start();
		listen(30_000);
		r.system.end();
		assert.equal(r.system.last.req.rate, 1.9, "the next sentence of the hold reads at 1.9");
		r.system.start();
		listen(30_000);
		assert.equal(r.fb.probes.length, 1, "the probe after the hold");
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.server.last.req.rate, 1.9);
		assert.equal(r.device.data.rate, 1.9);
		stopClean(r);
	});

	t("d1-CODE-U3 L2 at the limit a play tap that ends a due rate return keeps its extra try: a later network failure gets a probe and a return", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		for (let i = 0; i < 3; i++) {
			listen(600_000);
			r.fb.lastProbe.resolve("ok");
			await flush();
			r.system.end();
			assert.equal(r.c.snapshot().engine, "server", `return ${i + 1}`);
			if (i < 2) {
				r.server.error("network");
				r.system.start();
			}
		}
		// The limit of three counted returns is reached. A rate limit still holds, probes and returns.
		r.server.start();
		r.server.fail({ kind: "rate", message: "", status: 429 });
		r.system.start();
		listen(480_000);
		const probes = r.fb.probes.length;
		r.fb.lastProbe.resolve("ok");
		await flush();
		// Pause and play: the tap ends the due rate return, which is not counted.
		r.c.userToggle();
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		r.server.error("network");
		r.system.start();
		listen(480_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, probes + 1, "the tap's extra try passes to this network failure");
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server", "and it returns");
		r.server.start();
		r.server.error("network");
		r.system.start();
		listen(1_800_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, probes + 1, "that return used the extra try: no further probe");
		stopClean(r);
	});

	t("d1-CODE-U4 phone: a page-wait failure that a lock-screen play clears on the OpenRouter voice still doubles the wait; the next failure waits 240 s", async () => {
		const r = fbRig({ mobile: true });
		fallBackNetwork(r);
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		r.server.start();
		listen(540_000);
		hide(true);
		r.server.error("network");
		assert.equal(r.c.snapshot().fallbackPending, true);
		// A lock-screen play: the OpenRouter voice reads again and the wait for the page ends.
		r.c.userToggle();
		r.server.start();
		assert.equal(r.c.snapshot().fallbackPending, false);
		assert.equal(r.c.snapshot().engine, "server");
		listen(120_000);
		hide(false);
		r.server.error("network");
		r.system.start();
		const probes = r.fb.probes.length;
		listen(239_000);
		assert.equal(r.fb.probes.length, probes, "60 s doubled for the page-wait failure and again for this one");
		listen(1000);
		assert.equal(r.fb.probes.length, probes + 1, "the probe at 240 s");
		stopClean(r);
	});
});

describe("fallback: review d1 repairs, batch 2", () => {
	/** An iPhone at 2.5x whose system voice reads at 2 at most. */
	function iphoneAt25(): FbRig {
		const r = fbRig({ mobile: true, os: "ios" });
		r.device.data.rate = 2.5;
		r.system.capsValue = { ...r.system.capsValue, rate: { min: 0.5, max: 2 } };
		return r;
	}

	t("d1-TEST-U2 iPhone at 2.5x: once the OpenRouter voice is no longer set up during a fallback, a speed above 2 saves the 2 the system voice reads at", () => {
		const r = iphoneAt25();
		fallBackNetwork(r);
		r.ui.act.setRate(3);
		listen(250);
		assert.equal(r.device.data.rate, 2.5, "with the OpenRouter voice set up, the saved 2.5 is kept for the return");
		r.engineRef.current = null;
		r.ui.act.setRate(3);
		listen(250);
		assert.equal(r.device.data.rate, 2, "with no OpenRouter voice, the saved speed follows the system voice's range");
		assert.equal(r.ui.state?.rate, 2);
		assert.deepEqual(r.ui.state?.rateRange, { min: 0.5, max: 2 });
		assert.equal(r.c.snapshot().engine, "system");
		stopClean(r);
	});

	t("d1-TEST-U3 while the system voice stands in, the speed menu and the presses stop at the OpenRouter voice's limits, not the wider ones of the system voice", async () => {
		const r = fbRig();
		r.server.capsValue = { ...r.server.capsValue, rate: { min: 1, max: 2 } };
		r.device.data.rate = 2;
		fallBackNetwork(r);
		assert.deepEqual(r.ui.state?.rateRange, { min: 1, max: 2 }, "the system voice reads 0.5 to 3; the menu offers the OpenRouter voice's 1 to 2");
		r.c.userNudgeRate(1);
		listen(250);
		assert.equal(r.device.data.rate, 2, "Speed up stops at 2");
		assert.equal(r.ui.state?.rate, 2);
		assert.deepEqual(r.system.rates, [], "the system voice is not sped up");
		r.ui.act.setRate(0.5);
		listen(250);
		assert.equal(r.device.data.rate, 1, "the lowest speed is 1");
		assert.equal(r.system.last.req.rate, 1);
		r.c.userNudgeRate(-1);
		listen(250);
		assert.equal(r.device.data.rate, 1, "Slow down stops at 1");
		assert.deepEqual(r.system.rates, [1], "one change reaches the system voice");
		r.system.start();
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.server.last.req.rate, 1);
		assert.deepEqual(r.ui.state?.rateRange, { min: 1, max: 2 });
		stopClean(r);
	});

	/** Where two skip presses of 1 s from the start land while the system voice stands in. */
	function skipTargetInFallback(rate: number, systemMax: number): string {
		const r = fbRig({ mobile: true, os: "ios" });
		r.device.data.rate = rate;
		r.system.capsValue = { ...r.system.capsValue, rate: { min: 0.5, max: systemMax } };
		r.host.settingsValue.skipSeconds = 1;
		fallBackNetwork(r);
		r.c.userSkip(1);
		r.c.userSkip(1);
		listen(350);
		const id = r.system.last.req.chunk.id;
		stopClean(r);
		return id;
	}

	t("d1-TEST-U4 iPhone at 2.5x: a skip while the system voice stands in estimates the distance at the 2 it reads at", () => {
		const heard = skipTargetInFallback(2, 2);
		assert.notEqual(skipTargetInFallback(2.5, 3), heard, "at 2.5 the same presses land further on");
		assert.equal(skipTargetInFallback(2.5, 2), heard, "the saved 2.5 is read at 2, so the skip covers 2 s at 2");
	});
});

describe("fallback: review d2 repairs, batch 1", () => {
	/** An iPhone at `rate` whose system voice reads at 2 at most. */
	function iphoneAt(rate: number): FbRig {
		const r = fbRig({ mobile: true, os: "ios" });
		r.device.data.rate = rate;
		r.system.capsValue = { ...r.system.capsValue, rate: { min: 0.5, max: 2 } };
		return r;
	}

	/** A probe that answers ok and the end of the system sentence: the OpenRouter voice returns. */
	async function returnNow(r: FbRig): Promise<void> {
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
	}

	/** The saved speed after these choices from a speed slider opened on the OpenRouter voice (0.5 to 3). */
	function afterChoices(saved: number, choices: number[]): number {
		const r = iphoneAt(saved);
		fallBackNetwork(r);
		for (const rate of choices) {
			r.ui.act.setRate(rate);
			listen(250);
		}
		const rate = r.device.data.rate;
		stopClean(r);
		return rate;
	}

	t("d2-CODE-1 iPhone at 1.5x: speeds above 2 from a slider opened before the fallback keep the saved speed in any order", () => {
		assert.equal(afterChoices(1.5, [2.8]), 1.5, "2.8 directly");
		assert.equal(afterChoices(1.5, [2.5, 2.8]), 1.5, "2.5 and then 2.8");
		assert.equal(afterChoices(1.5, [2.5]), 1.5, "2.5 alone");
	});

	t("d2-CODE-1 iPhone at 1.5x: a choice of 3 during the fallback changes neither the pill, the sound nor the return speed", async () => {
		const r = iphoneAt(1.5);
		fallBackNetwork(r);
		const speaks = r.system.speaks.length;
		r.ui.act.setRate(3);
		listen(250);
		assert.equal(r.device.data.rate, 1.5, "the saved speed is kept");
		assert.equal(r.ui.state?.rate, 1.5, "the pill shows what is heard");
		assert.deepEqual(r.system.rates, []);
		assert.equal(r.system.speaks.length, speaks, "no restart");
		await returnNow(r);
		assert.equal(r.server.last.req.rate, 1.5, "the OpenRouter voice comes back at 1.5");
		stopClean(r);
	});

	t("d2-CODE-U1 a slider opened on the OpenRouter voice and used during the fallback: a speed the system voice reads at is saved and heard", async () => {
		const r = iphoneAt(1.5);
		fallBackNetwork(r);
		r.ui.act.setRate(2.8);
		listen(250);
		r.ui.act.setRate(1.8);
		listen(250);
		assert.equal(r.device.data.rate, 1.8);
		assert.equal(r.ui.state?.rate, 1.8);
		assert.equal(r.system.last.req.rate, 1.8, "the system voice restarts at 1.8");
		r.system.start();
		await returnNow(r);
		assert.equal(r.server.last.req.rate, 1.8);
		stopClean(r);
	});

	t("d2-CODE-U2 after the return, a speed above 2 is saved and heard again, and the speed menu offers up to 3", async () => {
		const r = iphoneAt(1.5);
		fallBackNetwork(r);
		assert.deepEqual(r.ui.state?.rateRange, { min: 0.5, max: 2 });
		await returnNow(r);
		assert.deepEqual(r.ui.state?.rateRange, { min: 0.5, max: 3 }, "a menu opened now offers the OpenRouter voice's speeds");
		r.server.start();
		r.ui.act.setRate(2.5);
		listen(250);
		assert.equal(r.device.data.rate, 2.5);
		assert.equal(r.ui.state?.rate, 2.5);
		assert.deepEqual(r.server.rates, [2.5]);
		stopClean(r);
	});

	t("d2-CODE-U3 iPhone at 1.95x: Speed up during the fallback stops at the 2 the system voice reads at, and the return reads at 2", async () => {
		const r = iphoneAt(1.95);
		fallBackNetwork(r);
		r.c.userNudgeRate(1);
		listen(250);
		assert.equal(r.device.data.rate, 2, "the saved speed follows what is heard, not 2.05");
		assert.equal(r.ui.state?.rate, 2);
		assert.equal(r.system.last.req.rate, 2);
		r.system.start();
		const speaks = r.system.speaks.length;
		r.c.userNudgeRate(1);
		listen(250);
		assert.equal(r.device.data.rate, 2, "a second press at the edge changes nothing");
		assert.equal(r.system.speaks.length, speaks);
		await returnNow(r);
		assert.equal(r.server.last.req.rate, 2);
		stopClean(r);
	});

	t("d2-CODE-U4 two reader views during a fallback: the reading view shows the heard speed, the other one the saved speed", () => {
		const r = iphoneAt(2.5);
		const ui2 = new FakeUi();
		const other = new ReadAloudController(r.host, { ...r.deps, ui: ui2.make });
		other.load();
		made.push(other);
		fallBackNetwork(r);
		// A volume change re-renders both pills.
		r.device.update({ volume: 0.5 });
		assert.equal(r.ui.state?.rate, 2, "the view that reads shows what the system voice reads at");
		assert.deepEqual(r.ui.state?.rateRange, { min: 0.5, max: 2 });
		assert.equal(ui2.state?.rate, 2.5, "the other view has no session: it shows the saved speed");
		assert.deepEqual(ui2.state?.rateRange, { min: 0.5, max: 3 });
		stopClean(r);
	});

	t("d2-CODE-U5 a fallback with no system engine at hand: a press steps the saved speed in the OpenRouter voice's range", () => {
		const r = fbRig({ mobile: true, os: "ios" });
		r.device.data.rate = 2.5;
		r.system.capsValue = { ...r.system.capsValue, rate: { min: 0.5, max: 2 } };
		// The system voice counts as usable, but none is made when the fallback starts.
		const hooks = r.deps.fallback;
		assert.ok(hooks);
		hooks.system = () => null;
		play(r);
		r.server.error("network");
		assert.equal(r.c.snapshot().fallback, true);
		assert.equal(r.c.snapshot().engine, "server");
		r.c.userNudgeRate(1);
		listen(250);
		assert.equal(r.device.data.rate, 2.6, "the server voice still reads: its range, not the system voice's 2");
		assert.equal(r.ui.state?.rate, 2.6);
		assert.deepEqual(r.server.rates, [2.6]);
		stopClean(r);
	});

	t("d2-CODE-U6 d2-TEST-U1 iPhone at 2.5x: choosing the 2 that is heard during the fallback saves 2 with no restart; the return reads at 2", async () => {
		const r = iphoneAt(2.5);
		fallBackNetwork(r);
		const speaks = r.system.speaks.length;
		r.ui.act.setRate(2);
		listen(250);
		assert.equal(r.device.data.rate, 2, "the listener chose 2");
		assert.equal(r.ui.state?.rate, 2);
		assert.deepEqual(r.system.rates, [], "the system voice already reads at 2");
		assert.equal(r.system.speaks.length, speaks, "no restart for nothing");
		await returnNow(r);
		assert.equal(r.server.last.req.rate, 2, "the OpenRouter voice comes back at the 2 the listener chose");
		stopClean(r);
	});
});

describe("fallback: review d2 repairs, batch 2", () => {
	/** A computer at 0.5x whose system voice reads at 0.7 at the slowest. */
	function slowAt05(): FbRig {
		const r = fbRig();
		r.device.data.rate = 0.5;
		r.system.capsValue = { ...r.system.capsValue, rate: { min: 0.7, max: 3 } };
		return r;
	}

	/** A probe that answers ok and the end of the system sentence: the OpenRouter voice returns. */
	async function returnNow(r: FbRig): Promise<void> {
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
	}

	t("d2-TEST-U2 at 0.5x with a system voice that reads at 0.7 at the slowest: the pill shows 0.7 and Slow down keeps the saved 0.5 for the return", async () => {
		const r = slowAt05();
		fallBackNetwork(r);
		assert.equal(r.system.last.req.rate, 0.7, "the system voice reads at its slowest");
		assert.equal(r.ui.state?.rate, 0.7, "the pill shows the speed the listener hears");
		assert.deepEqual(r.ui.state?.rateRange, { min: 0.7, max: 3 });
		const speaks = r.system.speaks.length;
		r.c.userNudgeRate(-1);
		listen(250);
		assert.equal(r.device.data.rate, 0.5, "Slow down below what the system voice can read keeps the saved 0.5");
		assert.equal(r.ui.state?.rate, 0.7);
		assert.deepEqual(r.system.rates, []);
		assert.equal(r.system.speaks.length, speaks, "no restart for nothing");
		r.ui.act.setRate(0.6);
		listen(250);
		assert.equal(r.device.data.rate, 0.5, "a slider choice the system voice cannot read keeps the saved speed");
		assert.deepEqual(r.system.rates, []);
		await returnNow(r);
		assert.equal(r.server.last.req.rate, 0.5, "the OpenRouter voice comes back at 0.5");
		stopClean(r);
	});

	t("d2-TEST-U2 at 0.5x with a system voice that reads at 0.7 at the slowest: Speed up steps from the heard 0.7 to 0.8, and the return reads at 0.8", async () => {
		const r = slowAt05();
		fallBackNetwork(r);
		const speaks = r.system.speaks.length;
		r.c.userNudgeRate(1);
		listen(250);
		assert.equal(r.device.data.rate, 0.8, "the first Speed up steps up from the heard 0.7, not from the saved 0.5");
		assert.equal(r.ui.state?.rate, 0.8);
		assert.deepEqual(r.system.rates, [0.8]);
		assert.equal(r.system.speaks.length, speaks + 1, "the system voice restarts at 0.8");
		r.system.start();
		await returnNow(r);
		assert.equal(r.server.last.req.rate, 0.8, "the OpenRouter voice comes back at the speed the listener chose");
		stopClean(r);
	});
});

/* ── Lead rulings 4: M1 ───────────────────────────────────────────────── */

describe("fallback: M1 the watchdog acts only when the system voice can start now", () => {
	/** A phone: play on the shown page, hide it, and let the server voice wait for its second chunk. */
	function hiddenStall(): FbRig {
		const r = fbRig({ mobile: true });
		play(r);
		hide(true);
		r.server.end();
		r.server.stall(true);
		return r;
	}

	t("M1-a hidden phone, a stall past the limit: still playing and waiting, nothing pending; the late clip reads on", () => {
		const r = hiddenStall();
		const stops = r.server.stops;
		const speaks = r.server.speaks.length;
		listen(stallLimit(r) + 5000);
		const snap = r.c.snapshot();
		assert.equal(snap.status, "playing");
		assert.equal(snap.stalled, true, "the spinner stays");
		assert.equal(snap.fallbackPending, false);
		assert.equal(snap.fallback, false);
		assert.equal(r.system.speaks.length, 0, "no system speech behind a hidden page");
		assert.equal(r.server.stops, stops, "the waiting request is not stopped");
		assert.equal(r.server.hushes, 0);
		assert.equal(r.server.speaks.length, speaks, "no new request");
		r.server.start();
		assert.equal(r.c.snapshot().engine, "server");
		assert.equal(r.c.snapshot().stalled, false);
		r.server.word(0, 4);
		listen(30_000);
		const after = r.c.snapshot();
		assert.equal(after.status, "playing", "the server voice reads on");
		assert.equal(after.fallback, false);
		assert.equal(r.system.speaks.length, 0);
		assert.deepEqual(r.notes, []);
		stopClean(r);
	});

	t("M1-b hidden phone, a stall past the limit, the page shown while it waits: nothing at the show; a network error then reads with the system voice", () => {
		const r = hiddenStall();
		listen(stallLimit(r) + 1000);
		const stops = r.server.stops;
		hide(false);
		let snap = r.c.snapshot();
		assert.equal(snap.status, "playing");
		assert.equal(snap.engine, "server");
		assert.equal(snap.stalled, true);
		assert.equal(snap.fallback, false);
		assert.equal(r.system.speaks.length, 0, "nothing happens at the show");
		assert.equal(r.server.stops, stops);
		assert.deepEqual(r.notes, []);
		r.server.error("network");
		snap = r.c.snapshot();
		assert.equal(snap.engine, "system");
		assert.equal(snap.fallback, true);
		assert.equal(r.system.speaks.length, 1);
		assert.deepEqual(r.notes, [], "no Notice before the system voice starts");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK]);
		stopClean(r);
	});

	for (const when of ["before", "after"] as const) {
		t(`M1-c hidden phone, a stall, an engine error ${when} the limit: pending and paused, as before`, () => {
			const r = hiddenStall();
			listen(when === "before" ? stallLimit(r) - 1000 : stallLimit(r) + 1000);
			assert.equal(r.c.snapshot().fallbackPending, false);
			r.server.error("timeout");
			const snap = r.c.snapshot();
			assert.equal(snap.status, "paused");
			assert.equal(snap.pauseReason, "external");
			assert.equal(snap.fallbackPending, true);
			assert.equal(snap.fallback, false);
			assert.equal(r.system.speaks.length, 0);
			stopClean(r);
		});
	}

	t("M1-d a phone with the page shown: the watchdog falls back at the limit", () => {
		const r = fbRig({ mobile: true });
		play(r);
		r.server.end();
		r.server.stall(true);
		listen(stallLimit(r) - 1);
		assert.equal(r.system.speaks.length, 0);
		listen(1);
		assert.equal(r.system.speaks.length, 1);
		assert.equal(r.c.snapshot().fallback, true);
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK]);
		stopClean(r);
	});

	t("M1-e a computer with a hidden window and a stall: the system voice reads at the limit", () => {
		const r = fbRig();
		play(r);
		hide(true);
		r.server.end();
		r.server.stall(true);
		listen(stallLimit(r) - 1);
		assert.equal(r.system.speaks.length, 0);
		listen(1);
		assert.equal(r.system.speaks.length, 1, "a computer reads on in a hidden window");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.equal(r.c.snapshot().status, "playing");
		assert.deepEqual(r.notes, [NOTICE_NETWORK]);
		stopClean(r);
	});
});

/* ── Lead rulings 4: M3 ───────────────────────────────────────────────── */

describe("speed presses: M3 Speed up and Slow down step from the speed that is heard, in every session", () => {
	/** A play session on an engine of the given source and speed range, at a saved speed. */
	function reading(source: VoiceSource, rate: number, range: { min: number; max: number }, opts: { mobile?: boolean; os?: "mac" | "ios" } = {}): FbRig & { engine: FakeEngine } {
		const r = fbRig({ source, ...opts });
		const engine = source === "system" ? new FakeEngine("system") : r.server;
		engine.capsValue = { ...engine.capsValue, rate: range };
		r.engineRef.current = r.engine = engine;
		r.device.data.rate = rate;
		r.c.userToggle();
		engine.start();
		return { ...r, engine };
	}

	t("M3 source system on an iPhone that reads 0.5 to 2, saved 2.5: one Slow down saves 1.9 and is heard at 1.9", () => {
		const r = reading("system", 2.5, { min: 0.5, max: 2 }, { mobile: true, os: "ios" });
		assert.equal(r.engine.last.req.rate, 2, "the system voice reads the saved 2.5 at 2");
		const speaks = r.engine.speaks.length;
		r.c.userNudgeRate(-1);
		listen(250);
		assert.equal(r.device.data.rate, 1.9, "the first Slow down steps down from the heard 2");
		assert.deepEqual(r.engine.rates, [1.9]);
		assert.equal(r.engine.speaks.length, speaks + 1, "the sentence restarts at 1.9");
		assert.equal(r.engine.last.req.rate, 1.9);
		assert.equal(r.c.snapshot().fallback, false);
		stopClean(r);
	});

	t("M3 source system on an iPhone, saved 2.5: Speed up saves nothing and restarts nothing", () => {
		const r = reading("system", 2.5, { min: 0.5, max: 2 }, { mobile: true, os: "ios" });
		const speaks = r.engine.speaks.length;
		r.c.userNudgeRate(1);
		listen(250);
		assert.equal(r.device.data.rate, 2.5, "the saved speed stays");
		assert.deepEqual(r.engine.rates, []);
		assert.equal(r.engine.speaks.length, speaks, "no restart for nothing");
		stopClean(r);
	});

	t("M3 guard: a server session at 1.0: Speed up saves 1.1", () => {
		const r = reading("openrouter", 1, { min: 0.5, max: 3 });
		r.c.userNudgeRate(1);
		listen(250);
		assert.equal(r.device.data.rate, 1.1);
		assert.deepEqual(r.engine.rates, [1.1]);
		stopClean(r);
	});

	t("M3 guard: a server session at 3.0: Speed up saves nothing; at 0.5 Slow down saves nothing", () => {
		const fast = reading("openrouter", 3, { min: 0.5, max: 3 });
		fast.c.userNudgeRate(1);
		listen(250);
		assert.equal(fast.device.data.rate, 3);
		assert.deepEqual(fast.engine.rates, []);
		fast.c.userStop();
		for (const c of made.splice(0)) c.unload();
		const slow = reading("openrouter", 0.5, { min: 0.5, max: 3 });
		slow.c.userNudgeRate(-1);
		listen(250);
		assert.equal(slow.device.data.rate, 0.5);
		assert.deepEqual(slow.engine.rates, []);
		stopClean(slow);
	});

	t("M3 guard: source system on a computer at 1.45: Slow down saves 1.35", () => {
		const r = reading("system", 1.45, { min: 0.5, max: 3 });
		r.c.userNudgeRate(-1);
		listen(250);
		assert.equal(r.device.data.rate, 1.35);
		assert.deepEqual(r.engine.rates, [1.35]);
		stopClean(r);
	});
});

/* ── Review r3 repairs, batch 1 ───────────────────────────────────────── */

describe("fallback: review r3 repairs, batch 1", () => {
	/** A phone: play on the shown page, hide it, and let the server voice wait for its second chunk. */
	function hiddenStall(): FbRig {
		const r = fbRig({ mobile: true });
		play(r);
		hide(true);
		r.server.end();
		r.server.stall(true);
		return r;
	}

	t("r3-TEST-2 M1 no re-arm: a stall past the limit on a hidden phone, the page shown, one more full limit: still waiting on the server voice", () => {
		const r = hiddenStall();
		const limit = stallLimit(r);
		listen(limit + 1000);
		hide(false);
		const stops = r.server.stops;
		listen(limit + 5000);
		const snap = r.c.snapshot();
		assert.equal(snap.status, "playing");
		assert.equal(snap.engine, "server");
		assert.equal(snap.stalled, true, "the spinner stays");
		assert.equal(snap.fallback, false);
		assert.equal(snap.fallbackPending, false);
		assert.equal(r.system.speaks.length, 0, "no watchdog was armed again");
		assert.equal(r.server.stops, stops, "the waiting request is not stopped");
		assert.equal(r.server.hushes, 0);
		stopClean(r);
	});

	t("r3-CODE-U1 M1 a phone whose page is hidden when the stall starts and shown before the limit falls back at the limit", () => {
		const r = hiddenStall();
		const limit = stallLimit(r);
		listen(limit - 1000);
		hide(false);
		listen(999);
		assert.equal(r.system.speaks.length, 0, "not before the limit");
		listen(1);
		assert.equal(r.system.speaks.length, 1, "the page is shown at the limit: the system voice reads");
		assert.equal(r.c.snapshot().fallback, true);
		assert.equal(r.c.snapshot().fallbackPending, false);
		r.system.start();
		assert.equal(r.c.snapshot().status, "playing");
		assert.deepEqual(r.notes, [NOTICE_NETWORK]);
		stopClean(r);
	});

	t("r3-TEST-4 F1 source system on an iPhone that reads 0.5 to 2, saved 2.5, no fallback: choosing 2 sets 2 on the engine and restarts", () => {
		const r = fbRig({ source: "system", mobile: true, os: "ios" });
		const engine = new FakeEngine("system");
		engine.capsValue = { ...engine.capsValue, rate: { min: 0.5, max: 2 } };
		r.engineRef.current = r.engine = engine;
		r.device.data.rate = 2.5;
		r.c.userToggle();
		engine.start();
		assert.equal(engine.last.req.rate, 2);
		const speaks = engine.speaks.length;
		r.ui.act.setRate(2);
		listen(250);
		assert.equal(r.device.data.rate, 2, "2 is saved");
		assert.deepEqual(engine.rates, [2], "the engine gets the chosen speed, as before the fallback existed");
		assert.equal(engine.speaks.length, speaks + 1, "the sentence restarts");
		assert.equal(r.c.snapshot().fallback, false);
		stopClean(r);
	});

	t("r3-TEST-5 M3 with no play session the old line stays: Speed up from 1.0 saves 1.1, Slow down from 1.0 saves 0.9", () => {
		const r = fbRig();
		assert.equal(r.c.snapshot().status, "idle");
		r.device.data.rate = 1;
		r.c.userNudgeRate(1);
		assert.equal(r.device.data.rate, 1.1);
		r.device.data.rate = 1;
		r.c.userNudgeRate(-1);
		assert.equal(r.device.data.rate, 0.9);
		assert.equal(r.c.snapshot().status, "idle", "a press starts nothing");
		assert.deepEqual(r.server.rates, []);
		assert.equal(r.server.speaks.length, 0);
	});

	t("r3-TEST-6 M3 Slow down during a fallback steps inside both ranges: a chosen voice of 0.5 to 2, a system voice of 0.5 to 3, saved 2.5, saves 1.9", () => {
		// The real engines never give the system voice a wider range than the OpenRouter voice; fakes pin the intersection.
		const r = fbRig();
		r.server.capsValue = { ...r.server.capsValue, rate: { min: 0.5, max: 2 } };
		r.device.data.rate = 2.5;
		fallBackNetwork(r);
		assert.equal(r.c.snapshot().engine, "system");
		r.c.userNudgeRate(-1);
		listen(250);
		assert.equal(r.device.data.rate, 1.9, "the step starts at the top of the shown range, 2");
		assert.deepEqual(r.system.rates, [1.9]);
		stopClean(r);
	});
});

/* ── Review r3 repairs, batch 2 ───────────────────────────────────────── */

describe("fallback: review r3 repairs, batch 2", () => {
	/** A phone: play on the shown page, hide it, and let the server voice wait for its second chunk. */
	function hiddenStall(): FbRig {
		const r = fbRig({ mobile: true });
		play(r);
		hide(true);
		r.server.end();
		r.server.stall(true);
		return r;
	}

	/** A play session on an engine of the given source and speed range, at a saved speed. */
	function reading(source: VoiceSource, rate: number, range: { min: number; max: number }, opts: { mobile?: boolean; os?: "mac" | "ios" } = {}): FbRig & { engine: FakeEngine } {
		const r = fbRig({ source, ...opts });
		const engine = source === "system" ? new FakeEngine("system") : r.server;
		engine.capsValue = { ...engine.capsValue, rate: range };
		r.engineRef.current = r.engine = engine;
		r.device.data.rate = rate;
		r.c.userToggle();
		engine.start();
		return { ...r, engine };
	}

	t("r3-CODE-U2 M1 hidden phone: after a watchdog that did nothing, pause and play on the lock screen; the new stall waits too, not pending", () => {
		const r = hiddenStall();
		listen(stallLimit(r) + 1000);
		assert.equal(r.c.snapshot().fallbackPending, false);
		r.c.userToggle();
		assert.equal(r.c.snapshot().status, "paused");
		const speaks = r.server.speaks.length;
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server", "play on the lock screen asks the server voice");
		assert.equal(r.server.speaks.length, speaks + 1);
		r.server.stall(true);
		const stops = r.server.stops;
		listen(stallLimit(r) + 5000);
		const snap = r.c.snapshot();
		assert.equal(snap.status, "loading", "still waiting for the first clip after play, not paused");
		assert.equal(snap.stalled, true, "the spinner stays");
		assert.equal(snap.fallbackPending, false, "the new watchdog does nothing behind the hidden page too");
		assert.equal(snap.fallback, false);
		assert.equal(r.system.speaks.length, 0);
		assert.equal(r.server.stops, stops, "the waiting request is not stopped");
		r.server.start();
		assert.equal(r.c.snapshot().status, "playing");
		assert.equal(r.c.snapshot().stalled, false);
		assert.equal(r.c.snapshot().engine, "server", "the late clip reads on");
		assert.deepEqual(r.notes, []);
		stopClean(r);
	});

	t("r3-CODE-U3 M3 source system on an iPhone that reads 0.5 to 2, paused at a saved 2.5: Slow down saves 1.9 and play reads at 1.9", () => {
		const r = reading("system", 2.5, { min: 0.5, max: 2 }, { mobile: true, os: "ios" });
		r.c.userToggle();
		assert.equal(r.c.snapshot().status, "paused");
		r.c.userNudgeRate(-1);
		listen(250);
		assert.equal(r.device.data.rate, 1.9, "the first Slow down steps down from the heard 2");
		assert.equal(r.c.snapshot().status, "paused", "a press does not start a paused session");
		r.c.userToggle();
		r.engine.start();
		assert.equal(r.c.snapshot().status, "playing");
		assert.equal(r.engine.last.req.rate, 1.9, "play reads at the new speed");
		stopClean(r);
	});

	t("r3-CODE-U4 M3 source local, an engine that reads 0.5 to 2, saved 2.5: Slow down saves 1.9 and is heard at 1.9; Speed up from 2.5 saves nothing", () => {
		const r = reading("local", 2.5, { min: 0.5, max: 2 });
		assert.equal(r.engine.last.req.rate, 2, "the engine reads the saved 2.5 at 2");
		const speaks = r.engine.speaks.length;
		r.c.userNudgeRate(1);
		listen(250);
		assert.equal(r.device.data.rate, 2.5, "Speed up at the top of the heard range saves nothing");
		assert.deepEqual(r.engine.rates, []);
		assert.equal(r.engine.speaks.length, speaks, "and restarts nothing");
		r.c.userNudgeRate(-1);
		listen(250);
		assert.equal(r.device.data.rate, 1.9);
		assert.deepEqual(r.engine.rates, [1.9]);
		assert.equal(r.engine.speaks.length, speaks + 1, "the sentence restarts at 1.9");
		assert.equal(r.engine.last.req.rate, 1.9);
		assert.equal(r.c.snapshot().fallback, false);
		stopClean(r);
	});

	t("r3-CODE-U5 M3 the comma and period keys on an iPhone whose system voice reads 0.5 to 2, saved 2.5: period saves nothing; comma saves 1.9, heard at 1.9", () => {
		const r = reading("system", 2.5, { min: 0.5, max: 2 }, { mobile: true, os: "ios" });
		const speaks = r.engine.speaks.length;
		assert.equal(r.c.handleKey(keyEvent("."), false), true);
		listen(250);
		assert.equal(r.device.data.rate, 2.5, "Speed up at the heard top saves nothing");
		assert.deepEqual(r.engine.rates, []);
		assert.equal(r.engine.speaks.length, speaks);
		assert.equal(r.c.handleKey(keyEvent(","), false), true);
		listen(250);
		assert.equal(r.device.data.rate, 1.9);
		assert.deepEqual(r.engine.rates, [1.9]);
		assert.equal(r.engine.speaks.length, speaks + 1);
		assert.equal(r.engine.last.req.rate, 1.9);
		stopClean(r);
	});
});

/* ── Review r3 repairs, batch 3 ───────────────────────────────────────── */

describe("speed presses: review r3 repairs, batch 3", () => {
	t("r3-OWNER-U3 M3 source system on an iPhone that reads 0.5 to 2, paused at a saved 2.5: Speed up saves nothing and play reads at 2", () => {
		const r = fbRig({ source: "system", mobile: true, os: "ios" });
		const engine = new FakeEngine("system");
		engine.capsValue = { ...engine.capsValue, rate: { min: 0.5, max: 2 } };
		r.engineRef.current = r.engine = engine;
		r.device.data.rate = 2.5;
		r.c.userToggle();
		engine.start();
		r.c.userToggle();
		assert.equal(r.c.snapshot().status, "paused");
		r.c.userNudgeRate(1);
		listen(250);
		assert.equal(r.device.data.rate, 2.5, "the saved speed stays");
		assert.deepEqual(engine.rates, []);
		assert.equal(r.c.snapshot().status, "paused", "a press does not start a paused session");
		r.c.userToggle();
		engine.start();
		assert.equal(r.c.snapshot().status, "playing");
		assert.equal(engine.last.req.rate, 2, "play reads the saved 2.5 at 2, as before the press");
		stopClean(r);
	});
});

/* ── Lead rulings 4: M2 ───────────────────────────────────────────────── */

describe("fallback: M2 one Notice for each different text; a changed setup starts again", () => {
	/** A return to the server voice after a probe found it; the server voice then speaks. */
	async function returnNow(r: FbRig): Promise<void> {
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
	}

	t("M2-a network, a return, credit: two Notices in that order; a third network failure with nothing changed shows none", async () => {
		const r = fbRig({ mobile: true });
		fallBackNetwork(r);
		listen(60_000);
		await returnNow(r);
		r.server.error("credit");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_CREDIT]);
		// P on the lock screen parks the refused fallback and the server voice reads.
		hide(true);
		r.c.userToggle();
		r.server.start();
		hide(false);
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_CREDIT], "no third Notice");
		stopClean(r);
	});

	t("M2-b auth, then a new key that is also refused: the key text twice", () => {
		const r = fbRig();
		play(r);
		r.server.error("auth");
		r.system.start();
		r.fb.config = "key-2";
		r.device.update({ openrouterKeyId: "another-key" });
		assert.equal(r.c.snapshot().engine, "server");
		r.server.error("auth");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_KEY, NOTICE_KEY]);
		stopClean(r);
	});

	t("M2-b auth, then a new key, then a network failure: the key text, then the network text", () => {
		const r = fbRig();
		play(r);
		r.server.error("auth");
		r.system.start();
		r.fb.config = "key-2";
		r.device.update({ openrouterKeyId: "another-key" });
		r.server.error("network");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_KEY, NOTICE_NETWORK]);
		stopClean(r);
	});

	t("M2-c a model change during a fallback, then the same failure: its text shows again", () => {
		const r = fbRig();
		fallBackNetwork(r);
		r.fb.config = "key-1-other-model";
		r.host.settingsValue.openrouterModel = "other/model";
		r.c.settingsChanged();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.error("network");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_NETWORK]);
		stopClean(r);
	});

	t("M2-d a reload in place after a network Notice: the same failure shows nothing, a credit failure its text", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		r.c.suspend();
		r.c.resume();
		await flush();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.error("network");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK], "the reload keeps the texts shown");
		listen(60_000);
		await returnNow(r);
		r.server.error("credit");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_CREDIT]);
		stopClean(r);
	});

	t("M2-e a fallback that waits for the page with a text already shown: the tap reads with the system voice and shows nothing", async () => {
		const r = fbRig({ mobile: true });
		fallBackNetwork(r);
		listen(60_000);
		await returnNow(r);
		hide(true);
		r.server.error("network");
		assert.equal(r.c.snapshot().fallbackPending, true);
		hide(false);
		const notes = r.notes.slice();
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.equal(r.c.snapshot().status, "playing");
		assert.deepEqual(r.notes, notes, "no second network Notice");
		assert.equal(notes.filter((n) => n === NOTICE_NETWORK).length, 1);
		stopClean(r);
	});

	/** The fallback Notice texts shown so far, without the pause texts. */
	function fallbackNotes(r: FbRig): string[] {
		return r.notes.filter((n) => n.endsWith("Reading with the system voice."));
	}

	t("M2-f no hidden case: a refused key that waited for the page, a reload, then a network failure on the tap shows the network text", async () => {
		const r = fbRig({ mobile: true });
		play(r);
		hide(true);
		r.server.error("auth");
		assert.equal(r.c.snapshot().fallbackPending, true, "the key fallback waits for the page");
		assert.deepEqual(fallbackNotes(r), [], "the system voice did not start: no Notice");
		r.c.suspend();
		r.c.resume();
		await flush();
		hide(false);
		const speaks = r.server.speaks.length;
		r.c.userToggle();
		assert.equal(r.server.speaks.length, speaks + 1, "the tap tries the server voice");
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		assert.deepEqual(fallbackNotes(r), [], "not before the system voice starts");
		r.system.start();
		assert.deepEqual(fallbackNotes(r), [NOTICE_NETWORK]);
		listen(600_000);
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 0, "the refusal still stands: no return");
		stopClean(r);
	});

	t("M2-g after the flow of F29 S27, a second reload and the same network failure show nothing; a third reload and a refused key show nothing", async () => {
		const r = fbRig();
		play(r);
		r.server.error("auth");
		r.system.start();
		r.c.suspend();
		r.c.resume();
		await flush();
		r.server.error("network");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_KEY, NOTICE_NETWORK]);
		r.c.suspend();
		r.c.resume();
		await flush();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_KEY, NOTICE_NETWORK], "no third Notice");
		r.c.suspend();
		r.c.resume();
		await flush();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.error("auth");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_KEY, NOTICE_NETWORK], "the key text was shown in this play session");
		stopClean(r);
	});

	t("M2 N3 a fallback parked before its system voice starts leaves no due Notice: the server voice reads on silently, a later cause shows its own text", () => {
		const r = fbRig({ mobile: true });
		play(r);
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		// The system voice has not started. The phone hides; P on the lock screen parks the fallback.
		hide(true);
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		hide(false);
		assert.deepEqual(fallbackNotes(r), [], "no Notice when the server voice starts");
		r.server.error("credit");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(fallbackNotes(r), [NOTICE_CREDIT]);
		stopClean(r);
	});

	t("M2-i a new play session starts with nothing shown: stop, play again, the same failure shows its text again", () => {
		const r = fbRig();
		fallBackNetwork(r);
		assert.deepEqual(r.notes, [NOTICE_NETWORK]);
		r.c.userStop();
		play(r);
		assert.equal(r.c.snapshot().engine, "server");
		r.server.error("network");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_NETWORK]);
		stopClean(r);
	});
});

describe("fallback: review r4 repairs, batch 1", () => {
	/** A probe finds the server voice after 60 s of listening; it reads again at the end of the system sentence. */
	async function returnNow(r: FbRig): Promise<void> {
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
	}

	function fallbackNotes(r: FbRig): string[] {
		return r.notes.filter((n) => n.endsWith("Reading with the system voice."));
	}

	// r4-CODE-1, r4-TEST-6: a change made after a return, while no fallback is on, forgets the texts too (M2).
	t("r4-CODE-1 network Notice, a return, a model change, the same network failure: its text shows again", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		await returnNow(r);
		r.fb.config = "key-1-other-model";
		r.host.settingsValue.openrouterModel = "other/model";
		r.c.settingsChanged();
		r.server.start();
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_NETWORK]);
		stopClean(r);
	});

	t("r4-CODE-1 network Notice, a return, a new key while the server voice reads, the same network failure: its text shows again", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		await returnNow(r);
		r.fb.config = "key-2";
		r.device.update({ openrouterKeyId: "another-key" });
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_NETWORK]);
		stopClean(r);
	});

	t("r4-CODE-1 busy Notice, a return, the secret pasted again under the same key id, busy again: its text shows again", async () => {
		const r = fbRig();
		play(r);
		r.server.error("rate");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_BUSY]);
		listen(60_000);
		await returnNow(r);
		r.fb.config = "key-1-pasted-again";
		r.server.error("rate");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_BUSY, NOTICE_BUSY]);
		stopClean(r);
	});

	t("r4-CODE-1 guard: network Notice, a return, nothing changed, the same network failure: no second Notice", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		await returnNow(r);
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK]);
		stopClean(r);
	});

	// r4-TEST-1: the reset reached from the tick's probe (startProbe) forgets the texts.
	t("r4-TEST-1 a key pasted again under the same id while the system voice reads, refused again: the key text again", () => {
		const r = fbRig();
		play(r);
		r.server.error("auth");
		r.system.start();
		r.fb.config = "key-1-corrected";
		listen(60_000);
		assert.equal(r.c.snapshot().engine, "server");
		r.server.error("auth");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_KEY, NOTICE_KEY]);
		stopClean(r);
	});

	// r4-TEST-2: the resets reached from fallBack and from resumePlayback forget the texts.
	t("r4-TEST-2 a phone: auth parked on the lock screen, the key pasted under the same id, refused again: the key text again", () => {
		const r = fbRig({ mobile: true });
		play(r);
		r.server.error("auth");
		r.system.start();
		hide(true);
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		hide(false);
		r.fb.config = "key-1-corrected";
		r.server.error("auth");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_KEY, NOTICE_KEY]);
		stopClean(r);
	});

	t("r4-TEST-2 auth, pause, the key pasted under the same id, play, refused again: the key text again", () => {
		const r = fbRig();
		play(r);
		r.server.error("auth");
		r.system.start();
		r.c.userToggle();
		assert.equal(r.c.snapshot().status, "paused");
		r.fb.config = "key-1-corrected";
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		r.server.error("auth");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_KEY, NOTICE_KEY]);
		stopClean(r);
	});

	// r4-TEST-3: the shown texts are keyed by the text, not by the error kind or the cause.
	t("r4-TEST-3 busy, a return, then the daily limit: the daily text shows", async () => {
		const r = fbRig();
		play(r);
		r.server.fail({ kind: "rate", message: "", status: 429 });
		r.system.start();
		await returnNow(r);
		r.server.fail({
			kind: "rate", message: "The free daily limit for this voice model is used up.", status: 429, daily: true,
		});
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_BUSY, NOTICE_DAILY]);
		stopClean(r);
	});

	t("r4-TEST-3 a phone: auth parked on the lock screen, the server voice reads, then credit: the credit text shows", () => {
		const r = fbRig({ mobile: true });
		play(r);
		r.server.error("auth");
		r.system.start();
		hide(true);
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		hide(false);
		r.server.error("credit");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_KEY, NOTICE_CREDIT]);
		stopClean(r);
	});

	t("r4-TEST-3 network, a return, then a timeout: the same text, no second Notice", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		await returnNow(r);
		r.server.error("timeout");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK]);
		stopClean(r);
	});

	// r4-TEST-4: no limit on how many different texts one session shows.
	t("r4-TEST-4 a phone: network, a return, credit, a park, auth: all three texts show", async () => {
		const r = fbRig({ mobile: true });
		fallBackNetwork(r);
		await returnNow(r);
		r.server.error("credit");
		r.system.start();
		hide(true);
		r.c.userToggle();
		r.server.start();
		hide(false);
		r.server.error("auth");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_CREDIT, NOTICE_KEY]);
		stopClean(r);
	});

	// r4-TEST-5: a source change to one without a fallback clears the shown texts too (N1).
	t("r4-TEST-5 network Notice, the source to system and back to openrouter, the same failure: its text shows again", () => {
		const r = fbRig();
		fallBackNetwork(r);
		r.engineRef.current = r.system;
		r.device.update({ source: "system" });
		assert.equal(r.c.snapshot().fallback, false);
		r.engineRef.current = r.server;
		r.device.update({ source: "openrouter" });
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_NETWORK]);
		stopClean(r);
	});

	// r4-TEST-7 (N4-h): the one-tap retry branch of systemFailed keeps the Notice due and unrecorded.
	t("r4-TEST-7 a phone: the system voice fails before it starts, the tap starts it: the Notice then, once", () => {
		const r = fbRig({ mobile: true });
		play(r);
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.error("network");
		assert.equal(r.c.snapshot().status, "paused");
		assert.deepEqual(fallbackNotes(r), []);
		r.c.userToggle();
		r.system.start();
		assert.equal(r.c.snapshot().status, "playing");
		assert.deepEqual(fallbackNotes(r), [NOTICE_NETWORK]);
		stopClean(r);
	});
});

describe("fallback: review r4 repairs, batch 2", () => {
	/** The server voice has sent its clip and the next one does not come: the watchdog falls back. */
	function stallFallBack(r: FbRig): void {
		r.server.stall(true);
		listen(stallLimit(r));
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
	}

	/** A probe finds the server voice after 60 s of listening; it reads again at the end of the system sentence. */
	async function returnNow(r: FbRig): Promise<void> {
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
	}

	// r4-CODE-U3: the stall watchdog as the trigger of a second fallback with the same text in one session.
	t("r4-CODE-U3 the watchdog twice with a return between, nothing changed: one Notice", async () => {
		const r = fbRig();
		play(r);
		r.server.end();
		stallFallBack(r);
		await returnNow(r);
		stallFallBack(r);
		assert.deepEqual(r.notes, [NOTICE_NETWORK]);
		stopClean(r);
	});

	t("r4-CODE-U3 the watchdog, a return, a model change, the watchdog again: its text shows again", async () => {
		const r = fbRig();
		play(r);
		r.server.end();
		stallFallBack(r);
		await returnNow(r);
		r.fb.config = "key-1-other-model";
		r.host.settingsValue.openrouterModel = "other/model";
		r.c.settingsChanged();
		r.server.start();
		stallFallBack(r);
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_NETWORK]);
		stopClean(r);
	});
});

describe("fallback: review g1 repairs, batch 1", () => {
	/** A probe finds the server voice after 60 s of listening; it reads again at the end of the system sentence. */
	async function returnNow(r: FbRig): Promise<void> {
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
	}

	/** A new model in the settings while the server voice reads. */
	function model(r: FbRig, config: string, name: string): void {
		r.fb.config = config;
		r.host.settingsValue.openrouterModel = name;
		r.c.settingsChanged();
		r.server.start();
	}

	// g1-CODE-1, g1-CODE-U3: after a return, a key changed and changed back forgets the texts, as during a fallback.
	t("g1-CODE-1 network Notice, a return, the key to another id and back, the same failure: its text shows again", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		await returnNow(r);
		r.fb.config = "key-2";
		r.device.update({ openrouterKeyId: "another-key" });
		r.server.start();
		r.fb.config = "key-1";
		r.device.update({ openrouterKeyId: "" });
		r.server.start();
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_NETWORK]);
		stopClean(r);
	});

	// g1-TEST-1: the same through a model changed and changed back.
	t("g1-TEST-1 network Notice, a return, another model and back, the same failure: its text shows again", async () => {
		const r = fbRig();
		const first = r.host.settingsValue.openrouterModel;
		fallBackNetwork(r);
		await returnNow(r);
		model(r, "key-1-other-model", "other/model");
		model(r, "key-1", first);
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_NETWORK]);
		stopClean(r);
	});

	// g1-CODE-U1: a change after a return, then a failure that waits for the page: the tap shows the text.
	t("g1-CODE-U1 a phone: network Notice, a return, a model change, the same failure on a hidden page; the tap shows its text", async () => {
		const r = fbRig({ mobile: true });
		fallBackNetwork(r);
		await returnNow(r);
		model(r, "key-1-other-model", "other/model");
		hide(true);
		r.server.error("network");
		assert.equal(r.c.snapshot().fallbackPending, true);
		assert.deepEqual(r.notes, [NOTICE_NETWORK], "no Notice while the system voice cannot start");
		hide(false);
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes.filter((n) => n.endsWith("system voice.")), [NOTICE_NETWORK, NOTICE_NETWORK]);
		stopClean(r);
	});

	// g1-CODE-U2: a change after a return, then a reload in place: the reload keeps that the texts were forgotten.
	t("g1-CODE-U2 network Notice, a return, a model change, a reload in place, the same failure: its text shows again", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		await returnNow(r);
		model(r, "key-1-other-model", "other/model");
		r.c.suspend();
		r.c.resume();
		await flush();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_NETWORK]);
		stopClean(r);
	});

	// g1-TEST-U1: a reload in place, then the secret pasted again under the same id (no settings event): the
	// failure's own config check is the only one that sees it.
	t("g1-TEST-U1 network Notice, a reload in place, the secret pasted again, the same failure: its text shows again", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		r.c.suspend();
		r.c.resume();
		await flush();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		r.fb.config = "key-1-pasted-again";
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_NETWORK]);
		stopClean(r);
	});

	// g1-TEST-2: the reset reached from resumePlayback alone. Offline at the tap, the probe's config check does
	// not run, so only the resume's check sees the pasted key: the refused fallback ends, and the offline tap
	// falls back again with the network text.
	t("g1-TEST-2 auth, pause, the key pasted under the same id, offline, play: the network text shows", () => {
		const r = fbRig();
		play(r);
		r.server.error("auth");
		r.system.start();
		r.c.userToggle();
		assert.equal(r.c.snapshot().status, "paused");
		r.fb.config = "key-1-corrected";
		r.fb.onlineValue = false;
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_KEY, NOTICE_NETWORK]);
		r.fb.onlineValue = true;
		stopClean(r);
	});
});

describe("g2 repair: a return, then changes outside a fallback", () => {
	async function returnNow(r: FbRig): Promise<void> {
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
	}

	function sourceRoundTrip(r: FbRig): void {
		r.engineRef.current = r.system;
		r.device.update({ source: "system" });
		r.system.start();
		r.engineRef.current = r.server;
		r.device.update({ source: "openrouter" });
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
	}

	function keyReads(r: FbRig): number {
		return r.fb.calls.filter((c) => c === "configKey").length;
	}

	t("g2-CODE-1 after a return, source to system and back, the same failure: its text shows again", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		await returnNow(r);
		sourceRoundTrip(r);
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_NETWORK]);
		stopClean(r);
	});

	t("g2-CODE-1 after a return, source to system and back, a network failure: the first probe comes after 60 s", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		await returnNow(r);
		sourceRoundTrip(r);
		r.server.error("network");
		r.system.start();
		const probes = r.fb.probes.length;
		listen(60_000);
		assert.equal(r.fb.probes.length, probes + 1, "the returns of the earlier openrouter period were cleared");
		stopClean(r);
	});

	t("g2-CODE-U1 after a return, a model changed and changed back while paused, then play and the same failure: its text shows again", async () => {
		const r = fbRig();
		const first = r.host.settingsValue.openrouterModel;
		fallBackNetwork(r);
		await returnNow(r);
		r.c.userToggle();
		assert.equal(r.c.snapshot().status, "paused");
		r.fb.config = "key-1-other"; r.host.settingsValue.openrouterModel = "other/m"; r.c.settingsChanged();
		r.fb.config = "key-1"; r.host.settingsValue.openrouterModel = first; r.c.settingsChanged();
		r.c.userToggle();
		r.server.start();
		r.server.error("network");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_NETWORK]);
		stopClean(r);
	});

	t("g2-CODE-U2 a session without a fallback reads no config key on a model or device change", () => {
		const r = fbRig({ source: "local" });
		play(r);
		const before = keyReads(r);
		r.host.settingsValue.openrouterModel = "other/m"; r.c.settingsChanged();
		r.device.update({ useStream: !r.device.data.useStream });
		assert.equal(keyReads(r), before);
		stopClean(r);
	});

	t("g2-CODE-U3 after a return, a change of the voices (not in the config key): the same failure shows nothing", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		await returnNow(r);
		r.host.settingsValue.openrouterVoices = { ...(r.host.settingsValue.openrouterVoices ?? {}), en: "x" };
		r.c.settingsChanged();
		r.server.start();
		r.server.error("network");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK]);
		stopClean(r);
	});

	t("g2-TEST-U1 outside a fallback the secret is read once by a model change and not at all by a rate change", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		await returnNow(r);
		const before = keyReads(r);
		r.host.settingsValue.openrouterModel = "other/m"; r.c.settingsChanged();
		assert.equal(keyReads(r) - before, 1, "one read for a model change");
		const mid = keyReads(r);
		r.device.update({ rate: r.device.data.rate + 0.1 });
		assert.equal(keyReads(r) - mid, 0, "no read for a rate change");
		stopClean(r);
	});
});

describe("g3 repair: a source change to one without a fallback clears the whole fallback", () => {
	async function returnNow(r: FbRig): Promise<void> {
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
	}
	function sourceRoundTrip(r: FbRig): void {
		r.engineRef.current = r.system;
		r.device.update({ source: "system" });
		r.system.start();
		r.engineRef.current = r.server;
		r.device.update({ source: "openrouter" });
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
	}

	t("g3-CODE-1 a system voice that failed before it started, then the source system reads and back: the next network failure reads with the system voice", () => {
		const r = fbRig();
		play(r);
		r.server.error("network");
		r.system.error("engine");
		assert.equal(r.c.snapshot().status, "paused");
		assert.ok(!r.notes.includes(NOTICE_NETWORK), "the system voice never started: no fallback Notice");
		r.c.userToggle();
		r.server.start();
		sourceRoundTrip(r);
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system", "nothing of the old fallback applies after a source change");
		stopClean(r);
	});

	t("g3-CODE-1b a system voice that started and then failed, then the source system reads and back: the next network failure reads with the system voice", () => {
		const r = fbRig();
		play(r);
		r.server.error("network");
		r.system.start();
		r.system.error("engine");
		assert.equal(r.c.snapshot().status, "paused");
		r.c.userToggle();
		r.server.start();
		sourceRoundTrip(r);
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		stopClean(r);
	});

	t("g3-TEST-1a a return, a key change (texts forgotten, returns kept), source to system and back, a network failure: the probe comes after 60 s", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		await returnNow(r);
		r.fb.config = "key-2";
		r.device.update({ openrouterKeyId: "another-key" });
		r.server.start();
		sourceRoundTrip(r);
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		const probes = r.fb.probes.length;
		listen(60_000);
		assert.equal(r.fb.probes.length, probes + 1, "the doubled wait of the earlier return was cleared");
		stopClean(r);
	});

	t("g3-TEST-1b a return that held 10 minutes (returns cleared, texts kept), source to system and back, the same failure: its text shows again", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		await returnNow(r);
		listen(600_000);
		sourceRoundTrip(r);
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_NETWORK]);
		stopClean(r);
	});

	t("g3-TEST-2 three returns (the limit), source to system and back, a network failure: a probe after 60 s", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		for (const wait of [60_000, 120_000, 240_000]) {
			if (wait > 60_000) {
				r.server.error("network");
				r.system.start();
			}
			listen(wait);
			r.fb.lastProbe.resolve("ok");
			await flush();
			r.system.end();
			assert.equal(r.c.snapshot().engine, "server");
			r.server.start();
		}
		sourceRoundTrip(r);
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		const probes = r.fb.probes.length;
		listen(60_000);
		assert.equal(r.fb.probes.length, probes + 1, "the return limit was cleared by the source change");
		stopClean(r);
	});
});

describe("h1 the fallback resets that a key or source change makes", () => {
	/** Source to the system voice and back to OpenRouter; the server voice reads again. */
	function roundTrip(r: FbRig): void {
		r.engineRef.current = r.system;
		r.device.update({ source: "system" });
		r.system.start();
		r.engineRef.current = r.server;
		r.device.update({ source: "openrouter" });
		assert.equal(r.c.snapshot().engine, "server");
	}

	/** A new key: a new secret id and a new fingerprint. */
	function newKey(r: FbRig): void {
		r.fb.config = "key-2";
		r.device.update({ openrouterKeyId: "another-key" });
	}

	t("h1-TEST-1 hidden phone, a network failure waits for the page; the key changes; the tap reads with the server voice", () => {
		const r = fbRig({ mobile: true });
		play(r);
		hide(true);
		r.server.error("network");
		assert.equal(r.c.snapshot().fallbackPending, true);
		hide(false);
		newKey(r);
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server", "a changed key tries the chosen voice");
		assert.equal(r.c.snapshot().fallbackPending, false);
		assert.equal(r.notes.includes(NOTICE_NETWORK), false, "no fallback Notice");
		stopClean(r);
	});

	t("h1-TEST-2 a refused key, a reload in place, a new key, then a network failure: a probe after 60 s", async () => {
		const r = fbRig();
		play(r);
		r.server.error("auth");
		r.system.start();
		r.c.suspend();
		r.c.resume();
		await flush();
		assert.equal(r.c.snapshot().engine, "server");
		newKey(r);
		r.server.start();
		r.server.error("network");
		r.system.start();
		assert.equal(r.c.snapshot().engine, "system");
		const probes = r.fb.probes.length;
		listen(60_000);
		assert.equal(r.fb.probes.length, probes + 1, "the new key cleared the refusal");
		stopClean(r);
	});

	t("h1-TEST-3a hidden phone, a network failure waits for the page; source to system and back; the tap reads with the server voice", () => {
		const r = fbRig({ mobile: true });
		play(r);
		hide(true);
		r.server.error("network");
		assert.equal(r.c.snapshot().fallbackPending, true);
		hide(false);
		r.engineRef.current = r.system;
		r.device.update({ source: "system" });
		r.engineRef.current = r.server;
		r.device.update({ source: "openrouter" });
		r.c.userToggle();
		assert.equal(r.c.snapshot().engine, "server", "the source change forgot the wait for the page");
		assert.equal(r.c.snapshot().fallbackPending, false);
		stopClean(r);
	});

	t("h1-TEST-3b out of credit, source to system and back, then a network failure: a probe after 60 s", () => {
		const r = fbRig();
		play(r);
		r.server.error("credit");
		r.system.start();
		roundTrip(r);
		r.server.start();
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		const probes = r.fb.probes.length;
		listen(60_000);
		assert.equal(r.fb.probes.length, probes + 1, "the refusal went with the source change");
		stopClean(r);
	});

	t("h1-TEST-4 a return, a key change during the next fallback, then a network failure: a probe after 60 s", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		r.server.error("network");
		r.system.start();
		newKey(r);
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		r.server.error("network");
		r.system.start();
		assert.equal(r.c.snapshot().engine, "system");
		const probes = r.fb.probes.length;
		listen(59_999);
		assert.equal(r.fb.probes.length, probes, "not before 60 s");
		listen(1);
		assert.equal(r.fb.probes.length, probes + 1, "the key change reset the returns and the doubled wait");
		stopClean(r);
	});

	t("h1-TEST-U1 a failed probe, source to system and back at once, a network failure: an online event probes within 15 s", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		listen(60_000);
		assert.equal(r.fb.probes.length, 1);
		r.fb.lastProbe.resolve("down");
		await flush();
		roundTrip(r);
		r.server.start();
		r.server.error("network");
		r.system.start();
		assert.equal(r.c.snapshot().engine, "system");
		r.fb.goOnline();
		assert.equal(r.fb.probes.length, 2, "the probe gap went with the source change");
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		stopClean(r);
	});
});

describe("h1 batch 2: a secret changed and changed back outside a fallback", () => {
	/** A probe finds the server voice after 60 s of listening; it reads again at the end of the system sentence. */
	async function returnNow(r: FbRig): Promise<void> {
		listen(60_000);
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
	}

	// h1-OWNER-U2: the secret alone changes under the same secret id, which sends no event. A setting outside
	// the config key that the listener changes while the new secret holds makes the controller read it; the
	// secret pasted back before the next failure then still counts as a change (O1).
	t("h1-OWNER-U2 network Notice, a return, the secret pasted under the same id, a system voice change, the secret back, the same failure: its text shows again", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		await returnNow(r);
		r.fb.config = "key-1-pasted-again";
		r.device.update({ systemVoices: { en: { name: "Daniel", lang: "en-GB" } } });
		assert.equal(r.c.snapshot().engine, "server");
		r.fb.config = "key-1";
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_NETWORK]);
		stopClean(r);
	});

	t("h1-OWNER-U2 network Notice, a return, the secret pasted under the same id, a voices change, the secret back, the same failure: its text shows again", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		await returnNow(r);
		r.fb.config = "key-1-pasted-again";
		r.host.settingsValue.openrouterVoices = { ...(r.host.settingsValue.openrouterVoices ?? {}), en: "x" };
		r.c.settingsChanged();
		r.server.start();
		r.fb.config = "key-1";
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK, NOTICE_NETWORK]);
		stopClean(r);
	});

	// The control: the system voice change alone is not part of the config key and forgets nothing (O2).
	t("h1-OWNER-U2 network Notice, a return, a system voice change alone, the same failure: nothing more", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		await returnNow(r);
		r.device.update({ systemVoices: { en: { name: "Daniel", lang: "en-GB" } } });
		assert.equal(r.c.snapshot().engine, "server");
		r.server.error("network");
		assert.equal(r.c.snapshot().engine, "system");
		r.system.start();
		assert.deepEqual(r.notes, [NOTICE_NETWORK]);
		stopClean(r);
	});
});

describe("h2 a key change during a fallback clears the counted returns", () => {
	/** A probe finds the server voice after `waitMs` of listening; the server voice reads again, then fails once more. */
	async function returnAndFailAgain(r: FbRig, waitMs: number): Promise<void> {
		const probes = r.fb.probes.length;
		listen(waitMs);
		assert.equal(r.fb.probes.length, probes + 1, "a probe after the wait");
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server");
		r.server.start();
		r.server.error("network");
		r.system.start();
		assert.equal(r.c.snapshot().engine, "system");
	}

	t("h2-TEST-1 three network returns, a key change during the fourth fallback, then a network failure: a probe after 60 s and the server voice reads", async () => {
		const r = fbRig();
		fallBackNetwork(r);
		await returnAndFailAgain(r, 60_000);
		await returnAndFailAgain(r, 120_000);
		await returnAndFailAgain(r, 240_000);
		const capped = r.fb.probes.length;
		listen(480_000);
		assert.equal(r.fb.probes.length, capped, "three counted returns: no more probes");
		r.fb.config = "key-2";
		r.device.update({ openrouterKeyId: "another-key" });
		assert.equal(r.c.snapshot().engine, "server", "a changed key tries the chosen voice");
		r.server.start();
		r.server.error("network");
		r.system.start();
		assert.equal(r.c.snapshot().engine, "system");
		const probes = r.fb.probes.length;
		listen(60_000);
		assert.equal(r.fb.probes.length, probes + 1, "the key change cleared the counted returns");
		r.fb.lastProbe.resolve("ok");
		await flush();
		r.system.end();
		assert.equal(r.c.snapshot().engine, "server", "the chosen voice comes back");
		stopClean(r);
	});
});
