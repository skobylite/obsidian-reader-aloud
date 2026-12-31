import "./helpers/controller-env";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ReadAloudController, activeReadAloud, readAloudSettingsChanged } from "../tts/controller";
import { playSample } from "../tts/sample";
import { fingerprint } from "../tts/text";
import { clock, fakeDocument } from "./helpers/controller-env";
import {
	FakeEngine, FakeHost, asFake, blockText, chunkId, fakeRange, flush, keyEvent, makeBlock, makeRig, makeSpines,
	type Rig,
} from "./helpers/controller-world";
import type { BlockDom } from "../tts/types";

/* ── Rig ──────────────────────────────────────────────────────────────── */

const made: ReadAloudController[] = [];

function controller(rig: Rig): ReadAloudController {
	const c = new ReadAloudController(rig.host, rig.deps);
	c.load();
	made.push(c);
	return c;
}

function setup(opts: Parameters<typeof makeRig>[0] = {}): Rig & { c: ReadAloudController } {
	const rig = makeRig(opts);
	return { ...rig, c: controller(rig) };
}

/** Fire onEnd for the current chunk, let promises settle, then onStart for the next one. */
async function next(rig: Rig, times = 1): Promise<void> {
	for (let i = 0; i < times; i++) {
		const before = rig.engine.speaks.length;
		rig.engine.end();
		await flush();
		if (rig.engine.speaks.length > before) rig.engine.start();
	}
}

function tick(ms: number): void {
	clock.tick(ms);
}

const cleanups: Array<() => void> = [];

/** A test with fake timers and a clean window: every controller is unloaded afterwards. */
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

/* ── Sanity of the fake book ──────────────────────────────────────────── */

t("fake book: the first speak is one 20-character sentence", () => {
	const r = setup();
	r.c.userToggle();
	assert.equal(r.engine.last.req.chunk.text, "X00a bbbb cccc dddd.");
	assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "a"));
	assert.equal(r.c.snapshot().planLength, 8);
});

/* ── Start from idle ──────────────────────────────────────────────────── */

describe("start from idle", () => {
	t("starts at the first sentence on the visible page, synchronously inside userToggle()", () => {
		const r = setup();
		r.host.page = 2;
		r.c.userToggle();
		assert.equal(r.engine.speaks.length, 1, "speak() must run inside the gesture");
		assert.equal(r.engine.primes, 1);
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 2, "a"));
		assert.equal(r.engine.last.req.fromChar, 0);
		assert.equal(r.engine.last.req.rate, 1);
		assert.equal(r.engine.last.req.volume, 1);
		const s = r.c.snapshot();
		assert.equal(s.status, "loading");
		assert.equal(s.owner, true);
		assert.equal(s.engine, "system");
		assert.equal(s.planSpine, 0);
		assert.deepEqual(s.wordPos, { spine: 0, blockKey: "b2", char: 0 });
		assert.equal(activeReadAloud(), r.c);
		assert.equal(r.c.active, true);
		assert.equal(r.c.busy, true);
	});

	t("paints the sentence at once, before the engine reports a start", () => {
		const r = setup();
		r.host.page = 1;
		r.c.userToggle();
		const last = r.painter.lastCall;
		assert.ok(last && last.kind === "paint");
		assert.deepEqual(last.sentence, { fake: true, spine: 0, key: "b1", start: 0, end: 20 });
		assert.equal(last.word, null);
	});

	t("the sentence that runs into the page when none starts on it", () => {
		const r = setup();
		// b0 covers pages 0 and 1, b1 starts on page 2.
		r.host.pageAt = (_spine, key) => (key === "b0" ? 0 : Number(key.slice(1)) + 1);
		r.host.page = 1;
		r.c.userToggle();
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "b"));
	});

	t("a live text selection: starts at its start and clears it", () => {
		const r = setup();
		const node = { fakeNode: true } as unknown as Node;
		r.host.selection = { startContainer: node, startOffset: 5 } as unknown as Range;
		r.deps.positionOf = (_blocks, n, offset) => (n === node ? { blockKey: "b2", char: 21 + offset } : null);
		const c = controller(r);
		c.userToggle();
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 2, "b"));
		assert.equal(r.engine.last.req.fromChar, 5);
		assert.equal(r.host.selectionClears, 1);
	});

	t("a selection that starts inside a word starts at that word", () => {
		const r = setup();
		const node = { fakeNode: true } as unknown as Node;
		// "X02b bbbb cccc dddd.": offset 7 is inside "bbbb" (5 to 9).
		r.host.selection = { startContainer: node, startOffset: 7 } as unknown as Range;
		r.deps.positionOf = (_blocks, n, offset) => (n === node ? { blockKey: "b2", char: 21 + offset } : null);
		const c = controller(r);
		c.userToggle();
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 2, "b"));
		assert.equal(r.engine.last.req.fromChar, 5);
	});

	t("the selection captured at pointerdown is used after the click collapsed it", () => {
		const r = setup();
		const node = { fakeNode: true } as unknown as Node;
		r.host.selection = { startContainer: node, startOffset: 0 } as unknown as Range;
		r.deps.positionOf = (_blocks, n) => (n === node ? { blockKey: "b3", char: 0 } : null);
		const c = controller(r);
		r.ui.act.captureSelection();
		r.host.selection = null;
		c.userToggle();
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 3, "a"));
	});

	t("a captured selection older than 1500 ms is ignored", () => {
		let now = 1000;
		const r = setup();
		r.deps.now = () => now;
		const node = { fakeNode: true } as unknown as Node;
		r.host.selection = { startContainer: node, startOffset: 0 } as unknown as Range;
		r.deps.positionOf = (_blocks, n) => (n === node ? { blockKey: "b3", char: 0 } : null);
		const c = controller(r);
		r.ui.act.captureSelection();
		r.host.selection = null;
		now += 1600;
		c.userToggle();
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "a"));
	});

	t("lastStop on the visible page: starts where reading stopped", () => {
		const r = setup();
		r.host.page = 2;
		r.device.stops.set("books/test.epub", { spine: 0, blockKey: "b2", char: 26, fp: fingerprint(blockText(0, 2)), at: 1 });
		r.c.userToggle();
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 2, "b"));
		assert.equal(r.engine.last.req.fromChar, 5);
	});

	t("lastStop on another page is ignored", () => {
		const r = setup();
		r.host.page = 1;
		r.device.stops.set("books/test.epub", { spine: 0, blockKey: "b2", char: 26, fp: fingerprint(blockText(0, 2)), at: 1 });
		r.c.userToggle();
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 1, "a"));
	});

	t("lastStop whose text changed (fingerprint) is ignored", () => {
		const r = setup();
		r.host.page = 2;
		r.device.stops.set("books/test.epub", { spine: 0, blockKey: "b2", char: 26, fp: "other", at: 1 });
		r.c.userToggle();
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 2, "a"));
	});

	t("nothing to read: one Notice and back to idle", () => {
		const r = setup();
		r.host.mounted = [];
		r.c.userToggle();
		assert.deepEqual(r.notes, ["Nothing to read on this page."]);
		assert.equal(r.engine.speaks.length, 0);
		assert.equal(r.c.snapshot().status, "idle");
		assert.equal(r.c.snapshot().owner, false);
		assert.equal(activeReadAloud(), null);
	});

	t("no place (view has no size): nothing to read", () => {
		const r = setup();
		r.host.hasPlace = false;
		r.c.userToggle();
		assert.deepEqual(r.notes, ["Nothing to read on this page."]);
		assert.equal(r.c.snapshot().status, "idle");
	});

	t("no engine for the voice source: the setup modal, no Notice, no session", () => {
		const r = setup();
		r.engineRef.current = null;
		r.c.userToggle();
		assert.deepEqual(r.notes, []);
		assert.equal(r.setups.length, 1);
		assert.equal(r.c.snapshot().status, "idle");
	});

	t("an engine that starts inside speak(): playing as soon as userToggle() returns", () => {
		const r = setup();
		r.engine.onSpeak = (req, cb) => cb.onStart(req.token);
		r.c.userToggle();
		assert.equal(r.c.snapshot().status, "playing");
	});

	t("an engine that fails inside speak(): paused with the error and one Notice", () => {
		const r = setup();
		r.engine.onSpeak = (req, cb) => cb.onError(req.token, { kind: "not-allowed", message: "" });
		r.c.userToggle();
		const s = r.c.snapshot();
		assert.equal(s.status, "paused");
		assert.equal(s.pauseReason, "error");
		assert.deepEqual(r.notes, ["Read aloud paused. Press P to try again."]);
	});
});

/* ── Playback flow ────────────────────────────────────────────────────── */

describe("playback flow", () => {
	t("onStart, onWord and onEnd move through the chunks", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		assert.equal(r.c.snapshot().status, "playing");
		r.engine.word(5, 9);
		assert.deepEqual(r.c.snapshot().wordPos, { spine: 0, blockKey: "b0", char: 5 });
		const last = r.painter.lastCall;
		assert.ok(last && last.kind === "paint");
		assert.deepEqual(last.word, { fake: true, spine: 0, key: "b0", start: 5, end: 9 });
		assert.deepEqual(last.sentence, { fake: true, spine: 0, key: "b0", start: 0, end: 20 });
		await next(r);
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "b"));
		assert.equal(r.engine.last.req.fromChar, 0);
		assert.equal(r.c.snapshot().index, 1);
		assert.equal(r.c.snapshot().status, "playing", "a wait between chunks is not loading");
	});

	t("prefetch: the next two chunks, continuing into the next spine item", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		assert.deepEqual(r.engine.prefetched[0].map((c) => c.id), [chunkId(0, 0, "b"), chunkId(0, 1, "a")]);
		await next(r, 6);
		assert.equal(r.c.snapshot().index, 6);
		const list = r.engine.prefetched[r.engine.prefetched.length - 1].map((c) => c.id);
		assert.deepEqual(list, [chunkId(0, 3, "b"), chunkId(1, 0, "a")]);
	});

	t("onEnd of the last chunk continues into the next spine item", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		await next(r, 7);
		assert.equal(r.c.snapshot().index, 7);
		r.engine.end();
		await flush();
		const s = r.c.snapshot();
		assert.equal(s.planSpine, 1);
		assert.equal(s.index, 0);
		assert.equal(s.status, "playing");
		assert.equal(r.engine.last.req.chunk.id, chunkId(1, 0, "a"));
	});

	t("the next spine item is ready ahead, so the move needs no wait", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		await next(r, 7);
		const before = r.engine.speaks.length;
		r.engine.end();
		assert.equal(r.engine.speaks.length, before + 1, "speak() must be called synchronously in onEnd");
	});

	t("continuing into the next spine item does not stop the engine (keeps its prefetched audio)", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		await next(r, 7);
		const stops = r.engine.stops;
		r.engine.end();
		await flush();
		assert.equal(r.engine.last.req.chunk.id, chunkId(1, 0, "a"));
		assert.equal(r.engine.stops, stops, "engine.stop() drops the prefetch the controller just sent");
	});

	t("navigation spine items and items without text are skipped", async () => {
		const spines = makeSpines([1, 1, 0, 1]);
		const r = setup({ spines });
		r.host.navSpines.add(1);
		r.c.userToggle();
		r.engine.start();
		await next(r, 2);
		assert.equal(r.c.snapshot().planSpine, 3);
		assert.equal(r.engine.last.req.chunk.id, chunkId(3, 0, "a"));
	});

	t("end of the book: Notice, lastStop cleared, idle", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		await next(r, 9);
		assert.equal(r.c.snapshot().planSpine, 1);
		assert.equal(r.c.snapshot().index, 1);
		r.engine.end();
		await flush();
		assert.deepEqual(r.notes, ["Finished reading the book."]);
		assert.equal(r.device.lastStop("books/test.epub"), null);
		assert.equal(r.c.snapshot().status, "idle");
		assert.equal(activeReadAloud(), null);
		const last = r.painter.lastCall;
		assert.ok(last && last.kind === "clear");
	});

	t("onStalled shows and hides the spinner", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.engine.stall(true);
		assert.equal(r.c.snapshot().stalled, true);
		assert.equal(r.ui.state?.stalled, true);
		r.engine.stall(false);
		assert.equal(r.c.snapshot().stalled, false);
	});

	t("lastStop is saved every 15 s of playing", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.engine.word(10, 14);
		tick(14_000);
		assert.equal(r.device.stopWrites.length, 0);
		tick(1000);
		assert.equal(r.device.stopWrites.length, 1);
		assert.equal(r.device.stopWrites[0].stop?.char, 10);
		assert.equal(r.device.stopWrites[0].stop?.blockKey, "b0");
	});
});

/* ── Pause and resume ─────────────────────────────────────────────────── */

describe("pause and resume", () => {
	t("not resumable: pause keeps the word, resume speaks again from it", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.engine.word(10, 14);
		r.c.userToggle();
		const s = r.c.snapshot();
		assert.equal(s.status, "paused");
		assert.equal(s.pauseReason, "user");
		assert.equal(r.c.busy, false);
		assert.equal(r.c.active, true);
		assert.deepEqual(s.wordPos, { spine: 0, blockKey: "b0", char: 10 });
		const saved = r.device.lastStop("books/test.epub");
		assert.ok(saved);
		assert.equal(saved.char, 10);
		assert.equal(saved.fp, fingerprint(blockText(0, 0)));
		const speaks = r.engine.speaks.length;
		r.c.userToggle();
		assert.equal(r.engine.speaks.length, speaks + 1);
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "a"));
		assert.equal(r.engine.last.req.fromChar, 10);
		assert.equal(r.engine.primes, 2);
		assert.equal(r.c.snapshot().status, "loading");
		r.engine.start();
		assert.equal(r.c.snapshot().status, "playing");
	});

	t("resumable: resume continues in place without a new speak()", () => {
		const r = setup();
		r.engine.resumable = true;
		r.c.userToggle();
		r.engine.start();
		r.engine.word(5, 9);
		r.c.userToggle();
		assert.equal(r.c.snapshot().status, "paused");
		const speaks = r.engine.speaks.length;
		r.c.userToggle();
		assert.equal(r.engine.resumes, 1);
		assert.equal(r.engine.speaks.length, speaks);
		assert.equal(r.c.snapshot().status, "playing");
	});

	t("resumable point but resume() fails: speaks again from the point", () => {
		const r = setup();
		r.engine.resumable = true;
		r.engine.resumeOk = false;
		r.c.userToggle();
		r.engine.start();
		r.engine.word(5, 9);
		r.c.userToggle();
		r.c.userToggle();
		assert.equal(r.engine.last.req.fromChar, 5);
		assert.equal(r.engine.speaks.length, 2);
	});

	t("a pause never turns the page", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.c.userToggle();
		tick(1000);
		assert.deepEqual(r.host.turns, []);
	});

	t("P twice quickly: the second press pauses before any sound, the stale start is ignored", () => {
		const r = setup();
		r.c.handleKey(keyEvent("p"), false);
		const first = r.engine.token;
		r.c.handleKey(keyEvent("p"), false);
		assert.equal(r.c.snapshot().status, "paused");
		assert.ok(r.engine.stops >= 1, "nothing was sounding: a queued speak must not start later");
		r.engine.start(first);
		assert.equal(r.c.snapshot().status, "paused");
		r.c.handleKey(keyEvent("p"), false);
		assert.equal(r.engine.speaks.length, 2);
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "a"));
		assert.equal(r.engine.last.req.fromChar, 0);
	});

	t("an external pause (onPaused) and onResumed", () => {
		const r = setup();
		r.engine.resumable = true;
		r.c.userToggle();
		r.engine.start();
		r.engine.externalPause();
		assert.equal(r.c.snapshot().status, "paused");
		assert.equal(r.c.snapshot().pauseReason, "external");
		r.engine.externalResume();
		assert.equal(r.c.snapshot().status, "playing");
	});

	t("rate change, then pause before the restart debounce: resume must not continue at the old rate", () => {
		const r = setup();
		r.engine.resumable = true;
		r.c.userToggle();
		r.engine.start();
		r.engine.word(5, 9);
		r.ui.act.setRate(1.5);
		tick(100);
		r.c.userToggle();
		tick(1000);
		r.c.userToggle();
		assert.equal(r.engine.resumes, 0, "the engine said it cannot apply the rate to the current sound");
		assert.equal(r.engine.last.req.rate, 1.5);
		assert.equal(r.engine.speaks.length, 2);
	});

	t("rate change while paused: the point is no longer resumable", () => {
		const r = setup();
		r.engine.resumable = true;
		r.c.userToggle();
		r.engine.start();
		r.engine.word(5, 9);
		r.c.userToggle();
		r.ui.act.setRate(1.5);
		tick(1000);
		assert.equal(r.engine.speaks.length, 1, "no restart while paused");
		r.c.userToggle();
		assert.equal(r.engine.resumes, 0);
		assert.equal(r.engine.speaks.length, 2);
		assert.equal(r.engine.last.req.fromChar, 5);
		assert.equal(r.engine.last.req.rate, 1.5);
	});
});

/* ── Stop ─────────────────────────────────────────────────────────────── */

describe("stop", () => {
	for (const state of ["loading", "playing", "paused"] as const) {
		t(`stop while ${state}`, () => {
			const r = setup();
			r.c.userToggle();
			if (state !== "loading") r.engine.start();
			r.engine.word(5, 9);
			if (state === "paused") r.c.userToggle();
			assert.equal(r.c.snapshot().status, state);
			const stops = r.engine.stops;
			r.c.userStop();
			const s = r.c.snapshot();
			assert.equal(s.status, "idle");
			assert.equal(s.owner, false);
			assert.equal(activeReadAloud(), null);
			assert.ok(r.engine.stops > stops);
			const last = r.painter.lastCall;
			assert.ok(last && last.kind === "clear");
			assert.equal(r.device.lastStop("books/test.epub")?.blockKey, "b0");
			assert.equal(r.ui.state?.status, "idle");
		});
	}

	t("Shift+P stops", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		assert.equal(r.c.handleKey(keyEvent("P", { shiftKey: true }), false), true);
		assert.equal(r.c.snapshot().status, "idle");
	});

	t("stop from another view stops the window's session", () => {
		const a = setup();
		const b = setup({ engine: a.engine, device: a.device, spines: a.host.spines });
		a.c.userToggle();
		a.engine.start();
		b.c.userStop();
		assert.equal(a.c.snapshot().status, "idle");
		assert.equal(activeReadAloud(), null);
	});
});

/* ── Stale tokens ─────────────────────────────────────────────────────── */

describe("stale tokens", () => {
	t("after a pause (not resumable) old callbacks change nothing", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.engine.word(5, 9);
		const old = r.engine.token;
		r.c.userToggle();
		r.engine.word(15, 19, old);
		r.engine.end(old);
		r.engine.start(old);
		const s = r.c.snapshot();
		assert.equal(s.status, "paused");
		assert.equal(s.index, 0);
		assert.equal(s.wordPos?.char, 5);
		assert.equal(r.engine.speaks.length, 1);
	});

	t("after a pause (not resumable) a stale onResumed does not mark the session playing", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		const old = r.engine.token;
		r.c.userToggle();
		r.engine.externalResume(old);
		assert.equal(r.c.snapshot().status, "paused", "nothing is sounding: the engine stopped itself on pause");
	});

	t("after stop old callbacks change nothing", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		const old = r.engine.token;
		r.c.userStop();
		r.engine.end(old);
		r.engine.error("engine", "", old);
		assert.equal(r.c.snapshot().status, "idle");
		assert.equal(r.engine.speaks.length, 1);
		assert.deepEqual(r.notes, []);
	});

	t("after a skip the old token's onEnd is ignored", () => {
		const r = setup();
		r.host.settingsValue.skipSeconds = 1;
		r.c.userToggle();
		r.engine.start();
		const old = r.engine.token;
		r.c.userSkip(1);
		tick(350);
		assert.equal(r.engine.speaks.length, 2);
		r.engine.end(old);
		assert.equal(r.engine.speaks.length, 2);
		assert.equal(r.c.snapshot().index, 1);
	});

	t("after a restart (rate) the old token's callbacks are ignored", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		const old = r.engine.token;
		r.ui.act.setRate(2);
		tick(250);
		assert.equal(r.engine.speaks.length, 2);
		r.engine.end(old);
		r.engine.error("engine", "", old);
		assert.equal(r.engine.speaks.length, 2);
		assert.equal(r.c.snapshot().status, "loading");
		assert.deepEqual(r.notes, []);
	});
});

/* ── Errors ───────────────────────────────────────────────────────────── */

describe("errors", () => {
	t("onError: paused(error), one Notice, engine stopped; P retries the same chunk", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		await next(r);
		r.engine.word(10, 14);
		const stops = r.engine.stops;
		r.engine.error("network");
		r.engine.error("network");
		const s = r.c.snapshot();
		assert.equal(s.status, "paused");
		assert.equal(s.pauseReason, "error");
		assert.ok(r.engine.stops > stops);
		assert.deepEqual(r.notes, ["Read aloud paused. Can't reach the voice server."]);
		tick(10_000);
		assert.equal(r.engine.speaks.length, 2, "the controller never retries by itself");
		r.c.userToggle();
		assert.equal(r.engine.speaks.length, 3);
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "b"));
		assert.equal(r.engine.last.req.fromChar, 0, "retry from the start of the sentence");
	});

	t("error Notice on a phone says tap", () => {
		const r = setup({ mobile: true });
		r.c.userToggle();
		r.engine.error("rate");
		assert.deepEqual(r.notes, ["Read aloud paused. The voice server is busy. Tap play to try again."]);
	});
});

/* ── Skip ─────────────────────────────────────────────────────────────── */

describe("skip", () => {
	t("three presses within 350 ms make one restart", () => {
		const r = setup();
		r.host.settingsValue.skipSeconds = 1;
		r.c.userToggle();
		r.engine.start();
		const stops = r.engine.stops;
		const e1 = keyEvent("ArrowRight", { shiftKey: true });
		assert.equal(r.c.handleKey(e1, false), true);
		assert.equal(e1.prevented, 1);
		tick(100);
		r.c.handleKey(keyEvent("ArrowRight", { shiftKey: true }), false);
		tick(100);
		r.c.handleKey(keyEvent("ArrowRight", { shiftKey: true }), false);
		const last = r.painter.lastCall;
		assert.ok(last && last.kind === "paint");
		assert.deepEqual(last.sentence, { fake: true, spine: 0, key: "b1", start: 21, end: 41 }, "the highlight moves at once");
		tick(349);
		assert.equal(r.engine.speaks.length, 1);
		tick(1);
		assert.equal(r.engine.speaks.length, 2);
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 1, "b"));
		assert.equal(r.engine.last.req.fromChar, 0);
		assert.equal(r.engine.stops, stops + 1);
		assert.equal(r.c.snapshot().index, 3);
	});

	t("skip while paused moves only the pause point", () => {
		const r = setup();
		r.host.settingsValue.skipSeconds = 1;
		r.c.userToggle();
		r.engine.start();
		r.c.userToggle();
		r.c.userSkip(1);
		tick(350);
		const s = r.c.snapshot();
		assert.equal(s.status, "paused");
		assert.equal(s.index, 1);
		assert.deepEqual(s.wordPos, { spine: 0, blockKey: "b0", char: 21 });
		assert.equal(r.engine.speaks.length, 1);
		r.c.userToggle();
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "b"));
		assert.equal(r.engine.last.req.fromChar, 0);
	});

	t("back within 2 s of a sentence start goes to the previous sentence", async () => {
		const r = setup();
		r.host.settingsValue.skipSeconds = 0.5;
		r.c.userToggle();
		r.engine.start();
		await next(r, 2);
		r.engine.word(15, 19);
		r.c.userSkip(-1);
		tick(350);
		assert.equal(r.c.snapshot().index, 1);
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "b"));
	});

	t("back more than 2 s into a sentence goes to the start of the same sentence", async () => {
		const r = setup();
		r.device.data.rate = 0.5;
		r.host.settingsValue.skipSeconds = 0.5;
		r.c.userToggle();
		r.engine.start();
		await next(r, 2);
		r.engine.word(15, 19);
		r.c.userSkip(-1);
		tick(350);
		assert.equal(r.c.snapshot().index, 2);
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 1, "a"));
		assert.equal(r.engine.last.req.fromChar, 0);
	});

	t("back past the start of the spine item clamps to its first chunk", async () => {
		const r = setup();
		r.host.mounted = [0, 1];
		r.host.page = 10;
		r.c.userToggle();
		r.engine.start();
		assert.equal(r.c.snapshot().planSpine, 1);
		await next(r);
		r.c.userSkip(-1);
		r.c.userSkip(-1);
		r.c.userSkip(-1);
		tick(350);
		const s = r.c.snapshot();
		assert.equal(s.planSpine, 1);
		assert.equal(s.index, 0);
		assert.equal(r.engine.last.req.chunk.id, chunkId(1, 0, "a"));
	});

	t("forward past the spine item goes to the first chunk of the next one", async () => {
		const r = setup();
		r.host.settingsValue.skipSeconds = 100;
		r.c.userToggle();
		r.engine.start();
		r.c.userSkip(1);
		tick(350);
		await flush();
		const s = r.c.snapshot();
		assert.equal(s.planSpine, 1);
		assert.equal(s.index, 0);
		assert.equal(r.engine.last.req.chunk.id, chunkId(1, 0, "a"));
	});
});

/* ── Speed and volume ─────────────────────────────────────────────────── */

describe("speed and volume", () => {
	t("rate with a restart engine: stored on the device, debounced restart at the current word", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.engine.word(5, 9);
		assert.equal(r.c.handleKey(keyEvent("."), false), true);
		assert.equal(r.device.data.rate, 1.1);
		tick(100);
		r.c.handleKey(keyEvent("."), false);
		assert.equal(r.device.data.rate, 1.2);
		tick(249);
		assert.equal(r.engine.speaks.length, 1);
		tick(1);
		assert.equal(r.engine.speaks.length, 2);
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "a"));
		assert.equal(r.engine.last.req.fromChar, 5, "the word is repeated");
		assert.equal(r.engine.last.req.rate, 1.2);
		assert.equal(r.host.persists, 0, "rate never goes to data.json");
	});

	t("rate with a live engine: no restart", () => {
		const r = setup();
		r.engine.rateMode = "live";
		r.c.userToggle();
		r.engine.start();
		r.c.handleKey(keyEvent(","), false);
		tick(1000);
		assert.equal(r.device.data.rate, 0.9);
		assert.deepEqual(r.engine.rates, [0.9]);
		assert.equal(r.engine.speaks.length, 1);
		assert.equal(r.ui.state?.rate, 0.9);
	});

	t("rate is clamped to the engine range", () => {
		const r = setup();
		r.engine.capsValue = { ...r.engine.capsValue, rate: { min: 0.5, max: 2 } };
		r.device.data.rate = 2;
		r.c.userToggle();
		r.engine.start();
		r.c.handleKey(keyEvent("."), false);
		assert.equal(r.device.data.rate, 2);
		assert.deepEqual(r.engine.rates, []);
		assert.deepEqual(r.ui.state?.rateRange, { min: 0.5, max: 2 });
	});

	t("Shift+Up and Shift+Down change the volume by 0.1 and flash it", () => {
		const r = setup();
		r.engine.volumeMode = "live";
		r.device.data.volume = 0.5;
		r.c.userToggle();
		r.engine.start();
		assert.equal(r.c.handleKey(keyEvent("ArrowUp", { shiftKey: true }), false), true);
		assert.equal(r.device.data.volume, 0.6);
		assert.equal(r.ui.state?.flash, "Volume 60%");
		r.c.handleKey(keyEvent("ArrowDown", { shiftKey: true }), false);
		r.c.handleKey(keyEvent("ArrowDown", { shiftKey: true }), false);
		assert.equal(r.device.data.volume, 0.4);
		assert.deepEqual(r.engine.volumes, [0.6, 0.5, 0.4]);
		tick(1000);
		assert.equal(r.engine.speaks.length, 1);
		tick(1200);
		assert.equal(r.ui.state?.flash, null);
	});

	t("volume with a restart engine restarts at the word after the debounce", () => {
		const r = setup();
		r.device.data.volume = 0.5;
		r.c.userToggle();
		r.engine.start();
		r.engine.word(10, 14);
		r.c.handleKey(keyEvent("ArrowUp", { shiftKey: true }), false);
		tick(250);
		assert.equal(r.engine.speaks.length, 2);
		assert.equal(r.engine.last.req.fromChar, 10);
		assert.equal(r.engine.last.req.volume, 0.6);
	});

	t("volume keys are not consumed on iOS", () => {
		const r = setup({ mobile: true, os: "ios" });
		r.c.userToggle();
		r.engine.start();
		assert.equal(r.c.handleKey(keyEvent("ArrowUp", { shiftKey: true }), false), false);
		assert.equal(r.device.data.volume, 1);
	});
});

/* ── Moving speech with a server engine ─────────────────────────────── */

describe("restartAt with a server engine", () => {
	function serverRig(): Rig & { c: ReadAloudController } {
		const engine = new FakeEngine("server");
		engine.policyValue = { maxChars: 1000, mergeUpTo: 700 };
		return setup({ engine });
	}

	t("no audio for the chunk: the plan is rebuilt so the word's sentence is its own chunk", async () => {
		const r = serverRig();
		r.c.userToggle();
		r.engine.start();
		// The start sentence is forced into its own chunk; the rest of the spine item merges into one.
		assert.equal(r.c.snapshot().planLength, 2);
		await next(r);
		assert.equal(r.engine.last.req.chunk.id, "0:b0:21:146");
		r.engine.word(47, 51);
		assert.deepEqual(r.c.snapshot().wordPos, { spine: 0, blockKey: "b1", char: 26 });
		r.ui.act.setRate(1.5);
		tick(250);
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 1, "b"));
		assert.equal(r.engine.last.req.fromChar, 5);
	});

	t("audio ready for the chunk: the same chunk restarts at the word", async () => {
		const r = serverRig();
		r.c.userToggle();
		r.engine.start();
		await next(r);
		const id = r.engine.last.req.chunk.id;
		r.engine.audio.add(id);
		r.engine.word(47, 51);
		r.ui.act.setRate(1.5);
		tick(250);
		assert.equal(r.engine.last.req.chunk.id, id);
		assert.equal(r.engine.last.req.fromChar, 47);
	});
});

/* ── Following ────────────────────────────────────────────────────────── */

describe("following", () => {
	t("turns the page when the spoken word is on another page", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		await next(r);
		assert.deepEqual(r.host.turns, []);
		await next(r);
		assert.deepEqual(r.host.turns, [[1, 7]]);
	});

	t("no turn while canAutoTurn() is false; resync on onShown()", async () => {
		const r = setup();
		r.host.autoTurnOk = false;
		r.c.userToggle();
		r.engine.start();
		await next(r, 2);
		assert.deepEqual(r.host.turns, []);
		r.host.autoTurnOk = true;
		r.c.onShown();
		assert.deepEqual(r.host.turns, [], "never navigate synchronously inside a hook");
		tick(0);
		assert.deepEqual(r.host.turns, [[1, 7]]);
	});

	t("no turn while the document is hidden", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		fakeDocument.hidden = true;
		await next(r, 2);
		assert.deepEqual(r.host.turns, []);
	});

	t("onUserNavigate() stops following; following resumes when the voice is on the visible page", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.host.page = 3;
		r.c.onUserNavigate();
		r.c.onPageChanged(true);
		let s = r.c.snapshot();
		assert.equal(s.following, false);
		assert.equal(s.away, true);
		assert.equal(r.ui.state?.away, true);
		await next(r, 2);
		assert.deepEqual(r.host.turns, []);
		assert.equal(r.c.snapshot().away, true);
		r.host.page = 1;
		r.c.onPageChanged(true);
		// C2-LOGIC-1: following comes back at once, inside the 400 ms after the user's turn too.
		s = r.c.snapshot();
		assert.equal(s.following, true);
		assert.equal(s.away, false);
		await next(r, 2);
		assert.deepEqual(r.host.turns, [[2, 7]]);
	});

	t("onUserNavigate() without leaving the voice's page: following resumes after 400 ms", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.c.onUserNavigate();
		assert.equal(r.c.snapshot().following, false);
		tick(399);
		assert.equal(r.c.snapshot().following, false);
		tick(1);
		assert.equal(r.c.snapshot().following, true);
	});

	t("userReturn() marks the return point and turns to the voice", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.host.page = 3;
		r.c.onUserNavigate();
		r.c.onPageChanged(true);
		r.c.userReturn();
		assert.equal(r.host.returnMarks, 1);
		assert.equal(r.c.snapshot().following, true);
		assert.deepEqual(r.host.turns, [[0, 7]]);
		assert.equal(r.c.snapshot().away, false);
	});

	t("userReadFromHere() restarts at the first sentence of the visible page", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.host.page = 3;
		r.c.onUserNavigate();
		r.c.onPageChanged(true);
		r.c.userReadFromHere();
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 3, "a"));
		assert.equal(r.c.snapshot().following, true);
		assert.equal(r.c.snapshot().away, false);
	});

	t("automatic page turns off: no turn, away when the voice leaves the page; turning them on follows", async () => {
		const r = setup();
		r.host.settingsValue.autoTurn = false;
		r.c.userToggle();
		r.engine.start();
		assert.equal(r.c.snapshot().away, false);
		await next(r, 2);
		assert.deepEqual(r.host.turns, []);
		assert.equal(r.c.snapshot().away, true);
		r.c.userToggleAutoTurn();
		assert.equal(r.host.settingsValue.autoTurn, true);
		assert.equal(r.host.persists, 1);
		assert.deepEqual(r.host.turns, [[1, 7]]);
		assert.equal(r.c.snapshot().away, false);
	});

	t("voice in a spine item that is not mounted: one showSpine (single flight)", async () => {
		const r = setup();
		r.host.page = 3;
		r.c.userToggle();
		r.engine.start();
		await next(r, 2);
		assert.equal(r.c.snapshot().planSpine, 1);
		assert.deepEqual(r.host.shows, [1]);
		r.engine.word(5, 9);
		r.engine.word(10, 14);
		assert.deepEqual(r.host.shows, [1]);
	});
});

/* ── Sleep timer ──────────────────────────────────────────────────────── */

describe("sleep timer", () => {
	t("minutes count only while playing", () => {
		const r = setup();
		r.c.userToggle();
		r.ui.act.setSleep({ kind: "minutes", minutes: 5 });
		assert.deepEqual(r.notes, ["Reading will pause in 5 minutes."]);
		tick(60_000);
		r.engine.start();
		tick(240_000);
		r.c.userToggle();
		tick(600_000);
		r.c.userToggle();
		assert.equal(r.c.snapshot().status, "loading");
		tick(10_000);
		r.engine.start();
		tick(59_000);
		assert.equal(r.c.snapshot().status, "playing");
		assert.equal(r.ui.state?.sleep.kind, "minutes");
		tick(1000);
		const s = r.c.snapshot();
		assert.equal(s.status, "paused");
		assert.equal(s.pauseReason, "sleep");
		assert.equal(r.notes[r.notes.length - 1], "Sleep timer: reading paused.");
		assert.equal(r.ui.state?.sleep.kind, "off");
	});

	t("chapter: pauses at the first chunk of the next top-level section and does not prefetch across it", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.ui.act.setSleep({ kind: "chapter" });
		assert.deepEqual(r.notes, ["Reading will pause at the end of the chapter."]);
		await next(r, 6);
		const list = r.engine.prefetched[r.engine.prefetched.length - 1].map((c) => c.id);
		assert.deepEqual(list, [chunkId(0, 3, "b")]);
		await next(r);
		r.engine.end();
		await flush();
		const s = r.c.snapshot();
		assert.equal(s.status, "paused");
		assert.equal(s.pauseReason, "sleep");
		assert.equal(s.planSpine, 1);
		assert.equal(s.index, 0);
		assert.equal(r.notes[r.notes.length - 1], "Paused at the end of the chapter.");
		const speaks = r.engine.speaks.length;
		r.c.userToggle();
		assert.equal(r.engine.speaks.length, speaks + 1);
		assert.equal(r.engine.last.req.chunk.id, chunkId(1, 0, "a"));
	});

	t("chapter: keeps reading into a spine item of the same section", async () => {
		const r = setup();
		r.host.sectionOf = () => 0;
		r.c.userToggle();
		r.engine.start();
		r.ui.act.setSleep({ kind: "chapter" });
		await next(r, 8);
		const s = r.c.snapshot();
		assert.equal(s.planSpine, 1);
		assert.equal(s.status, "playing");
	});
});

/* ── Two views ────────────────────────────────────────────────────────── */

describe("second view", () => {
	function two(): { a: Rig & { c: ReadAloudController }; b: Rig & { c: ReadAloudController } } {
		const a = setup();
		const b = setup({ engine: a.engine, device: a.device, spines: a.host.spines });
		return { a, b };
	}

	t("toggle in a second view pauses the playing owner", () => {
		const { a, b } = two();
		a.c.userToggle();
		a.engine.start();
		b.c.userToggle();
		assert.equal(a.c.snapshot().status, "paused");
		assert.equal(a.c.snapshot().owner, true);
		assert.equal(b.c.snapshot().status, "idle");
		assert.equal(a.engine.speaks.length, 1);
	});

	t("toggle in a second view takes over a paused owner", () => {
		const { a, b } = two();
		a.c.userToggle();
		a.engine.start();
		a.engine.word(5, 9);
		a.c.userToggle();
		b.host.page = 2;
		b.c.userToggle();
		assert.equal(a.c.snapshot().status, "idle");
		assert.equal(a.c.snapshot().owner, false);
		assert.equal(b.c.snapshot().owner, true);
		assert.equal(activeReadAloud(), b.c);
		assert.equal(a.engine.last.req.chunk.id, chunkId(0, 2, "a"));
		assert.equal(a.device.lastStop("books/test.epub")?.char, 5, "the preempted session keeps its lastStop");
	});

	t("detach acts only for the owner", () => {
		const { a, b } = two();
		a.c.userToggle();
		a.engine.start();
		b.c.detach("view-closed");
		assert.equal(a.c.snapshot().status, "playing");
		a.c.detach("view-closed");
		assert.equal(a.c.snapshot().status, "idle");
		assert.equal(activeReadAloud(), null);
		assert.ok(a.device.lastStop("books/test.epub"));
	});

	t("keys in a second view act on the owner's session", () => {
		const { a, b } = two();
		a.host.settingsValue.skipSeconds = 1;
		a.c.userToggle();
		a.engine.start();
		assert.equal(b.c.handleKey(keyEvent("ArrowRight", { shiftKey: true }), false), true);
		tick(350);
		assert.equal(a.c.snapshot().index, 1);
		assert.equal(b.c.handleKey(keyEvent("."), false), true);
		assert.equal(a.device.data.rate, 1.1);
	});
});

/* ── Suspend and resume (reload of the same book) ─────────────────────── */

describe("suspend and resume", () => {
	t("playing: stops quietly and restarts at the same word", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.engine.word(10, 14);
		r.c.suspend();
		assert.equal(r.c.snapshot().status, "idle");
		assert.equal(r.engine.speaks.length, 1);
		r.c.resume();
		await flush();
		assert.equal(r.engine.speaks.length, 2);
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "a"));
		assert.equal(r.engine.last.req.fromChar, 10);
		assert.equal(r.c.snapshot().owner, true);
		assert.deepEqual(r.notes, []);
	});

	t("paused: comes back paused at the same point", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.engine.word(10, 14);
		r.c.userToggle();
		r.c.suspend();
		r.c.resume();
		await flush();
		const s = r.c.snapshot();
		assert.equal(s.status, "paused");
		assert.equal(s.pauseReason, "user");
		assert.deepEqual(s.wordPos, { spine: 0, blockKey: "b0", char: 10 });
		assert.equal(r.engine.speaks.length, 1);
		r.c.userToggle();
		assert.equal(r.engine.last.req.fromChar, 10);
	});
});

/* ── Background ───────────────────────────────────────────────────────── */

describe("background", () => {
	t("hidden on a phone with the system engine: paused external, Notice on return", () => {
		const r = setup({ mobile: true });
		r.c.userToggle();
		r.engine.start();
		fakeDocument.hidden = true;
		fakeDocument.dispatch("visibilitychange");
		assert.equal(r.c.snapshot().status, "paused");
		assert.equal(r.c.snapshot().pauseReason, "external");
		fakeDocument.hidden = false;
		fakeDocument.dispatch("visibilitychange");
		assert.deepEqual(r.notes, ["Paused while Obsidian was in the background."]);
	});

	t("hidden on desktop: keeps playing", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		fakeDocument.hidden = true;
		fakeDocument.dispatch("visibilitychange");
		assert.equal(r.c.snapshot().status, "playing");
	});
});

/* ── Voice source change ──────────────────────────────────────────────── */

t("device source change while playing: old engine stopped, new engine restarts at the word", () => {
	const r = setup();
	r.c.userToggle();
	r.engine.start();
	r.engine.word(10, 14);
	const other = new FakeEngine("server");
	r.engineRef.current = other;
	const stops = r.engine.stops;
	r.device.update({ source: "local" });
	assert.ok(r.engine.stops > stops);
	assert.equal(other.speaks.length, 1);
	assert.equal(other.last.req.fromChar, 10);
	assert.equal(r.c.snapshot().engine, "server");
});

/* ── Keys ─────────────────────────────────────────────────────────────── */

describe("handleKey", () => {
	t("p toggles and is consumed", () => {
		const r = setup();
		const e = keyEvent("p", { code: "KeyP" });
		assert.equal(r.c.handleKey(e, false), true);
		assert.equal(e.prevented, 1);
		assert.equal(e.stopped, 1);
		assert.equal(r.c.snapshot().status, "loading");
	});

	t("Caps Lock: \"P\" without Shift toggles", () => {
		const r = setup();
		assert.equal(r.c.handleKey(keyEvent("P", { code: "KeyP" }), false), true);
		assert.equal(r.c.snapshot().status, "loading");
	});

	t("Shift+P with no session is consumed and does nothing", () => {
		const r = setup();
		assert.equal(r.c.handleKey(keyEvent("P", { code: "KeyP", shiftKey: true }), false), true);
		assert.equal(r.c.snapshot().status, "idle");
		assert.equal(r.engine.speaks.length, 0);
	});

	t("a repeated P is consumed but does not toggle", () => {
		const r = setup();
		r.c.handleKey(keyEvent("p"), false);
		const e = keyEvent("p", { repeat: true });
		assert.equal(r.c.handleKey(e, false), true);
		assert.equal(e.prevented, 1);
		assert.equal(r.c.snapshot().status, "loading");
	});

	t("typing, modifiers, composition and open overlays are not consumed", () => {
		const r = setup();
		assert.equal(r.c.handleKey(keyEvent("p"), true), false);
		assert.equal(r.c.handleKey(keyEvent("p", { ctrlKey: true }), false), false);
		assert.equal(r.c.handleKey(keyEvent("p", { metaKey: true }), false), false);
		assert.equal(r.c.handleKey(keyEvent("p", { altKey: true }), false), false);
		assert.equal(r.c.handleKey(keyEvent("p", { isComposing: true }), false), false);
		assert.equal(r.c.handleKey(keyEvent("Process", { code: "KeyP" }), false), false);
		fakeDocument.overlay = { modal: true };
		assert.equal(r.c.handleKey(keyEvent("p"), false), false);
		assert.equal(r.engine.speaks.length, 0);
	});

	t("Cyrillic layout: \"з\" on KeyP toggles; \"б\" on Comma slows down", () => {
		const r = setup();
		assert.equal(r.c.handleKey(keyEvent("з", { code: "KeyP" }), false), true);
		assert.equal(r.c.snapshot().status, "loading");
		assert.equal(r.c.handleKey(keyEvent("б", { code: "Comma" }), false), true);
		assert.equal(r.device.data.rate, 0.9);
		assert.equal(r.c.handleKey(keyEvent("ю", { code: "Period" }), false), true);
		assert.equal(r.device.data.rate, 1);
		assert.equal(r.c.handleKey(keyEvent("ж", { code: "Semicolon" }), false), false);
	});

	t("a non-ASCII key on another code is not P", () => {
		const r = setup();
		assert.equal(r.c.handleKey(keyEvent("з", { code: "KeyZ" }), false), false);
	});

	t("\",\" and \".\" only while a session exists", () => {
		const r = setup();
		assert.equal(r.c.handleKey(keyEvent(","), false), false);
		assert.equal(r.c.handleKey(keyEvent("."), false), false);
		assert.equal(r.device.data.rate, 1);
		r.c.userToggle();
		assert.equal(r.c.handleKey(keyEvent(","), false), true);
		assert.equal(r.device.data.rate, 0.9);
	});

	t("Shift+Arrow skips only without a selection and only with a session", () => {
		const r = setup();
		r.host.settingsValue.skipSeconds = 1;
		assert.equal(r.c.handleKey(keyEvent("ArrowRight", { shiftKey: true }), false), false);
		r.c.userToggle();
		r.engine.start();
		r.host.selection = { startContainer: null, startOffset: 0 } as unknown as Range;
		assert.equal(r.c.handleKey(keyEvent("ArrowRight", { shiftKey: true }), false), false);
		tick(350);
		assert.equal(r.c.snapshot().index, 0);
		r.host.selection = null;
		assert.equal(r.c.handleKey(keyEvent("ArrowRight"), false), false, "a bare arrow is the reader's");
		assert.equal(r.c.handleKey(keyEvent("ArrowRight", { shiftKey: true }), false), true);
		tick(350);
		assert.equal(r.c.snapshot().index, 1);
		assert.equal(r.c.handleKey(keyEvent("Escape"), false), false);
	});

	t("Shift+Arrow with a selection keeps the volume unchanged", () => {
		const r = setup();
		r.c.userToggle();
		r.host.selection = { startContainer: null, startOffset: 0 } as unknown as Range;
		assert.equal(r.c.handleKey(keyEvent("ArrowUp", { shiftKey: true }), false), false);
		assert.equal(r.device.data.volume, 1);
	});
});

/* ── Host without a book ──────────────────────────────────────────────── */

t("a view with no book ignores the toggle", () => {
	const host = new FakeHost(makeSpines([1]));
	host.bookValue = null;
	const r = setup({ host });
	r.c.userToggle();
	assert.equal(r.engine.speaks.length, 0);
	assert.equal(r.c.snapshot().status, "idle");
});

/* ── Review regressions ───────────────────────────────────────────────── */

describe("review regressions", () => {
	t("a spine item that fails to load: paused with an error Notice, not stuck with a spinner", async () => {
		const r = setup();
		r.host.spineRoot = () => Promise.reject(new TypeError("zip entry missing"));
		r.c.userToggle();
		r.engine.start();
		await next(r, 7);
		r.engine.end();
		await flush();
		const s = r.c.snapshot();
		assert.equal(s.status, "paused");
		assert.equal(s.pauseReason, "error");
		assert.equal(s.stalled, false);
		assert.equal(r.c.busy, false);
		assert.equal(r.notes[r.notes.length - 1], "Read aloud paused. This part of the book could not be loaded.");
	});

	t("a spine item that fails to load is skipped when a later one loads", async () => {
		const r = setup({ spines: makeSpines([4, 1, 1]) });
		const base = r.host.spineRoot.bind(r.host);
		r.host.spineRoot = (spine, book) => (spine === 1 ? Promise.reject(new TypeError("zip entry missing")) : base(spine, book));
		r.c.userToggle();
		r.engine.start();
		await next(r, 7);
		r.engine.end();
		await flush();
		assert.equal(r.engine.last.req.chunk.id, chunkId(2, 0, "a"));
		assert.equal(r.c.snapshot().status, "playing");
	});

	for (const how of ["detach", "stop"] as const) {
		t(`resume() still loading, then ${how}: speech never starts`, async () => {
			const r = setup();
			r.c.userToggle();
			r.engine.start();
			r.c.suspend();
			let release: (() => void) | null = null;
			r.host.mounted = [];
			r.host.spineRoot = (spine) => new Promise((resolve) => { release = () => resolve(r.host.root(spine)); });
			r.c.resume();
			if (how === "detach") r.c.detach("view-closed");
			else r.c.userStop();
			assert.ok(release);
			(release as () => void)();
			await flush();
			assert.equal(r.engine.speaks.length, 1);
			assert.equal(r.c.snapshot().status, "idle");
			assert.equal(activeReadAloud(), null);
		});
	}

	t("following comes back when the voice reaches the page the user turned to", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.host.page = 1;
		r.c.onUserNavigate();
		r.c.onPageChanged(true);
		tick(450);
		assert.equal(r.c.snapshot().following, false);
		await next(r, 2);
		const s = r.c.snapshot();
		assert.equal(s.wordPos?.blockKey, "b1");
		assert.equal(s.following, true);
		assert.equal(s.away, false);
		await next(r, 2);
		assert.deepEqual(r.host.turns, [[2, 7]]);
	});

	t("pause while waiting for the next spine item: P continues there, not with the old chunk", async () => {
		const r = setup();
		let release: (() => void) | null = null;
		r.host.spineRoot = (spine) => new Promise((resolve) => { release = () => resolve(r.host.root(spine)); });
		r.c.userToggle();
		r.engine.start();
		await next(r, 7);
		r.engine.end();
		await flush();
		assert.equal(r.c.snapshot().stalled, true);
		const speaks = r.engine.speaks.length;
		r.c.userToggle();
		assert.equal(r.c.snapshot().status, "paused");
		assert.ok(release);
		(release as () => void)();
		await flush();
		assert.equal(r.engine.speaks.length, speaks, "a pause holds");
		r.c.userToggle();
		await flush();
		assert.equal(r.engine.speaks.length, speaks + 1);
		assert.equal(r.engine.last.req.chunk.id, chunkId(1, 0, "a"));
	});

	t("a rate restart is dropped when the next chunk already starts at the new rate", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.engine.word(5, 9);
		r.ui.act.setRate(1.5);
		tick(100);
		r.engine.end();
		r.engine.start();
		tick(500);
		assert.equal(r.engine.speaks.length, 2);
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "b"));
		assert.equal(r.engine.last.req.rate, 1.5);
		assert.equal(r.engine.last.req.fromChar, 0);
	});

	t("a rate change while paused in place drops the held sound; an OS resume is ignored", () => {
		const r = setup();
		r.engine.resumable = true;
		r.c.userToggle();
		r.engine.start();
		r.engine.word(5, 9);
		r.c.userToggle();
		const stops = r.engine.stops;
		r.ui.act.setRate(1.5);
		assert.equal(r.engine.stops, stops + 1);
		r.engine.externalResume();
		assert.equal(r.c.snapshot().status, "paused");
		r.c.userToggle();
		assert.equal(r.engine.resumes, 0);
		assert.equal(r.engine.last.req.rate, 1.5);
	});

	t("the skip target stays highlighted while presses are collected", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.engine.word(0, 4);
		r.c.userSkip(1);
		const target = r.painter.lastCall;
		r.engine.word(5, 9);
		assert.equal(r.painter.lastCall, target);
		assert.equal(r.c.snapshot().wordPos?.char, 5, "the spoken word is still tracked");
	});

	t("a page turn that fails is caught and retried later", async () => {
		const r = setup();
		let calls = 0;
		r.host.turnTo = () => {
			calls++;
			return Promise.reject(new Error("turn failed"));
		};
		r.c.userToggle();
		r.engine.start();
		await next(r, 2);
		await flush();
		assert.ok(calls > 0);
		assert.equal(r.c.snapshot().status, "playing");
	});

	t("chapter sleep saves lastStop at the first chunk of the next chapter", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.ui.act.setSleep({ kind: "chapter" });
		await next(r, 7);
		r.engine.end();
		await flush();
		assert.equal(r.c.snapshot().pauseReason, "sleep");
		const stop = r.device.lastStop("books/test.epub");
		assert.equal(stop?.spine, 1);
		assert.equal(stop?.blockKey, "b0");
		assert.equal(stop?.char, 0);
	});
});

/* ── Stage 2: server voices, setup, media, notices ────────────────────── */

describe("server voices in the controller", () => {
	function serverRig(opts: { hush?: boolean; source?: "openrouter" | "local" } = {}): Rig & { c: ReadAloudController } {
		const engine = new FakeEngine("server");
		if (opts.hush !== false) engine.withHush();
		const rig = makeRig({ engine });
		rig.device.data.source = opts.source ?? "local";
		return { ...rig, c: controller(rig) };
	}

	t("a setup error: no Notice, the session ends, the setup modal gets the engine's problem", async () => {
		const r = serverRig();
		r.engine.availabilityValue = { ok: false, reason: "no-key", message: "Add a key." };
		r.c.userToggle();
		r.engine.error("setup", "Add an OpenRouter API key in Read aloud settings to use this voice.");
		assert.equal(r.c.snapshot().status, "idle");
		assert.equal(activeReadAloud(), null);
		assert.deepEqual(r.notes, []);
		await flush();
		assert.deepEqual(r.setups, [{ reason: "no-key", message: "Add a key." }]);
	});

	t("a setup error while availability says ok: the error's own message", async () => {
		const r = serverRig();
		r.c.userToggle();
		r.engine.error("setup", "The speech server address is not valid.");
		await flush();
		assert.deepEqual(r.setups, [{ reason: "no-endpoint", message: "The speech server address is not valid." }]);
	});

	t("nothing to read after prime(): the primed engine is stopped", () => {
		const r = serverRig();
		r.host.mounted = [];
		r.c.userToggle();
		assert.equal(r.engine.primes, 1);
		assert.equal(r.engine.stops, 1);
		assert.deepEqual(r.notes, ["Nothing to read on this page."]);
	});

	t("a skip while playing uses hush(), not stop(), when the engine has it", () => {
		const r = serverRig();
		r.host.settingsValue.skipSeconds = 1;
		r.c.userToggle();
		r.engine.start();
		const stops = r.engine.stops;
		r.c.userSkip(1);
		tick(350);
		assert.equal(r.engine.hushes, 1);
		assert.equal(r.engine.stops, stops);
		assert.equal(r.engine.speaks.length, 2);
	});

	t("a skip while playing uses stop() when the engine has no hush()", () => {
		const r = serverRig({ hush: false });
		r.host.settingsValue.skipSeconds = 1;
		r.c.userToggle();
		r.engine.start();
		const stops = r.engine.stops;
		r.c.userSkip(1);
		tick(350);
		assert.equal(r.engine.hushes, 0);
		assert.equal(r.engine.stops, stops + 1);
	});

	t("a skip while paused stops the engine (no hush)", () => {
		const r = serverRig();
		r.host.settingsValue.skipSeconds = 1;
		r.c.userToggle();
		r.engine.start();
		r.c.userToggle();
		const stops = r.engine.stops;
		r.c.userSkip(1);
		tick(350);
		assert.equal(r.engine.hushes, 0);
		assert.ok(r.engine.stops > stops);
	});

	t("Read here while playing uses hush()", () => {
		const r = serverRig();
		r.c.userToggle();
		r.engine.start();
		r.host.page = 2;
		r.c.userReadFromHere();
		assert.equal(r.engine.hushes, 1);
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 2, "a"));
	});

	t("an error keeps stop(): no hush", () => {
		const r = serverRig();
		r.c.userToggle();
		r.engine.start();
		const stops = r.engine.stops;
		r.engine.error("server", "boom");
		assert.equal(r.engine.hushes, 0);
		assert.ok(r.engine.stops > stops);
	});

	t("natural advance into the next spine item: no stop(), no hush(), one speak for the new chunk", async () => {
		const engine = new FakeEngine("server").withHush();
		const rig = makeRig({ engine });
		const c = controller(rig);
		c.userToggle();
		engine.start();
		await next(rig, 7);
		const stops = engine.stops;
		const before = engine.speaks.length;
		engine.end();
		await flush();
		assert.equal(engine.stops, stops);
		assert.equal(engine.hushes, 0);
		assert.equal(engine.speaks.length, before + 1);
		assert.equal(engine.last.req.chunk.id, chunkId(1, 0, "a"));
		assert.equal(engine.last.req.fromChar, 0);
		assert.equal(c.snapshot().planSpine, 1);
	});

	t("settingsChanged: a new OpenRouter model while playing restarts at the word", () => {
		const r = serverRig({ source: "openrouter" });
		r.engine.audio.add(chunkId(0, 0, "a"));
		r.c.userToggle();
		r.engine.start();
		r.engine.word(10, 14);
		r.host.settingsValue.openrouterModel = "other/model";
		readAloudSettingsChanged();
		assert.equal(r.engine.speaks.length, 2);
		assert.equal(r.engine.last.req.fromChar, 10);
		assert.equal(r.engine.hushes, 1);
		// The same signature again changes nothing.
		readAloudSettingsChanged();
		assert.equal(r.engine.speaks.length, 2);
	});

	t("settingsChanged: a new voice while paused makes the point not resumable", () => {
		const r = serverRig({ source: "openrouter" });
		r.engine.resumable = true;
		r.c.userToggle();
		r.engine.start();
		r.c.userToggle();
		r.host.settingsValue.openrouterVoices = { en: "af_bella" };
		readAloudSettingsChanged();
		assert.equal(r.engine.speaks.length, 1);
		r.c.userToggle();
		assert.equal(r.engine.resumes, 0, "the held sound has the old voice");
		assert.equal(r.engine.speaks.length, 2);
	});

	t("settingsChanged: the highlight mode is applied and the pill re-rendered", () => {
		const r = serverRig();
		r.c.userToggle();
		const renders = r.ui.states.length;
		r.host.settingsValue.highlight = "sentence";
		readAloudSettingsChanged();
		assert.equal(r.painter.mode, "sentence");
		assert.ok(r.ui.states.length > renders);
		assert.equal(r.engine.speaks.length, 1);
	});

	t("the OpenRouter price Notice: once on this device, for a paid model", () => {
		const r = serverRig({ source: "openrouter" });
		r.device.data.openrouterKeyId = "openrouter-key";
		r.c.userToggle();
		assert.equal(r.notes.length, 1);
		assert.match(r.notes[0], /^OpenRouter voices cost money\. This model: about \$[0-9.]+ an hour\.$/);
		assert.equal(r.device.get().priceNoticeShown, true);
		r.c.userStop();
		r.c.userToggle();
		assert.equal(r.notes.length, 1);
	});

	t("no price Notice for a local server", () => {
		const r = serverRig({ source: "local" });
		r.c.userToggle();
		assert.deepEqual(r.notes, []);
	});

	t("the network Notice names the local server's host, or OpenRouter", () => {
		const local = serverRig({ source: "local" });
		local.device.data.local = { ...local.device.data.local, endpoint: "http://192.168.1.20:8880/v1" };
		local.c.userToggle();
		local.engine.error("network");
		assert.deepEqual(local.notes, ["Read aloud paused. Can't reach the voice server at 192.168.1.20:8880. Check that it is running and that the address is right."]);
		local.c.userStop();
		const or = serverRig({ source: "openrouter" });
		or.device.data.priceNoticeShown = true;
		or.c.userToggle();
		or.engine.error("network");
		assert.deepEqual(or.notes, ["Read aloud paused. Can't reach OpenRouter. Check your internet connection."]);
	});

	t("a credit error names OpenRouter only for the OpenRouter source", () => {
		const local = serverRig({ source: "local" });
		local.c.userToggle();
		local.engine.error("credit");
		assert.deepEqual(local.notes, ["Read aloud paused. The voice server account is out of credit."]);
		local.c.userStop();
		const or = serverRig({ source: "openrouter" });
		or.device.data.priceNoticeShown = true;
		or.c.userToggle();
		or.engine.error("credit");
		assert.deepEqual(or.notes, ["Read aloud paused. Your OpenRouter account is out of credit."]);
	});

	t("the word is painted only with exact word events", () => {
		const r = serverRig();
		r.engine.capsValue = { ...r.engine.capsValue, wordEvents: "estimated" };
		r.c.userToggle();
		r.engine.start();
		r.engine.word(5, 9);
		const last = r.painter.lastCall;
		assert.ok(last && last.kind === "paint");
		assert.equal(last.word, null);
		assert.deepEqual(last.sentence, { fake: true, spine: 0, key: "b0", start: 0, end: 20 });
		assert.deepEqual(r.c.snapshot().wordPos, { spine: 0, blockKey: "b0", char: 5 }, "onWord still drives the position");
		r.engine.capsValue = { ...r.engine.capsValue, wordEvents: "exact" };
		r.engine.word(10, 14);
		const exact = r.painter.lastCall;
		assert.ok(exact && exact.kind === "paint");
		assert.deepEqual(exact.word, { fake: true, spine: 0, key: "b0", start: 10, end: 14 });
	});

	t("stopSample() at session start and on resume", () => {
		const r = serverRig();
		r.c.userToggle();
		assert.equal(r.sampleStops.count, 1);
		r.engine.start();
		r.c.userToggle();
		r.c.userToggle();
		assert.equal(r.sampleStops.count, 2);
	});

	t("a sample pauses the playing session (onBeforeSample)", async () => {
		const r = serverRig();
		r.c.userToggle();
		r.engine.start();
		const env = {
			app: r.host.app, settings: () => r.host.settings(), device: r.device,
			platform: { os: "mac" as const, mobile: false, phone: false },
		};
		r.device.data.source = "system";
		const message = await playSample(env, "A sample.", "en");
		assert.equal(r.c.snapshot().status, "paused");
		assert.equal(r.c.snapshot().pauseReason, "user");
		assert.equal(typeof message, "string", "no speech synthesis under Node: the sample reports why");
	});

	t("media: loading, playing, paused and idle with the book title and chapter", () => {
		const r = serverRig();
		r.c.userToggle();
		assert.deepEqual(r.media[r.media.length - 1], { status: "loading", engine: "server", title: "Test book", chapter: "Chapter 1" });
		r.engine.start();
		assert.equal(r.media[r.media.length - 1].status, "playing");
		r.c.userToggle();
		assert.equal(r.media[r.media.length - 1].status, "paused");
		r.c.userStop();
		assert.deepEqual(r.media[r.media.length - 1], { status: "idle", engine: null, title: "", chapter: "" });
		const count = r.media.length;
		r.c.userStop();
		assert.equal(r.media.length, count, "idle is sent once");
	});

	t("phone with system voices and no wake lock: the screen-lock Notice once per device", () => {
		const rig = makeRig({ mobile: true });
		rig.wake.ok = false;
		const c = controller(rig);
		c.userToggle();
		assert.deepEqual(rig.notes, ["System voices stop when the screen locks. Keep the screen on, or use a server voice."]);
		c.userStop();
		c.userToggle();
		assert.equal(rig.notes.length, 1);
	});

	t("phone with keep awake and a wake lock: no screen-lock Notice", () => {
		const rig = makeRig({ mobile: true });
		const c = controller(rig);
		c.userToggle();
		assert.deepEqual(rig.notes, []);
	});

	t("Ollama with a book in another language: one Notice for the session, speech continues", async () => {
		const spines = makeSpines([4, 1]).map((list) => list.map((b) => ({ ...b, lang: "fr" })));
		const engine = new FakeEngine("server").withHush();
		const rig = makeRig({ engine, spines });
		rig.device.data.source = "local";
		rig.device.data.local = { ...rig.device.data.local, preset: "ollama" };
		const c = controller(rig);
		c.userToggle();
		engine.start();
		await next(rig, 2);
		assert.deepEqual(rig.notes, ["This local model reads English only."]);
		assert.equal(c.snapshot().status, "playing");
	});

	t("openVoicePicker: the chunk's language; a choice persists and reaches the session", () => {
		const r = serverRig({ source: "openrouter" });
		r.c.userToggle();
		r.engine.start();
		r.c.openVoicePicker();
		assert.equal(r.pickers.length, 1);
		assert.equal(r.pickers[0].lang, "en");
		r.host.settingsValue.openrouterVoices = { en: "af_bella" };
		r.pickers[0].onChanged();
		assert.equal(r.host.persists, 1);
		assert.equal(r.engine.speaks.length, 2, "playing: restarted with the new voice");
	});
});

/* ── Review fixes ─────────────────────────────────────────────────────── */

describe("review fixes", () => {
	/** Like the server engine: after a clip ends its queue still holds it, so pause() is resumable. */
	class ServerLike extends FakeEngine {
		constructor() { super("server"); }
		override pause(): ReturnType<FakeEngine["pause"]> {
			this.pauses++;
			return this.speaks.length ? { char: 0, resumable: true } : null;
		}
	}

	/** Spine 1 loads only when the test calls the returned function. */
	function holdSpine(r: Rig, spine = 1): () => Promise<void> {
		let release: (v: HTMLElement | null) => void = () => {};
		const original = r.host.spineRoot.bind(r.host);
		r.host.spineRoot = (n, book) => (n === spine
			? new Promise<HTMLElement | null>((res) => { release = res; })
			: original(n, book));
		return async () => {
			release(r.host.root(spine));
			await flush();
		};
	}

	t("CON-1: pause at a chapter end while the next one loads: nothing speaks until P, then the next chapter", async () => {
		const engine = new ServerLike().withHush();
		const r = setup({ spines: makeSpines([1, 1]), engine });
		const release = holdSpine(r);
		r.c.userToggle();
		engine.start();
		await next(r);
		const before = engine.speaks.length;
		engine.end();
		await flush();
		assert.equal(engine.speaks.length, before, "still loading spine 1");
		r.c.userToggle();
		assert.equal(r.c.snapshot().status, "paused");
		await release();
		assert.equal(engine.speaks.length, before, "no speak() while paused");
		assert.equal(r.c.snapshot().status, "paused");
		r.c.userToggle();
		await flush();
		assert.equal(engine.last.req.chunk.id, chunkId(1, 0, "a"));
	});

	t("CON-2: an in-place reload keeps the sleep timer", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.ui.act.setSleep({ kind: "minutes", minutes: 10 });
		r.c.suspend();
		r.c.resume();
		await flush();
		r.engine.start();
		assert.equal(r.ui.state?.sleep.kind, "minutes");
		tick(11 * 60_000);
		assert.equal(r.c.snapshot().status, "paused");
		assert.equal(r.c.snapshot().pauseReason, "sleep");
	});

	t("CON-3: a setup error mid-session saves where the voice was", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		await next(r, 2);
		r.engine.word(10, 14);
		const server = new FakeEngine("server");
		server.onSpeak = (req, cb) => { void Promise.resolve().then(() => cb.onError(req.token, { kind: "setup", message: "Add a key" })); };
		r.engineRef.current = server;
		r.device.update({ source: "openrouter" });
		await flush();
		assert.equal(r.c.active, false);
		assert.equal(r.setups.length, 1);
		const stop = r.device.stops.get("books/test.epub");
		assert.ok(stop);
		assert.equal(stop.blockKey, "b1");
		assert.equal(stop.char, 10);
	});

	t("CON-4: Read from here inside a skip window is not undone by the skip", async () => {
		const r = setup({ spines: makeSpines([12, 1]) });
		r.host.settingsValue.skipSeconds = 2;
		r.c.userToggle();
		r.engine.start();
		r.c.userSkip(1);
		r.host.page = 8;
		r.ui.act.readHere();
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 8, "a"));
		tick(400);
		await flush();
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 8, "a"));
	});

	t("CON-5: a rate change while the next spine item loads keeps the advance and repeats nothing", async () => {
		const r = setup({ spines: makeSpines([1, 1]) });
		const release = holdSpine(r);
		r.c.userToggle();
		r.engine.start();
		await next(r);
		r.engine.word(15, 20);
		r.engine.end();
		await flush();
		const before = r.engine.speaks.length;
		r.c.userNudgeRate(1);
		tick(300);
		await flush();
		assert.equal(r.engine.speaks.length, before, "the last word of the chapter is not spoken again");
		await release();
		assert.equal(r.engine.last.req.chunk.id, chunkId(1, 0, "a"));
		assert.equal(r.engine.last.req.rate, 1.1);
	});

	t("CON-5: a rate change while a jump loads restarts at the jump target", async () => {
		const r = setup({ spines: makeSpines([4, 3]) });
		const release = holdSpine(r);
		r.c.userToggle();
		r.engine.start();
		r.c.userSkip(1);
		r.host.settingsValue.skipSeconds = 15;
		// A jump into spine 1 (not mounted): the pending target is spine 1.
		r.device.stops.clear();
		(r.c as unknown as { restartAt(pos: { spine: number; blockKey: string; char: number }): void })
			.restartAt({ spine: 1, blockKey: "b1", char: 0 });
		r.c.userNudgeRate(1);
		tick(300);
		await release();
		assert.equal(r.engine.last.req.chunk.id, chunkId(1, 1, "a"));
	});

	t("CON-6: switching to a paid OpenRouter voice while playing shows the price Notice", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.engineRef.current = new FakeEngine("server").withHush();
		r.device.update({ source: "openrouter", openrouterKeyId: "openrouter-key" });
		assert.equal(r.notes.length, 1);
		assert.match(r.notes[0], /^OpenRouter voices cost money\./);
		assert.equal(r.device.get().priceNoticeShown, true);
	});

	t("CON-6: a paid OpenRouter model chosen in settings while playing shows the price Notice once", () => {
		const r = setup({ engine: new FakeEngine("server").withHush() });
		r.device.data.source = "openrouter";
		r.c.userToggle();
		r.engine.start();
		assert.equal(r.notes.length, 0, "no key yet, so no price is known");
		// The key arrives without a device change event, as when it was set up before this session.
		r.device.data.openrouterKeyId = "openrouter-key";
		r.host.settingsValue.openrouterModel = "paid/model";
		readAloudSettingsChanged();
		assert.equal(r.notes.length, 1);
		assert.match(r.notes[0], /^OpenRouter voices cost money\./);
		r.host.settingsValue.openrouterModel = "paid/other";
		readAloudSettingsChanged();
		assert.equal(r.notes.length, 1, "once");
	});

	t("CON-7: Read from here on a paused session stops a playing sample", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.c.userToggle();
		const n = r.sampleStops.count;
		r.ui.act.readHere();
		assert.equal(r.sampleStops.count, n + 1);
	});

	t("PAR-1: a speed set in the settings page reaches the playing voice", () => {
		const engine = new FakeEngine("server").withHush();
		engine.rateMode = "live";
		const r = setup({ engine });
		r.c.userToggle();
		engine.start();
		r.device.update({ rate: 2 });
		r.c.settingsChanged();
		assert.deepEqual(engine.rates, [2]);
		r.ui.act.setRate(2.5);
		assert.deepEqual(engine.rates, [2, 2.5], "the pill's own change is applied once");
	});

	t("PAR-1: a restart-mode engine restarts at the word after a settings-page speed change", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.engine.word(10, 14);
		r.device.update({ rate: 1.5 });
		tick(300);
		assert.equal(r.engine.speaks.length, 2);
		assert.equal(r.engine.last.req.rate, 1.5);
		assert.equal(r.engine.last.req.fromChar, 10);
	});

	t("PAR-5: the sleep timer counts elapsed time when ticks are delayed", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		r.ui.act.setSleep({ kind: "minutes", minutes: 5 });
		// A throttled window: each minute one late tick and one on time. Counted ticks would make 12 s.
		for (let i = 0; i < 4; i++) {
			clock.sleep(59_000);
			tick(1000);
		}
		assert.equal(r.c.snapshot().status, "playing", "about three minutes have passed");
		for (let i = 0; i < 2; i++) {
			clock.sleep(59_000);
			tick(1000);
		}
		assert.equal(r.c.snapshot().status, "paused");
		assert.equal(r.c.snapshot().pauseReason, "sleep");
	});

	t("PAR-5: one late tick after a long sleep makes one 15 s save, not one for each missed tick", () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		tick(1000);
		const before = r.device.stopWrites.length;
		clock.sleep(40_000);
		tick(1);
		assert.equal(r.device.stopWrites.length, before + 1);
		tick(13_000);
		assert.equal(r.device.stopWrites.length, before + 1, "the count starts again after the save");
	});

	t("TXT-4: a selection in a trailing skipped footnote starts at the next spine item (mounted)", () => {
		const spines = makeSpines([3, 2]);
		spines[0][2] = { ...spines[0][2], skipped: "footnote" };
		const r = makeRig({ spines });
		r.host.mounted = [0, 1];
		const node = { fakeNode: true } as unknown as Node;
		r.host.selection = { startContainer: node, startOffset: 0 } as unknown as Range;
		r.deps.positionOf = (_blocks, n) => (n === node ? { blockKey: "b2", char: 4 } : null);
		const c = controller(r);
		c.userToggle();
		assert.deepEqual(r.notes, []);
		assert.equal(r.engine.last.req.chunk.id, chunkId(1, 0, "a"));
	});

	t("TXT-4: the same with the next spine item not mounted: it loads, then reads", async () => {
		const spines = makeSpines([3, 2]);
		spines[0][2] = { ...spines[0][2], skipped: "footnote" };
		const r = makeRig({ spines });
		const node = { fakeNode: true } as unknown as Node;
		r.host.selection = { startContainer: node, startOffset: 0 } as unknown as Range;
		r.deps.positionOf = (_blocks, n) => (n === node ? { blockKey: "b2", char: 4 } : null);
		const c = controller(r);
		c.userToggle();
		await flush();
		assert.deepEqual(r.notes, []);
		assert.equal(r.engine.last.req.chunk.id, chunkId(1, 0, "a"));
	});

	t("TXT-4: a trailing note at the end of the book still says nothing to read", async () => {
		const spines = makeSpines([3]);
		spines[0][2] = { ...spines[0][2], skipped: "footnote" };
		const r = makeRig({ spines });
		const node = { fakeNode: true } as unknown as Node;
		r.host.selection = { startContainer: node, startOffset: 0 } as unknown as Range;
		r.deps.positionOf = (_blocks, n) => (n === node ? { blockKey: "b2", char: 4 } : null);
		const c = controller(r);
		c.userToggle();
		await flush();
		assert.deepEqual(r.notes, ["Nothing to read on this page."]);
		assert.equal(r.engine.speaks.length, 0);
	});

	t("UX-7: a local server without a key that answers 401 says a key is needed", () => {
		const engine = new FakeEngine("server").withHush();
		const r = setup({ engine });
		r.device.data.source = "local";
		r.c.userToggle();
		engine.error("auth");
		assert.deepEqual(r.notes, ["Read aloud paused. The local server needs an API key. Add one in Read aloud settings."]);
	});

	t("TST-4: skipped footnotes are not spoken, and a page that opens with one starts at the next body sentence", async () => {
		const spines = makeSpines([4, 1]);
		spines[0][1] = { ...spines[0][1], skipped: "footnote" };
		const r = setup({ spines });
		// Page 1 opens with the note, then b2 starts on it.
		r.host.pageAt = (_spine, key) => ({ b0: 0, b1: 1, b2: 1, b3: 2 } as Record<string, number>)[key] ?? 9;
		r.host.page = 1;
		r.c.userToggle();
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 2, "a"));
		r.engine.start();
		await next(r, 4);
		assert.ok(!r.engine.spokenIds.some((id) => id.startsWith("0:b1:")));
		assert.equal(r.engine.last.req.chunk.id, chunkId(1, 0, "a"));
	});

	t("TST-4: turning skip footnotes off mid-play restarts seamlessly at the next chunk", async () => {
		const spines = makeSpines([4, 1]);
		spines[0][1] = { ...spines[0][1], skipped: "footnote" };
		const engine = new FakeEngine("server").withHush();
		const r = setup({ spines, engine });
		r.c.userToggle();
		engine.start();
		await next(r);
		assert.equal(r.c.snapshot().planLength, 6);
		const stops = engine.stops;
		r.host.settingsValue.skipFootnotes = false;
		engine.end();
		await flush();
		assert.equal(engine.stops, stops, "no engine.stop()");
		// The next chunk of the old plan, now in a plan that reads the note.
		assert.equal(engine.last.req.chunk.id, chunkId(0, 2, "a"));
		assert.equal(r.c.snapshot().planLength, 8);
	});

	t("TST-7: chapter sleep set after the next chapter was prefetched stops the queued sound", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		await next(r, 6);
		const crossed = r.engine.prefetched[r.engine.prefetched.length - 1].map((c) => c.id);
		assert.ok(crossed.includes(chunkId(1, 0, "a")), "prefetch crossed into spine 1");
		r.ui.act.setSleep({ kind: "chapter" });
		await next(r);
		const stops = r.engine.stops;
		const speaks = r.engine.speaks.length;
		r.engine.end();
		await flush();
		assert.ok(r.engine.stops > stops, "engine.stop() drops the prefetched next chapter");
		assert.equal(r.engine.speaks.length, speaks);
		assert.equal(r.c.snapshot().pauseReason, "sleep");
	});

	t("TST-10: an engine that finishes a chunk inside speak(): the newer chunk is painted", () => {
		const engine = new FakeEngine("server").withHush();
		let first = true;
		engine.onSpeak = (req, cb) => {
			if (!first) return;
			first = false;
			cb.onStart(req.token);
			cb.onEnd(req.token);
		};
		const r = setup({ engine });
		r.c.userToggle();
		assert.equal(r.c.snapshot().index, 1);
		const last = r.painter.lastCall;
		assert.ok(last && last.kind === "paint");
		assert.deepEqual(last.sentence, { fake: true, spine: 0, key: "b0", start: 21, end: 41 });
	});

	t("R-TXT-2: with skip footnotes on, a non-linear spine item is not read on into; with it off, it is", async () => {
		for (const skip of [true, false]) {
			const r = setup({ spines: makeSpines([1, 1, 1]) });
			r.host.settingsValue.skipFootnotes = skip;
			r.host.isNonLinearSpine = (n) => n === 1;
			r.c.userToggle();
			r.engine.start();
			await next(r, 2);
			assert.equal(r.engine.last.req.chunk.id, chunkId(skip ? 2 : 1, 0, "a"), `skipFootnotes ${skip}`);
			r.c.userStop();
		}
	});

	type Recorded = { path: string; spine: number; range: unknown };
	function recorder(r: Rig): Recorded[] {
		const out: Recorded[] = [];
		r.host.recordVoicePosition = (path, spine, range) => { out.push({ path, spine, range }); };
		return out;
	}

	t("PAR-2: a pause while the window is hidden records the voice's place as the book position", () => {
		const r = setup();
		const recorded = recorder(r);
		r.c.userToggle();
		r.engine.start();
		r.engine.word(10, 14);
		fakeDocument.hidden = true;
		tick(15_000);
		assert.equal(recorded.length, 0, "not from the 15 s save");
		r.c.userToggle();
		assert.equal(recorded.length, 1);
		assert.deepEqual(recorded[0], {
			path: "books/test.epub", spine: 0, range: { fake: true, spine: 0, key: "b0", start: 10, end: 11 },
		});
		fakeDocument.hidden = false;
	});

	t("PAR-2: a pause with the page caught up does not touch the book position", () => {
		const r = setup();
		const recorded = recorder(r);
		r.c.userToggle();
		r.engine.start();
		tick(10);
		r.c.userToggle();
		assert.equal(recorded.length, 0);
	});

	t("RL-2: with automatic page turns off, a pause or stop leaves the book position alone", () => {
		const r = setup();
		r.host.settingsValue.autoTurn = false;
		const recorded = recorder(r);
		r.c.userToggle();
		r.engine.start();
		r.engine.word(10, 14);
		tick(50);
		r.c.userToggle();
		r.c.userToggle();
		r.engine.start();
		r.c.onUnitMounted();
		tick(50);
		r.c.userStop();
		assert.equal(recorded.length, 0);
	});

	t("RL-2: a page that could not follow (page busy) records the voice place on pause", () => {
		const r = setup();
		const recorded = recorder(r);
		r.c.userToggle();
		r.engine.start();
		r.host.autoTurnOk = false;
		r.engine.word(10, 14);
		tick(10);
		r.c.userToggle();
		assert.equal(recorded.length, 1);
		r.host.autoTurnOk = true;
	});

	t("RL-3: the voice in a chapter that is not mounted still records its place", async () => {
		const r = setup({ spines: makeSpines([1, 1]) });
		const recorded = recorder(r);
		r.c.userToggle();
		r.engine.start();
		fakeDocument.hidden = true;
		await next(r, 2);
		assert.equal(r.engine.last.req.chunk.id, chunkId(1, 0, "a"));
		assert.deepEqual(r.host.mounted, [0], "the page did not follow behind the locked screen");
		r.engine.word(4, 8);
		r.c.userToggle();
		assert.equal(recorded.length, 1);
		// A range in the inert parse of spine 1, which the host numbers as the reader would.
		assert.deepEqual(recorded[0], { path: "books/test.epub", spine: 1, range: { fake: true, spine: 1, key: "b0", start: 4, end: 5 } });
		fakeDocument.hidden = false;
	});

	t("RS-1: closing the book after browsing elsewhere records nothing, and a record carries the voice's book", () => {
		const r = setup();
		const recorded = recorder(r);
		r.c.userToggle();
		r.engine.start();
		r.engine.word(10, 14);
		r.c.onUserNavigate();
		r.c.onUnitMounted();
		tick(1000);
		r.host.path = "books/other.epub";
		r.c.detach("book-closed");
		assert.equal(recorded.length, 0);

		const r2 = setup();
		const rec2 = recorder(r2);
		r2.c.userToggle();
		r2.engine.start();
		r2.engine.word(10, 14);
		fakeDocument.hidden = true;
		r2.host.path = "books/other.epub";
		r2.c.detach("book-closed");
		assert.equal(rec2.length, 1);
		assert.equal(rec2[0].path, "books/test.epub", "the host compares this with the open book");
		fakeDocument.hidden = false;
	});

	t("F2-TST-3: with automatic page turns off, a pause behind a hidden window leaves the book position alone", () => {
		const r = setup();
		r.host.settingsValue.autoTurn = false;
		const recorded = recorder(r);
		r.c.userToggle();
		r.engine.start();
		r.engine.word(10, 14);
		fakeDocument.hidden = true;
		r.c.userToggle();
		assert.equal(recorded.length, 0);
	});

	t("F2-TST-3: behind, then a jump that lands on the voice: a pause with the page shown records nothing", () => {
		const r = setup();
		const recorded = recorder(r);
		r.c.userToggle();
		r.engine.start();
		r.host.autoTurnOk = false;
		r.engine.word(10, 14);
		tick(10);
		r.host.autoTurnOk = true;
		// The page still shows the voice, so following comes back; the page is no longer behind.
		r.c.onUserNavigate();
		tick(1000);
		r.c.userToggle();
		assert.equal(recorded.length, 0);
	});

	for (const hidden of [false, true]) {
		t(`F2-TST-3: behind, then browsed to another page${hidden ? ", window hidden" : ""}: closing the book records nothing`, () => {
			const r = setup();
			const recorded = recorder(r);
			r.c.userToggle();
			r.engine.start();
			// The page is busy, so it falls behind the voice.
			r.host.autoTurnOk = false;
			r.engine.word(10, 14);
			tick(10);
			r.host.autoTurnOk = true;
			// The user goes to a page away from the voice, so following does not come back.
			r.host.page = 50;
			r.c.onUserNavigate();
			tick(1000);
			if (hidden) fakeDocument.hidden = true;
			r.c.detach("book-closed");
			assert.equal(recorded.length, 0);
		});
	}

	t("RL-6: when the start has nothing after it, a non-linear notes file is skipped with skip footnotes on", async () => {
		for (const mounted of [true, false]) {
			const spines = makeSpines([3, 2, 2]);
			spines[0][2] = { ...spines[0][2], skipped: "footnote" };
			const r = makeRig({ spines });
			if (mounted) r.host.mounted = [0, 1, 2];
			r.host.isNonLinearSpine = (n) => n === 1;
			const node = { fakeNode: true } as unknown as Node;
			r.host.selection = { startContainer: node, startOffset: 0 } as unknown as Range;
			r.deps.positionOf = (_blocks, n) => (n === node ? { blockKey: "b2", char: 4 } : null);
			const c = controller(r);
			c.userToggle();
			await flush();
			assert.equal(r.engine.last.req.chunk.id, chunkId(2, 0, "a"), `mounted ${mounted}`);
			c.userStop();
		}
	});

	t("R-UI-2 (MOB-7): a spoken word under the player pill turns to the next page", () => {
		const rect = (top: number, bottom: number): DOMRect =>
			({ top, bottom, left: 0, right: 300, width: 300, height: bottom - top, x: 0, y: top }) as DOMRect;
		for (const covered of [true, false]) {
			const r = makeRig();
			r.deps.firstRect = () => rect(677, 696);
			r.ui.pill = covered ? rect(669, 718) : rect(720, 760);
			const c = controller(r);
			c.userToggle();
			r.engine.start();
			r.engine.word(0, 4);
			tick(10);
			const turns = r.host.turns.map((x) => x[0]);
			if (covered) assert.ok(turns.includes(1), JSON.stringify(turns));
			else assert.deepEqual(turns, []);
			c.userStop();
		}
	});

	t("RL-1: after the pill turn the page stays on the next page while the voice reads the covered lines", () => {
		const rect = (top: number, bottom: number): DOMRect =>
			({ top, bottom, left: 0, right: 300, width: 300, height: bottom - top, x: 0, y: top }) as DOMRect;
		const r = makeRig();
		r.deps.firstRect = () => rect(677, 696);
		r.ui.pill = rect(669, 718);
		const c = controller(r);
		c.userToggle();
		r.engine.start();
		for (let w = 0; w < 5; w++) {
			r.engine.word(w * 2, w * 2 + 1);
			tick(10);
			c.onPageChanged(false);
			tick(10);
		}
		assert.deepEqual(r.host.turns.map((x) => x[0]), [1]);
		assert.equal(r.host.page, 1);
		c.userStop();
	});
});

/* ── Review round 2: following the voice ─────────────────────────────── */

describe("review round 2: page follow", () => {
	const rect = (top: number, bottom: number): DOMRect =>
		({ top, bottom, left: 0, right: 300, width: 300, height: bottom - top, x: 0, y: top }) as DOMRect;

	/** Block 0 is page 0 with sentence a (not covered) and sentence b (under the pill); block 1 is page 1. */
	async function pushed(): Promise<{ r: Rig; c: ReadAloudController; cover: (on: boolean) => void }> {
		const r = makeRig();
		let covered = false;
		// Sentence b is under the pill; `covered` puts sentence a there too.
		r.deps.firstRect = (range) => (covered || (asFake(range)?.start ?? 0) >= 21 ? rect(677, 696) : rect(100, 120));
		r.ui.pill = rect(669, 718);
		const c = controller(r);
		c.userToggle();
		r.engine.start();
		r.engine.word(0, 4);
		tick(10);
		assert.deepEqual(r.host.turns.map((x) => x[0]), []);
		r.engine.end();
		await flush();
		r.engine.start();
		covered = true;
		r.engine.word(0, 4);
		tick(10);
		c.onPageChanged(false);
		tick(10);
		assert.equal(r.host.page, 1, "pushed past the pill");
		return { r, c, cover: (on) => { covered = on; } };
	}

	t("F2-FLOW-1: a skip back to the top of the pushed page turns back to it", async () => {
		const { r, c, cover } = await pushed();
		cover(false);
		c.userSkip(-1);
		tick(400);
		await flush();
		r.engine.start();
		r.engine.word(0, 4);
		tick(10);
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "a"));
		assert.equal(r.host.page, 0, "the page shows the spoken sentence");
	});

	t("RC3-LOGIC-1: a skip back to a sentence that is also under the pill turns no page", async () => {
		const { r, c } = await pushed();
		const before = r.host.turns.length;
		c.userSkip(-1);
		tick(400);
		await flush();
		r.engine.start();
		r.engine.word(0, 4);
		tick(10);
		c.onPageChanged(false);
		tick(10);
		r.engine.word(5, 9);
		tick(10);
		c.onPageChanged(false);
		tick(10);
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "a"));
		assert.deepEqual(r.host.turns.slice(before).map((x) => x[0]), []);
		assert.equal(r.host.page, 1);
	});

	t("F2-FLOW-2: stop while pushed past the pill, then P resumes the covered sentence", async () => {
		const { r, c, cover } = await pushed();
		r.engine.word(5, 9);
		tick(10);
		c.userStop();
		cover(false);
		c.userToggle();
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "b"));
	});

	t("RC2-LOGIC-1: P after a pushed stop, with the word still covered, turns no page", async () => {
		const { r, c } = await pushed();
		r.engine.word(5, 9);
		tick(10);
		c.userStop();
		const before = r.host.turns.length;
		c.userToggle();
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "b"));
		assert.equal(r.engine.last.req.fromChar, 5);
		r.engine.start();
		r.engine.word(5, 9);
		tick(10);
		c.onPageChanged(false);
		tick(10);
		r.engine.word(10, 14);
		tick(10);
		c.onPageChanged(false);
		tick(10);
		assert.deepEqual(r.host.turns.slice(before).map((x) => x[0]), []);
		assert.equal(r.host.page, 1);
	});

	t("F2-FLOW-2: a page turn after the stop drops the pushed stop", async () => {
		const { r, c, cover } = await pushed();
		c.userStop();
		cover(false);
		c.onUserNavigate();
		c.userToggle();
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 1, "a"));
	});

	t("F2-FLOW-6: the user turns back to the pushed page and it stays there", async () => {
		const r = makeRig();
		r.deps.firstRect = () => rect(677, 696);
		r.ui.pill = rect(669, 718);
		const c = controller(r);
		c.userToggle();
		r.engine.start();
		r.engine.word(0, 4);
		tick(10);
		assert.equal(r.host.page, 1);
		c.onUserNavigate();
		r.host.page = 0;
		c.onPageChanged(true);
		tick(500);
		r.engine.word(5, 9);
		tick(10);
		assert.deepEqual(r.host.turns.map((x) => x[0]), [1]);
		assert.equal(r.host.page, 0, "the user's page turn stands");
		// The voice reaching the next page follows again.
		r.engine.end();
		await flush();
		r.engine.start();
		r.engine.end();
		await flush();
		r.engine.start();
		r.engine.word(0, 4);
		tick(10);
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 1, "a"));
		assert.equal(r.host.page, 2, "page 1 is under the pill too, so it turns to 2");
	});

	t("F2-FLOW-3: behind a hidden window the book position moves once a minute while playing", () => {
		const r = setup();
		const recorded: number[] = [];
		r.host.recordVoicePosition = (_path, spine) => { recorded.push(spine); };
		r.c.userToggle();
		r.engine.start();
		r.engine.word(10, 14);
		fakeDocument.hidden = true;
		tick(15_000);
		assert.equal(recorded.length, 0, "not from the 15 s save");
		tick(45_000);
		assert.equal(recorded.length, 1, "once a minute");
		tick(30_000);
		assert.equal(recorded.length, 1);
		fakeDocument.hidden = false;
	});

	t("F2-FLOW-3: with the window shown nothing is recorded by the tick", () => {
		const r = setup();
		const recorded: number[] = [];
		r.host.recordVoicePosition = (_path, spine) => { recorded.push(spine); };
		r.c.userToggle();
		r.engine.start();
		r.engine.word(10, 14);
		tick(120_000);
		assert.equal(recorded.length, 0);
	});

	t("F2-FLOW-4: a chapter sleep moves the book position and the page to the next chapter", async () => {
		const r = setup({ spines: makeSpines([1, 1]) });
		const recorded: number[] = [];
		r.host.recordVoicePosition = (_path, spine) => { recorded.push(spine); };
		r.c.userToggle();
		r.engine.start();
		r.ui.act.setSleep({ kind: "chapter" });
		await next(r);
		r.engine.end();
		await flush();
		assert.equal(r.c.snapshot().pauseReason, "sleep");
		assert.deepEqual(recorded, [1]);
		assert.deepEqual(r.host.shows, [1]);
		r.host.mounted = [1];
		r.host.page = 10;
		for (const done of r.host.showResolvers.splice(0)) done(true);
		await flush();
		r.c.detach("released");
		r.c.userToggle();
		assert.equal(r.engine.last.req.chunk.id, chunkId(1, 0, "a"));
	});

	t("F2-FLOW-5: automatic turns back on while the voice is in a chapter that is not shown", async () => {
		const r = setup({ spines: makeSpines([1, 1]) });
		r.c.userToggle();
		r.engine.start();
		r.engine.word(0, 4);
		tick(10);
		r.c.userToggleAutoTurn();
		await next(r, 2);
		assert.equal(r.engine.last.req.chunk.id, chunkId(1, 0, "a"));
		r.engine.word(5, 9);
		tick(10);
		assert.deepEqual(r.host.shows, []);
		r.c.userToggleAutoTurn();
		r.engine.word(10, 14);
		tick(10);
		assert.deepEqual(r.host.shows, [1]);
	});

	t("RC2-LOGIC-2: turning pages on from the settings page also brings the voice's chapter", async () => {
		const r = setup({ spines: makeSpines([1, 1]) });
		r.c.userToggle();
		r.engine.start();
		r.engine.word(0, 4);
		tick(10);
		r.host.settingsValue.autoTurn = false;
		readAloudSettingsChanged();
		await next(r, 2);
		assert.equal(r.engine.last.req.chunk.id, chunkId(1, 0, "a"));
		r.engine.word(5, 9);
		tick(10);
		assert.deepEqual(r.host.shows, []);
		r.host.settingsValue.autoTurn = true;
		readAloudSettingsChanged();
		r.engine.word(10, 14);
		tick(10);
		assert.deepEqual(r.host.shows, [1]);
	});

	t("F2-FLOW-7: resume after an in-place reload does not read another book", async () => {
		const r = setup();
		r.c.userToggle();
		r.engine.start();
		await next(r, 2);
		r.c.suspend();
		r.host.bookValue = { otherBook: true } as never;
		r.host.path = "books/B.epub";
		r.c.detach("book-closed");
		const before = r.engine.speaks.length;
		r.c.resume();
		await flush();
		assert.equal(r.engine.speaks.length, before);
		assert.equal(r.c.snapshot().status, "idle");
	});
});

/* ── Review round 3: the pill turn on pages that move ─────────────────── */

describe("review round 3: the pill turn on moving pages", () => {
	type Box = { top: number; bottom: number; left: number; right: number };
	const box = (top: number, bottom: number, left = 0, right = 300): DOMRect =>
		({ top, bottom, left, right, width: right - left, height: bottom - top, x: left, y: top }) as DOMRect;
	const FULL = box(669, 718, 0, 390);
	const NARROW = box(669, 718, 100, 260);
	const FLOWS = ["paged", "vertical"] as const;

	/** `at` gives where a character sits with its own page shown. Another page shown moves it by whole pages:
	 *  sideways in paged flow, up in vertical flow (one scrolled column). `slide` moves everything sideways. */
	function lay(r: Rig, flow: "paged" | "vertical", at: (key: string, char: number) => Box, slide = (): number => 0): void {
		r.deps.firstRect = (range) => {
			const f = asFake(range);
			if (!f) return null;
			const d = r.host.page - r.host.pageOfRange(range);
			const b = at(f.key, f.start);
			const dx = (flow === "paged" ? d * 400 : 0) - slide();
			const dy = flow === "vertical" ? d * 718 : 0;
			return box(b.top - dy, b.bottom - dy, b.left - dx, b.right - dx);
		};
	}

	/** Reads sentence a, then sentence b of block 0; b is under the pill, so the page turns to 1. */
	async function readToPush(r: Rig, c: ReadAloudController, beforeB = (): void => undefined): Promise<void> {
		c.userToggle();
		r.engine.start();
		r.engine.word(0, 4);
		tick(10);
		r.engine.end();
		await flush();
		beforeB();
		r.engine.start();
		r.engine.word(0, 4);
		tick(10);
		c.onPageChanged(false);
		tick(10);
		assert.deepEqual(r.host.turns.map((x) => x[0]), [1], "pushed past the pill");
	}

	async function skipBack(c: ReadAloudController, presses = 1): Promise<void> {
		for (let i = 0; i < presses; i++) c.userSkip(-1);
		tick(400);
		await flush();
	}

	function speak(r: Rig, c: ReadAloudController, words: Array<[number, number]>): void {
		for (const [a, b] of words) {
			r.engine.word(a, b);
			tick(10);
			c.onPageChanged(false);
			tick(10);
		}
	}

	/** Block 0 sits on the pill's lines; block 1 at the top of its page. */
	const allCovered = (key: string): Box => (key === "b0" ? box(677, 696) : box(100, 120));
	/** Block 0: sentence a at the top of the page, sentence b under the pill. */
	const bCovered = (key: string, char: number): Box => (key === "b0" && char >= 21 ? box(677, 696) : box(100, 120));

	for (const flow of FLOWS) {
		for (const paused of [false, true]) {
			t(`C1-LOGIC-1 (${flow}${paused ? ", paused" : ""}): a skip back to a sentence also under the pill turns no page`, async () => {
				const r = makeRig();
				lay(r, flow, allCovered);
				const c = controller(r);
				// The pill shows only from sentence b on (a Contents jump shows the Back pill).
				await readToPush(r, c, () => { r.ui.pill = FULL; });
				const before = r.host.turns.length;
				if (paused) c.userToggle();
				await skipBack(c);
				if (paused) c.userToggle();
				r.engine.start();
				speak(r, c, [[0, 4], [5, 9]]);
				assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "a"));
				assert.deepEqual(r.host.turns.slice(before).map((x) => x[0]), []);
				assert.equal(r.host.page, 1);
			});
		}

		t(`C1-LOGIC-1 (${flow}): a skip back to a sentence on the top lines still turns back once`, async () => {
			const r = makeRig();
			lay(r, flow, bCovered);
			r.ui.pill = FULL;
			const c = controller(r);
			await readToPush(r, c);
			await skipBack(c);
			r.engine.start();
			speak(r, c, [[0, 4], [5, 9]]);
			assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "a"));
			assert.deepEqual(r.host.turns.map((x) => x[0]), [1, 0]);
			assert.equal(r.host.page, 0);
		});

		t(`C1-LOGIC-2 (${flow}): a skip back to a word beside a narrow pill turns back once`, async () => {
			const r = makeRig();
			lay(r, flow, (key, char) => (key !== "b0" ? box(100, 120) : char >= 21 ? box(677, 696, 150, 190) : box(677, 696, 0, 40)));
			r.ui.pill = NARROW;
			const c = controller(r);
			await readToPush(r, c);
			await skipBack(c);
			r.engine.start();
			speak(r, c, [[0, 4], [5, 9]]);
			assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "a"));
			assert.deepEqual(r.host.turns.map((x) => x[0]), [1, 0]);
			assert.equal(r.host.page, 0, "the spoken word is on page 0");
		});

		t(`C1-LOGIC-1 (${flow}): P after a pushed stop, starting before the pill-turn word, turns no page`, async () => {
			const r = makeRig();
			lay(r, flow, allCovered);
			const c = controller(r);
			await readToPush(r, c, () => { r.ui.pill = FULL; });
			await skipBack(c);
			r.engine.start();
			speak(r, c, [[5, 9]]);
			c.userStop();
			const before = r.host.turns.length;
			c.userToggle();
			assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "a"));
			assert.equal(r.engine.last.req.fromChar, 5);
			r.engine.start();
			speak(r, c, [[5, 9], [10, 14]]);
			assert.deepEqual(r.host.turns.slice(before).map((x) => x[0]), []);
			assert.equal(r.host.page, 1);
		});

		t(`C1-LIVE-PHONE-2 (${flow}): after the voice reached the next page, a skip back under the pill turns no page`, async () => {
			const r = makeRig();
			// One second back is one sentence back.
			r.host.settingsValue.skipSeconds = 1;
			lay(r, flow, bCovered);
			r.ui.pill = FULL;
			const c = controller(r);
			await readToPush(r, c);
			r.engine.end();
			await flush();
			r.engine.start();
			speak(r, c, [[0, 4]]);
			assert.equal(r.engine.last.req.chunk.id, chunkId(0, 1, "a"));
			assert.equal(r.host.page, 1);
			await skipBack(c);
			r.engine.start();
			speak(r, c, [[0, 4], [5, 9]]);
			assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "b"));
			assert.deepEqual(r.host.turns.map((x) => x[0]), [1]);
			assert.equal(r.host.page, 1);
			// Further back, to the top lines of page 0: one turn back.
			await skipBack(c);
			r.engine.start();
			speak(r, c, [[0, 4]]);
			assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "a"));
			assert.deepEqual(r.host.turns.map((x) => x[0]), [1, 0]);
		});

		/* L1-PHONE-1: the phone pill spans the navbar (x 17-383 here), the text runs wider (x 0-400). pillRect()
		 * then gives the root's width (WIDE), so a sentence starting at the left edge of a covered line counts. */
		const WIDE = box(669, 718, 0, 400);
		const STRICT = box(669, 718, 17, 383);
		/** Block 0 on the pill's lines; each sentence (chars 0 and 21) starts at the left edge, its later words further in. */
		const leftEdge = (key: string, char: number): Box =>
			key !== "b0" ? box(100, 120) : char === 0 || char === 21 ? box(677, 696, 0, 10) : box(677, 696, 40, 60);

		for (const paused of [false, true]) {
			t(`L1-PHONE-1 (${flow}${paused ? ", paused" : ""}): a skip back to a sentence starting at the left edge of a covered line turns no page`, async () => {
				const r = makeRig();
				lay(r, flow, leftEdge);
				const c = controller(r);
				await readToPush(r, c, () => { r.ui.pill = WIDE; });
				const before = r.host.turns.length;
				if (paused) c.userToggle();
				await skipBack(c);
				if (paused) c.userToggle();
				r.engine.start();
				speak(r, c, [[0, 4], [5, 9]]);
				assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "a"));
				assert.deepEqual(r.host.turns.slice(before).map((x) => x[0]), []);
				assert.equal(r.host.page, 1);
			});
		}

		t(`L1-PHONE-1 (${flow}): with the pill's own narrower box the same skip back flips the page back and forth`, async () => {
			const r = makeRig();
			lay(r, flow, leftEdge);
			const c = controller(r);
			c.userToggle();
			r.engine.start();
			speak(r, c, [[0, 4]]);
			r.engine.end();
			await flush();
			r.ui.pill = STRICT;
			r.engine.start();
			// The strict box also delays the first push to the second word of sentence b.
			speak(r, c, [[0, 4]]);
			assert.deepEqual(r.host.turns.map((x) => x[0]), []);
			speak(r, c, [[5, 9]]);
			assert.deepEqual(r.host.turns.map((x) => x[0]), [1]);
			await skipBack(c);
			r.engine.start();
			speak(r, c, [[0, 4], [5, 9]]);
			assert.deepEqual(r.host.turns.map((x) => x[0]), [1, 0, 1]);
		});

		t(`L1-PHONE-1 (${flow}): after the voice reached the next page, a skip back to a left-edge sentence under the pill turns no page`, async () => {
			const r = makeRig();
			r.host.settingsValue.skipSeconds = 1;
			lay(r, flow, (key, char) => (key === "b0" && char < 21 ? box(100, 120) : leftEdge(key, char)));
			r.ui.pill = WIDE;
			const c = controller(r);
			// The first push comes at the first word of sentence b, which starts at the left edge.
			await readToPush(r, c);
			r.engine.end();
			await flush();
			r.engine.start();
			speak(r, c, [[0, 4]]);
			assert.equal(r.engine.last.req.chunk.id, chunkId(0, 1, "a"));
			assert.equal(r.host.page, 1);
			await skipBack(c);
			r.engine.start();
			speak(r, c, [[0, 4], [5, 9]]);
			assert.equal(r.engine.last.req.chunk.id, chunkId(0, 0, "b"));
			assert.deepEqual(r.host.turns.map((x) => x[0]), [1]);
			assert.equal(r.host.page, 1);
		});
	}

	for (const paused of [false, true]) {
		t(`C1-LIVE-PHONE-1${paused ? " (paused)" : ""}: a tap back to the pushed page holds while the page still slides`, async () => {
			const r = makeRig();
			let sliding = false;
			lay(r, "paged", bCovered, () => (sliding ? -300 : 0));
			r.ui.pill = FULL;
			const c = controller(r);
			await readToPush(r, c);
			if (paused) c.userToggle();
			// The tap: the page index changes at once, the content slides in over the next few hundred ms.
			sliding = true;
			c.onUserNavigate();
			r.host.page = 0;
			c.onPageChanged(true);
			tick(200);
			sliding = false;
			tick(300);
			if (paused) {
				c.userToggle();
				r.engine.start();
			}
			speak(r, c, [[5, 9], [10, 14]]);
			assert.deepEqual(r.host.turns.map((x) => x[0]), [1], "no pill turn on the page the user turned to");
			assert.equal(r.host.page, 0);
			// The voice reaching page 1 follows again.
			r.engine.end();
			await flush();
			r.engine.start();
			speak(r, c, [[0, 4]]);
			assert.equal(r.engine.last.req.chunk.id, chunkId(0, 1, "a"));
			assert.equal(r.host.page, 1);
		});
	}

	for (const paused of [false, true]) {
		t(`C2-LOGIC-1${paused ? " (paused)" : ""}: after a tap back, the voice reaching the next page inside the slide is followed`, async () => {
			const r = makeRig();
			let sliding = false;
			lay(r, "paged", bCovered, () => (sliding ? -300 : 0));
			r.ui.pill = FULL;
			const c = controller(r);
			await readToPush(r, c);
			if (paused) c.userToggle();
			sliding = true;
			c.onUserNavigate();
			r.host.page = 0;
			c.onPageChanged(true);
			tick(50);
			if (paused) {
				c.userToggle();
				r.engine.start();
			}
			tick(50);
			// 100 ms after the tap, still sliding: the voice reaches page 1.
			r.engine.end();
			await flush();
			r.engine.start();
			speak(r, c, [[0, 4]]);
			assert.equal(r.engine.last.req.chunk.id, chunkId(0, 1, "a"));
			assert.equal(r.host.page, 1, "the page follows the voice inside the slide");
			sliding = false;
			tick(400);
			speak(r, c, [[5, 9]]);
			const s = c.snapshot();
			assert.equal(s.following, true);
			assert.equal(s.away, false);
			assert.equal(r.host.page, 1);
		});
	}

	t("C2-LOGIC-1: a turn back onto the voice's page follows the voice to the next page within 400 ms", async () => {
		const r = makeRig();
		r.host.pageAt = (_sp, key, ch) => (key === "b0" && ch < 21 ? 0 : 1);
		const c = controller(r);
		c.userToggle();
		r.engine.start();
		r.engine.word(0, 4);
		tick(10);
		c.onUserNavigate();
		r.host.page = 3;
		c.onPageChanged(true);
		tick(1000);
		c.onUserNavigate();
		r.host.page = 0;
		c.onPageChanged(true);
		tick(100);
		r.engine.end();
		await flush();
		r.engine.start();
		r.engine.word(0, 4);
		tick(10);
		tick(400);
		r.engine.word(5, 9);
		tick(10);
		const s = c.snapshot();
		assert.equal(s.following, true);
		assert.equal(s.away, false);
		assert.deepEqual(r.host.turns.map((x) => x[0]), [1]);
		assert.equal(r.host.page, 1);
	});

	t("C2-LOGIC-1: after a tap onto the voice's page, a word not under the pill there is not held past 400 ms", async () => {
		const r = makeRig();
		// Sentence a at the top of page 0, sentence b under the pill.
		lay(r, "paged", bCovered);
		r.ui.pill = FULL;
		const c = controller(r);
		c.userToggle();
		r.engine.start();
		r.engine.word(0, 4);
		tick(10);
		c.onUserNavigate();
		r.host.page = 3;
		c.onPageChanged(true);
		tick(1000);
		c.onUserNavigate();
		r.host.page = 0;
		c.onPageChanged(true);
		tick(400);
		// Sentence b, under the pill on the page the user chose: the pill turn still happens.
		r.engine.end();
		await flush();
		r.engine.start();
		speak(r, c, [[0, 4]]);
		assert.deepEqual(r.host.turns.map((x) => x[0]), [1]);
		assert.equal(r.host.page, 1);
	});

	// C3-LOGIC-1: the pill decision after a tap keys on the word spoken at the tap, measured on the settled page.
	// Sentence a of block 0: chars 0-9 above the pill, chars 10 on under it.
	const aSplit = (key: string, char: number): Box =>
		(key === "b0" && char >= 21 ? box(677, 696) : key === "b0" && char >= 10 ? box(677, 696)
			: key === "b0" ? box(600, 640) : box(100, 120));
	for (const flow of FLOWS) {
		for (const [gap, slides] of [[1000, false], [100, false], [1000, true]] as const) {
			t(`C3-LOGIC-1 (${flow}, taps ${gap} ms apart${slides ? ", sliding" : ""}): a tap onto the voice's page with the word above the pill; the voice moves under it inside 400 ms`, async () => {
				const r = makeRig();
				let sliding = false;
				lay(r, flow, aSplit, () => (sliding ? -300 : 0));
				r.ui.pill = FULL;
				const c = controller(r);
				c.userToggle();
				r.engine.start();
				r.engine.word(0, 4);
				tick(10);
				c.onUserNavigate();
				r.host.page = 3;
				c.onPageChanged(true);
				tick(gap);
				sliding = slides;
				c.onUserNavigate();
				r.host.page = 0;
				c.onPageChanged(true);
				tick(100);
				speak(r, c, [[10, 14]]);
				sliding = false;
				tick(400);
				assert.deepEqual(r.host.turns.map((x) => x[0]), [1], "the word under the pill turns the page at the settle");
				speak(r, c, [[15, 19]]);
				assert.deepEqual(r.host.turns.map((x) => x[0]), [1]);
				assert.equal(r.host.page, 1);
			});
		}
	}

	for (const paused of [false, true]) {
		t(`C3-LOGIC-1${paused ? " (paused)" : ""}: a tap onto the voice's page with the word under the pill holds while the voice reads on under it`, async () => {
			const r = makeRig();
			lay(r, "paged", aSplit);
			r.ui.pill = FULL;
			const c = controller(r);
			c.userToggle();
			r.engine.start();
			r.engine.word(0, 4);
			tick(10);
			speak(r, c, [[10, 14]]);
			assert.deepEqual(r.host.turns.map((x) => x[0]), [1], "pushed past the pill");
			if (paused) c.userToggle();
			c.onUserNavigate();
			r.host.page = 0;
			c.onPageChanged(true);
			tick(100);
			if (paused) {
				c.userToggle();
				r.engine.start();
			}
			speak(r, c, [[15, 19]]);
			tick(400);
			speak(r, c, [[16, 19]]);
			assert.deepEqual(r.host.turns.map((x) => x[0]), [1], "no pill turn on the page the user turned to");
			assert.equal(r.host.page, 0);
		});
	}

	t("C3-LOGIC-1: a tap onto the voice's page with the word above the pill, staying above it, turns nothing", async () => {
		const r = makeRig();
		lay(r, "paged", aSplit);
		r.ui.pill = FULL;
		const c = controller(r);
		c.userToggle();
		r.engine.start();
		r.engine.word(0, 4);
		tick(10);
		c.onUserNavigate();
		r.host.page = 3;
		c.onPageChanged(true);
		tick(1000);
		c.onUserNavigate();
		r.host.page = 0;
		c.onPageChanged(true);
		tick(500);
		speak(r, c, [[5, 9]]);
		assert.deepEqual(r.host.turns.map((x) => x[0]), []);
		assert.equal(r.host.page, 0);
		assert.equal(c.snapshot().following, true);
	});

	t("a turn forward just before the voice gets there does not hold the new page for a word left on the page before", async () => {
		const r = makeRig();
		// Block 0: one word on a covered line, at the right edge of its page and a hair over it. With page 1 shown it
		// sits a hair inside the left edge of the screen, in the pill's band. Block 1: sentence a at the top of its
		// page, sentence b under the pill.
		lay(r, "paged", (key, char) => (key === "b0" ? box(677, 696, 399.95, 400.05) : char >= 21 ? box(677, 696, 50, 60) : box(100, 120)));
		r.ui.pill = FULL;
		const c = controller(r);
		c.userToggle();
		r.engine.start();
		r.engine.word(0, 4);
		tick(10);
		assert.deepEqual(r.host.turns.map((x) => x[0]), [], "beside the pill on its own page");
		// The user turns forward. The slide reports the new page 250 ms later, after the voice got there.
		c.onUserNavigate();
		tick(100);
		await next(r, 2);
		r.engine.word(0, 4);
		tick(150);
		r.host.page = 1;
		c.onPageChanged(true);
		tick(400);
		assert.equal(c.snapshot().following, true);
		assert.deepEqual(r.host.turns.map((x) => x[0]), []);
		// Sentence b of block 1 is under the pill on the page the voice reached by itself: the pill turn happens.
		await next(r);
		speak(r, c, [[0, 4]]);
		assert.equal(r.engine.last.req.chunk.id, chunkId(0, 1, "b"));
		assert.deepEqual(r.host.turns.map((x) => x[0]), [2]);
		assert.equal(r.host.page, 2);
	});

	/* S1-LOGIC-1: a user turn glides for the Page turn speed (up to 800 ms), on the smoothstep curve of page-flow.ts;
	 * place().settled is false until it ends. Vertical and stacked pages move up ("y"), paged pages sideways ("x"). */
	function glider(r: Rig, axis: "x" | "y", ms: number, at: (key: string, char: number) => Box) {
		let from = 0;
		let to = 0;
		let began = -1;
		const shown = (): number => {
			if (began < 0) return r.host.page;
			const k = Math.min(1, (clock.now - began) / Math.max(1, ms));
			if (k >= 1) {
				began = -1;
				return r.host.page;
			}
			const p = k * (2 - k);
			return to + (from - to) * (1 - p * p * (3 - 2 * p));
		};
		r.deps.firstRect = (range) => {
			const f = asFake(range);
			if (!f) return null;
			const d = shown() - r.host.pageOfRange(range);
			const b = at(f.key, f.start);
			const dx = axis === "x" ? d * 400 : 0;
			const dy = axis === "y" ? d * 718 : 0;
			return box(b.top - dy, b.bottom - dy, b.left - dx, b.right - dx);
		};
		const place = r.host.place.bind(r.host);
		r.host.place = () => {
			const p = place();
			return p && { ...p, settled: shown() === r.host.page };
		};
		return (c: ReadAloudController, page: number): void => {
			c.onUserNavigate();
			from = r.host.page;
			to = page;
			began = ms > 0 ? clock.now : -1;
			r.host.page = page;
			c.onPageChanged(true);
		};
	}

	function speakEvery(r: Rig, c: ReadAloudController, gap: number, words: Array<[number, number]>): void {
		for (const [a, b] of words) {
			r.engine.word(a, b);
			tick(gap);
			c.onPageChanged(false);
			tick(gap);
		}
	}

	// Block 1: sentence a five lines above the pill, sentence b in the covered line.
	const b1Lines = (key: string, char: number): Box =>
		(key === "b1" && char >= 21 ? box(677, 696) : key === "b1" ? box(560, 580) : box(100, 120));
	for (const [flow, axis] of [["vertical or stacked", "y"], ["paged", "x"]] as const) {
		for (const ms of [0, 250, 450, 800]) {
			for (const paused of [false, true]) {
				t(`S1-LOGIC-1 (${flow}, turn speed ${ms} ms${paused ? ", paused" : ""}): a tap back onto the voice's page with the word under the pill holds`, async () => {
					const r = makeRig();
					r.ui.pill = FULL;
					const turn = glider(r, axis, ms, aSplit);
					const c = controller(r);
					c.userToggle();
					r.engine.start();
					r.engine.word(0, 4);
					tick(10);
					speak(r, c, [[10, 14]]);
					assert.deepEqual(r.host.turns.map((x) => x[0]), [1], "pushed past the pill");
					if (paused) c.userToggle();
					turn(c, 0);
					tick(100);
					if (paused) {
						c.userToggle();
						r.engine.start();
					}
					speak(r, c, [[15, 19]]);
					tick(300);
					speakEvery(r, c, 200, [[16, 19], [17, 19]]);
					await flush();
					assert.deepEqual(r.host.turns.map((x) => x[0]), [1], "no pill turn on the page the user turned back to");
					assert.equal(r.host.page, 0);
				});
			}

			t(`S1-LOGIC-1 (${flow}, turn speed ${ms} ms): a tap forward onto the voice's page keeps the pill turn for its covered line`, async () => {
				const r = makeRig();
				r.ui.pill = FULL;
				const turn = glider(r, axis, ms, b1Lines);
				const c = controller(r);
				c.userToggle();
				r.engine.start();
				speak(r, c, [[0, 4]]);
				await next(r, 2);
				speak(r, c, [[0, 4]]);
				assert.deepEqual(r.host.turns.map((x) => x[0]), [1]);
				turn(c, 0);
				tick(1500);
				speak(r, c, [[5, 9]]);
				turn(c, 1);
				tick(100);
				speak(r, c, [[10, 14]]);
				tick(900);
				speak(r, c, [[15, 19]]);
				await next(r);
				speakEvery(r, c, 100, [[0, 4], [5, 9]]);
				assert.equal(r.engine.last.req.chunk.id, chunkId(0, 1, "b"));
				assert.deepEqual(r.host.turns.map((x) => x[0]), [1, 2], "the pill turn for the covered line");
			});
		}
	}

	/* L3-PHONE-3: turnTo() reports the new page at once (onPageChanged runs inside it), the content moves there over
	 * 250 ms. Block 1 starts on page 1 in the overlap line: with page 0 shown it sits under the raised pill (y 703). */
	function moving(r: Rig, flow: "paged" | "vertical", c: () => ReadAloudController): void {
		let shown = 0;
		let settled = true;
		const own = (key: string, char: number): Box => (key !== "b1" ? box(100, 120) : char >= 21 ? box(677, 696) : box(-15, 4));
		r.deps.firstRect = (range) => {
			const f = asFake(range);
			if (!f) return null;
			const d = shown - r.host.pageOfRange(range);
			const b = own(f.key, f.start);
			const dx = flow === "paged" ? d * 400 : 0;
			const dy = flow === "vertical" ? d * 718 : 0;
			return box(b.top - dy, b.bottom - dy, b.left - dx, b.right - dx);
		};
		const place = r.host.place.bind(r.host);
		r.host.place = () => {
			const p = place();
			return p && { ...p, settled };
		};
		const turnTo = r.host.turnTo.bind(r.host);
		r.host.turnTo = (spread, token) => {
			const done = turnTo(spread, token);
			settled = false;
			c().onPageChanged(true);
			window.setTimeout(() => {
				shown = r.host.page;
				settled = true;
			}, 250);
			return done;
		};
	}

	// Vertical only (stacked spreads move up the same way): paged pages move sideways under a full-width bottom pill,
	// so a mid-slide word is never judged covered when it would not be at rest.
	for (const flow of ["vertical"] as const) {
		for (const paused of [false, true]) {
			t(`L3-PHONE-3 (${flow}${paused ? ", paused" : ""}): the voice's turn onto the next page decides the pill turn on the settled page`, async () => {
				const r = makeRig();
				r.ui.pill = FULL;
				let c: ReadAloudController | null = null;
				moving(r, flow, () => c!);
				c = controller(r);
				c.userToggle();
				r.engine.start();
				speak(r, c, [[0, 4]]);
				await next(r, 2);
				// Block 1, sentence a: the voice reaches page 1 while page 0 shows.
				r.engine.word(0, 4);
				if (paused) c.userToggle();
				tick(10);
				assert.deepEqual(r.host.turns.map((x) => x[0]), [1], "one turn, no push past the pill mid-move");
				tick(300);
				if (paused) {
					c.userToggle();
					r.engine.start();
					speak(r, c, [[0, 4]]);
				}
				speak(r, c, [[5, 9]]);
				assert.deepEqual(r.host.turns.map((x) => x[0]), [1]);
				assert.equal(r.host.page, 1);
				// Sentence b, really under the pill on the settled page 1: the pill turn still happens.
				await next(r);
				speak(r, c, [[0, 4]]);
				assert.equal(r.engine.last.req.chunk.id, chunkId(0, 1, "b"));
				assert.deepEqual(r.host.turns.map((x) => x[0]), [1, 2]);
				assert.equal(r.host.page, 2);
			});
		}
	}

	type Recorded ={ path: string; spine: number; range: unknown };
	for (const [name, hidden, autoTurn, recorded] of [
		["window hidden", true, true, 1],
		["window shown", false, true, 0],
		["window hidden, automatic turns off", true, false, 0],
	] as const) {
		t(`C1-LIVE-DESKTOP-1 (${name}): the end of the book records the last place read`, async () => {
			const r = setup();
			r.host.settingsValue.autoTurn = autoTurn;
			const out: Recorded[] = [];
			r.host.recordVoicePosition = (path, spine, range) => { out.push({ path, spine, range }); };
			r.c.userToggle();
			r.engine.start();
			await next(r, 9);
			assert.equal(r.c.snapshot().planSpine, 1);
			r.engine.word(5, 9);
			tick(10);
			fakeDocument.hidden = hidden;
			r.engine.end();
			await flush();
			assert.deepEqual(r.notes, ["Finished reading the book."]);
			assert.equal(r.device.lastStop("books/test.epub"), null);
			assert.equal(out.length, recorded);
			if (recorded) {
				const f = out[0].range as { spine: number; start: number };
				assert.equal(out[0].spine, 1);
				assert.equal(f.spine, 1);
			}
			fakeDocument.hidden = false;
		});
	}
});

/* ── LAST-1: pageOf measures a short range first ──────────────────────── */

describe("LAST-1: the page of a sentence start is read from a short range", () => {
	type Pos = { spine: number; blockKey: string; char: number };
	type Inner = { pageOf(block: BlockDom, start: number): number; firstOnPage(): Pos | null };
	const inner = (c: ReadAloudController): Inner => c as unknown as Inner;

	/** A layout: the page of every character of every block, -1 for a character that draws no rect.
	 *  pageOfRange gives the page of the first character of the range that has a rect, as textRects()[0] does. */
	class LayoutHost extends FakeHost {
		layout = new Map<string, number[]>();
		asked: number[] = [];
		askedFrom: number[] = [];
		pageOfRange(range: Range): number {
			const r = asFake(range);
			if (!r) return -1;
			this.asked.push(r.end - r.start);
			this.askedFrom.push(r.start);
			const pages = this.layout.get(`${r.spine}:${r.key}`) ?? [];
			for (let i = r.start; i < r.end; i++) if ((pages[i] ?? -1) >= 0) return pages[i];
			return -1;
		}
	}

	/** The pageOf of 80a533b, kept as the reference. */
	function oldPageOf(host: FakeHost, block: BlockDom, start: number): number {
		const range = start < block.text.length ? fakeRange(block, start, block.text.length) : null;
		return range ? host.pageOfRange(range) : -1;
	}

	function longBlock(sentences: number): BlockDom {
		return makeBlock(0, 0, Array.from({ length: sentences }, (_, i) => `S${String(i).padStart(4, "0")} bbbb cccc dddd.`).join(" "));
	}

	/** One block of `n` sentences, 50 sentences a page, the reader on the last page: the walk passes every sentence. */
	function walk(n: number): { asked: number[]; askedFrom: number[]; length: number; found: Pos | null } {
		const block = longBlock(n);
		const host = new LayoutHost([[block]]);
		host.layout.set("0:b0", Array.from(block.text, (_, i) => Math.floor(i / 22 / 50)));
		host.page = Math.floor((n - 1) / 50);
		const r = setup({ host });
		host.asked = [];
		host.askedFrom = [];
		const found = inner(r.c).firstOnPage();
		return { asked: host.asked, askedFrom: host.askedFrom, length: block.text.length, found };
	}

	t("(a) the sentence walk asks only short ranges, and the work grows in a straight line", () => {
		const totals: number[] = [];
		const lengths: number[] = [];
		for (const n of [1000, 2000, 4000]) {
			const { asked, askedFrom, length, found } = walk(n);
			assert.deepEqual(found, { spine: 0, blockKey: "b0", char: Math.floor((n - 1) / 50) * 50 * 22 });
			// Z-POS-1: the block start (before its first letter) is measured whole, as at 80a533b: the binary
			// search and sentence 0 each ask it once. Every other range is at most 64 characters.
			if (n === 2000) {
				assert.ok(asked.every((len, i) => len <= 64 || askedFrom[i] === 0), "every range from a later start is at most 64 characters");
				assert.ok(asked.filter((len) => len > 64).length <= 2, "at most two whole ranges");
			}
			totals.push(asked.reduce((a, b) => a + b, 0));
			lengths.push(length);
		}
		// The old pageOf asked about 11 × n² characters (1000 sentences: about 10 million); now at most 64 a call
		// plus the whole block at most twice from its start.
		[1000, 2000, 4000].forEach((n, i) => assert.ok(totals[i] <= 64 * (n + 2) + 2 * lengths[i], `${n} sentences: ${totals[i]}`));
		assert.ok(Math.abs(totals[1] / totals[0] - 2) < 0.1, `2000 vs 1000: ${totals[1]} / ${totals[0]}`);
		assert.ok(Math.abs(totals[2] / totals[1] - 2) < 0.1, `4000 vs 2000: ${totals[2]} / ${totals[1]}`);
	});

	t("(b) on many made-up layouts the page is the one the old pageOf gives", () => {
		let seed = 12345;
		const rand = (n: number): number => {
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return seed % n;
		};
		let compared = 0;
		for (let world = 0; world < 60; world++) {
			const spines: BlockDom[][] = [];
			const layout = new Map<string, number[]>();
			let page = 0;
			for (let spine = 0; spine < 1 + rand(3); spine++) {
				const blocks: BlockDom[] = [];
				for (let b = 0; b < 1 + rand(4); b++) {
					// Lengths around and well past 64, and blocks of a few characters.
					const len = [3, 20, 63, 64, 65, 130, 400][rand(7)];
					const text = Array.from({ length: len }, (_, i) => (i % 21 === 20 ? " " : i % 21 === 19 ? "." : "a")).join("");
					const block = makeBlock(spine, b, text);
					const pages: number[] = [];
					const blank = rand(5) === 0;
					for (let i = 0; i < len; i++) {
						// Page boundaries at sentence starts, at 64 characters past one, or anywhere.
						if (i > 0 && (rand(9) === 0 || (i % 21 === 0 && rand(3) === 0) || i === 64)) page++;
						// Some characters draw no rect: a run of them, or a whole block.
						pages.push(blank || (rand(6) === 0 && i % 7 < 5) || (i >= 40 && i < 110 && rand(4) === 0) ? -1 : page);
					}
					layout.set(`${spine}:b${b}`, pages);
					blocks.push(block);
				}
				spines.push(blocks);
			}
			const host = new LayoutHost(spines);
			host.layout = layout;
			host.mounted = spines.map((_, i) => i);
			const r = setup({ host });
			for (const blocks of spines) {
				for (const block of blocks) {
					for (let start = 0; start < block.text.length; start++) {
						assert.equal(inner(r.c).pageOf(block, start), oldPageOf(host, block, start), `world ${world}, ${block.key} at ${start}`);
						compared++;
					}
				}
			}
		}
		assert.ok(compared > 5000, `compared ${compared}`);
	});

	t("(c) when the short range has no rect but the rest of the block has one, the page of the whole range is used", () => {
		const block = makeBlock(0, 0, "a".repeat(200));
		const host = new LayoutHost([[block]]);
		// Characters 10 to 89 draw no rect; 90 onwards sit on page 4.
		host.layout.set("0:b0", Array.from(block.text, (_, i) => (i < 10 ? 3 : i < 90 ? -1 : 4)));
		const r = setup({ host });
		host.asked = [];
		assert.equal(inner(r.c).pageOf(block, 10), 4);
		assert.deepEqual(host.asked, [64, 190]);
		host.asked = [];
		assert.equal(inner(r.c).pageOf(block, 0), 3);
		// Z-POS-1: start 0 is at the first letter, so the whole range is measured, as at 80a533b.
		assert.deepEqual(host.asked, [200]);
		host.asked = [];
		assert.equal(inner(r.c).pageOf(block, 1), 3);
		assert.deepEqual(host.asked, [64]);
		// No rect anywhere after the start: -1, as before.
		host.layout.set("0:b0", Array.from(block.text, (_, i) => (i < 10 ? 3 : -1)));
		assert.equal(inner(r.c).pageOf(block, 10), -1);
	});

	/** Z-POS-1. A floated opening (WebKit, no drawn capital): the marks before the first letter sit on page 0,
	 *  the text after the float on page 1, and a range that takes in the first letter gives the capital box,
	 *  whose top is that of the text after the float, as its first rect. */
	class OpeningHost extends FakeHost {
		letter = 0;
		asked: number[] = [];
		pageOfRange(range: Range): number {
			const r = asFake(range);
			if (!r) return -1;
			this.asked.push(r.end - r.start);
			if (r.start <= this.letter && r.end >= this.letter + 1) return 1;
			return r.start < this.letter ? 0 : 1;
		}
	}

	function opening(lead: string): { block: BlockDom; host: OpeningHost } {
		const block = makeBlock(0, 0, `${lead}Then alpha be cat delta. Next fox golf hotel india.`);
		const host = new OpeningHost([[block]]);
		host.letter = lead.length;
		host.page = 1;
		return { block, host };
	}

	const leads: Array<[string, string]> = [
		["64 hyphens", "-".repeat(64)],
		["63 hyphens", "-".repeat(63)],
		["70 em dashes", "\u2014".repeat(70)],
		["66 straight double quotes", "\"".repeat(66)],
		["65 curly quotes", "\u201C\u2018".repeat(32) + "\u201C"],
		["spaces mixed with punctuation", "- \u2014 \u201C ".repeat(20)],
	];
	for (const [name, lead] of leads) {
		t(`(d) an opening of ${name} gets the page the old pageOf gives, and speaking starts at the paragraph`, () => {
			const { block, host } = opening(lead);
			const r = setup({ host });
			// Every start, the ones inside the leading marks included.
			for (let start = 0; start < block.text.length; start++) {
				assert.equal(inner(r.c).pageOf(block, start), oldPageOf(host, block, start), `at ${start}`);
			}
			assert.equal(inner(r.c).pageOf(block, 0), 1);
			r.c.userToggle();
			assert.equal(r.engine.speaks[0].req.chunk.text, `${lead}Then alpha be cat delta.`.trim());
		});
	}

	t("(e) a block with no letter keeps the short probe and its fall-back to the whole range", () => {
		const block = makeBlock(0, 0, "-".repeat(200));
		const host = new LayoutHost([[block]]);
		host.layout.set("0:b0", Array.from(block.text, (_, i) => (i < 100 ? -1 : 2)));
		const r = setup({ host });
		host.asked = [];
		assert.equal(inner(r.c).pageOf(block, 0), 2);
		assert.deepEqual(host.asked, [64, 200]);
		host.layout.set("0:b0", Array.from(block.text, () => 5));
		host.asked = [];
		assert.equal(inner(r.c).pageOf(block, 0), 5);
		assert.deepEqual(host.asked, [64]);
	});
});
