// reader-aloud: MediaControls with a fake navigator.mediaSession, MediaMetadata, wake lock and document.

import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { setImmediate } from "node:timers";
import { MediaControls, type MediaInfo } from "../tts/media";
import { DEFAULT_READ_ALOUD, type EngineEnv, type PlatformInfo, type ReadAloudSettings } from "../tts/types";

type Handler = ((details: { action: string }) => void) | null;

class FakeSession {
	handlers = new Map<string, Handler>();
	metadata: unknown = null;
	playbackState = "none";
	setActionHandler(action: string, fn: Handler): void {
		if (action === "seekto") throw new Error("not used");
		this.handlers.set(action, fn);
	}
	press(action: string): void {
		const fn = this.handlers.get(action);
		if (fn) fn({ action });
	}
}

class FakeSentinel {
	released = false;
	private fns: Array<() => void> = [];
	release(): Promise<void> {
		this.released = true;
		for (const f of this.fns.splice(0)) f();
		return Promise.resolve();
	}
	addEventListener(_t: string, fn: () => void): void { this.fns.push(fn); }
	removeEventListener(_t: string, fn: () => void): void { this.fns = this.fns.filter((x) => x !== fn); }
}

class FakeHolder {
	paused = true;
	loop = false;
	preload = "";
	src = "";
	plays = 0;
	play(): Promise<void> { this.plays++; this.paused = false; return Promise.resolve(); }
	pause(): void { this.paused = true; }
	removeAttribute(name: string): void { if (name === "src") this.src = ""; }
	load(): void {}
}

const g = globalThis as unknown as Record<string, unknown>;
const saved: Record<string, unknown> = {};
const realRevoke = URL.revokeObjectURL.bind(URL);
let session: FakeSession;
let lockRequests: Array<(s: FakeSentinel) => void>;
let visibility: string;
let docListeners: Map<string, Array<() => void>>;
let holders: FakeHolder[];
let revoked: string[];

function setUp(): void {
	for (const k of ["window", "document", "createEl"]) saved[k] = g[k];
	session = new FakeSession();
	lockRequests = [];
	visibility = "visible";
	docListeners = new Map();
	holders = [];
	revoked = [];
	g.window = {
		navigator: {
			mediaSession: session,
			wakeLock: { request: () => new Promise<FakeSentinel>((res) => lockRequests.push(res)) },
		},
		MediaMetadata: class { constructor(readonly init: { title: string; artist: string }) {} },
	};
	g.document = {
		get visibilityState() { return visibility; },
		addEventListener: (t: string, fn: () => void) => { docListeners.set(t, [...(docListeners.get(t) ?? []), fn]); },
		removeEventListener: (t: string, fn: () => void) => { docListeners.set(t, (docListeners.get(t) ?? []).filter((x) => x !== fn)); },
	};
	g.createEl = () => {
		const h = new FakeHolder();
		holders.push(h);
		return h;
	};
	URL.revokeObjectURL = (u: string) => { revoked.push(u); };
}

function tearDown(): void {
	for (const k of ["window", "document", "createEl"]) g[k] = saved[k];
	URL.revokeObjectURL = realRevoke;
}

/** A test with the fake navigator, document and createEl in place. */
function test(name: string, fn: () => void | Promise<void>): void {
	nodeTest(name, async () => {
		setUp();
		try {
			await fn();
		} finally {
			tearDown();
		}
	});
}

const MAC: PlatformInfo = { os: "mac", mobile: false, phone: false };
const IOS: PlatformInfo = { os: "ios", mobile: true, phone: true };
const ANDROID: PlatformInfo = { os: "android", mobile: true, phone: true };

function controls(platform: PlatformInfo, settings: Partial<ReadAloudSettings> = {}): { m: MediaControls; calls: string[] } {
	const calls: string[] = [];
	const s: ReadAloudSettings = { ...DEFAULT_READ_ALOUD, ...settings };
	const env = { app: {}, settings: () => s, device: {}, platform } as unknown as EngineEnv;
	const m = new MediaControls(env, { toggle: () => calls.push("toggle"), skip: (d) => calls.push(`skip:${d}`) });
	return { m, calls };
}

const info = (status: MediaInfo["status"], engine: MediaInfo["engine"] = "server"): MediaInfo =>
	({ status, engine, title: "Book", chapter: "Chapter 2" });

const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

test("desktop server voice: handlers, metadata and state; play and pause ignore a press that would undo itself", () => {
	const { m, calls } = controls(MAC);
	m.update(info("playing"));
	assert.deepEqual([...session.handlers.keys()].sort(), ["nexttrack", "pause", "play", "previoustrack", "seekbackward", "seekforward"]);
	assert.ok(!session.handlers.has("seekto"));
	assert.deepEqual((session.metadata as { init: unknown }).init, { title: "Book", artist: "Chapter 2" });
	assert.equal(session.playbackState, "playing");
	session.press("play");
	assert.deepEqual(calls, [], "already playing");
	session.press("pause");
	session.press("seekbackward");
	session.press("previoustrack");
	session.press("seekforward");
	session.press("nexttrack");
	assert.deepEqual(calls, ["toggle", "skip:-1", "skip:-1", "skip:1", "skip:1"]);
	m.update(info("paused"));
	assert.equal(session.playbackState, "paused");
	session.press("play");
	assert.equal(calls[calls.length - 1], "toggle");
});

test("idle clears every handler and sets the state to none", () => {
	const { m } = controls(MAC);
	m.update(info("playing"));
	m.update(info("idle", null));
	for (const fn of session.handlers.values()) assert.equal(fn, null);
	assert.equal(session.metadata, null);
	assert.equal(session.playbackState, "none");
});

test("platform gating: no Media Session on Android; on iOS only for server voices; desktop system voices only with media keys", () => {
	controls(ANDROID).m.update(info("playing"));
	assert.equal(session.handlers.size, 0);
	controls(IOS).m.update(info("playing", "system"));
	assert.equal(session.handlers.size, 0);
	controls(IOS).m.update(info("playing", "server"));
	assert.ok(session.handlers.get("play"));
	session.handlers.clear();
	controls(MAC, { mediaKeys: false }).m.update(info("playing", "system"));
	assert.equal(session.handlers.size, 0);
	controls(MAC, { mediaKeys: true }).m.update(info("playing", "system"));
	assert.ok(session.handlers.get("play"));
});

test("desktop holder: loops silence for system voices, pauses with the session, removed with its URL revoked", () => {
	const { m } = controls(MAC, { mediaKeys: true });
	m.update(info("playing", "system"));
	assert.equal(holders.length, 1);
	const h = holders[0];
	assert.equal(h.loop, true);
	assert.equal(h.paused, false);
	m.update(info("paused", "system"));
	assert.equal(h.paused, true);
	const url = h.src;
	m.update(info("idle", null));
	assert.equal(h.src, "");
	assert.deepEqual(revoked, [url]);
	m.update(info("playing", "system"));
	assert.equal(holders.length, 2);
	m.dispose();
	assert.equal(revoked.length, 2);
	controls(MAC, { mediaKeys: true }).m.update(info("playing", "server"));
	assert.equal(holders.length, 2, "no holder for server voices");
});

test("wake lock: held while playing and visible on a phone, requested again when visible, a late grant after a stop is released", async () => {
	const { m } = controls(IOS, { keepAwake: true });
	m.update(info("playing"));
	assert.equal(lockRequests.length, 1);
	const first = new FakeSentinel();
	lockRequests[0](first);
	await flush();
	assert.equal(first.released, false);
	// The page goes hidden: the system releases the lock; back to visible: requested again.
	visibility = "hidden";
	await first.release();
	for (const fn of docListeners.get("visibilitychange") ?? []) fn();
	assert.equal(lockRequests.length, 1);
	visibility = "visible";
	for (const fn of docListeners.get("visibilitychange") ?? []) fn();
	assert.equal(lockRequests.length, 2);
	// Stopped before the grant arrives: the late lock is released at once.
	m.update(info("idle", null));
	const late = new FakeSentinel();
	lockRequests[1](late);
	await flush();
	assert.equal(late.released, true);
});

test("wake lock: never without keep awake, and never on a desktop", () => {
	controls(IOS, { keepAwake: false }).m.update(info("playing"));
	controls(MAC, { keepAwake: true }).m.update(info("playing"));
	assert.equal(lockRequests.length, 0);
});

test("r2-OWNER-U16 MediaControls on a Mac: while playing, the holder and the keys follow engine-kind changes server, system, server (the controller side of a fallback is F25)", () => {
	const { m, calls } = controls(MAC);
	m.update(info("playing", "server"));
	assert.equal(holders.length, 0, "no holder for the OpenRouter voice");
	assert.ok(session.handlers.get("play"));
	m.update(info("playing", "system"));
	assert.equal(holders.length, 1, "the media keys setting is on by default: the holder starts");
	const h = holders[0];
	assert.equal(h.paused, false);
	assert.equal(session.playbackState, "playing");
	session.press("pause");
	session.press("nexttrack");
	session.press("previoustrack");
	assert.deepEqual(calls, ["toggle", "skip:1", "skip:-1"]);
	m.update(info("paused", "system"));
	assert.equal(h.paused, true);
	session.press("play");
	assert.equal(calls[calls.length - 1], "toggle");
	m.update(info("playing", "system"));
	const url = h.src;
	m.update(info("playing", "server"));
	assert.equal(h.src, "", "the return removes the holder");
	assert.deepEqual(revoked, [url]);
	assert.equal(holders.length, 1);
	assert.equal(session.playbackState, "playing");
	calls.length = 0;
	session.press("pause");
	session.press("nexttrack");
	assert.deepEqual(calls, ["toggle", "skip:1"], "the keys reach the server voice after the return");
});
