// reader-aloud: engines.ts under Node. It only resolves engines and never speaks, and
// every test disposes the window's shared engines, so nothing leaks into the next test.
import "./helpers/controller-env";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { OPENROUTER_PROBE_URL } from "../tts/catalog";
import {
	FALLBACK_SOURCES, defaultFallbackHooks, disposeEngines, hasFallback, newSampleEngine, probeOpenRouter, resolveEngine,
} from "../tts/engines";
import type {
	DeviceSettings, DeviceStore, EngineEnv, HttpRequest, HttpResponse, PlatformInfo, ReadAloudSettings, Transport, VoiceSource,
} from "../tts/types";
import { DEFAULT_DEVICE, DEFAULT_READ_ALOUD } from "../tts/types";
import { requestUrlLog } from "./stubs/obsidian";

const TEST_KEY = "test-key-not-real";
const g = globalThis as unknown as Record<string, unknown>;

/** Every test disposes the shared engines at its end. */
function test(name: string, fn: () => void | Promise<void>): void {
	void nodeTest(name, async () => {
		try {
			await fn();
		} finally {
			disposeEngines();
		}
	});
}

interface EnvOpts {
	source?: VoiceSource;
	keyId?: string;
	secrets?: Record<string, string>;
	secretThrows?: boolean;
	model?: string;
	platform?: PlatformInfo;
}

function env(opts: EnvOpts = {}): { env: EngineEnv; device: DeviceSettings; settings: ReadAloudSettings } {
	const device: DeviceSettings = { ...DEFAULT_DEVICE, source: opts.source ?? "openrouter", openrouterKeyId: opts.keyId ?? "" };
	const settings: ReadAloudSettings = { ...DEFAULT_READ_ALOUD, openrouterModel: opts.model ?? DEFAULT_READ_ALOUD.openrouterModel };
	const store: DeviceStore = {
		get: () => device,
		update: (patch) => { Object.assign(device, patch); },
		lastStop: () => null,
		setLastStop: () => undefined,
		readCache: () => null,
		writeCache: () => undefined,
		onChange: () => () => undefined,
	};
	const secretStorage = {
		getSecret: (id: string): string | null => {
			if (opts.secretThrows) throw new Error("no secret storage");
			return opts.secrets?.[id] ?? null;
		},
	};
	const app = { secretStorage } as unknown as EngineEnv["app"];
	return {
		env: { app, settings: () => settings, device: store, platform: opts.platform ?? { os: "mac", mobile: false, phone: false } },
		device,
		settings,
	};
}

interface Call { req: HttpRequest; resolve(res: HttpResponse): void; reject(err: Error): void }

function fakeTransport(): { transport: Transport; calls: Call[] } {
	const calls: Call[] = [];
	const transport: Transport = (req) => new Promise<HttpResponse>((resolve, reject) => {
		calls.push({ req, resolve, reject });
	});
	return { transport, calls };
}

function answer(status: number): HttpResponse {
	return { status, headers: {}, bytes: new ArrayBuffer(67) };
}

async function flush(): Promise<void> {
	for (let i = 0; i < 5; i++) await Promise.resolve();
}

/* ── H10, E1: engines and sources ─────────────────────────────────────── */

test("H10: an openrouter device resolves the shared server engine, and a new sample engine each time", () => {
	const a = env({ source: "openrouter" });
	const engine = resolveEngine(a.env);
	assert.ok(engine);
	assert.equal(engine.kind, "server");
	assert.equal(resolveEngine(a.env), engine);
	const sample = newSampleEngine(a.env);
	assert.ok(sample);
	assert.equal(sample.kind, "server");
	assert.notEqual(sample, engine);
	sample.dispose();
});

test("E1: hasFallback is true only for openrouter", () => {
	assert.deepEqual(FALLBACK_SOURCES, ["openrouter"]);
	assert.equal(hasFallback("openrouter"), true);
	assert.equal(hasFallback("system"), false);
	assert.equal(hasFallback("local"), false);
});

/* ── E2: the online hooks ─────────────────────────────────────────────── */

test("E2: onOnline gives a no-op remover when window.addEventListener is not a function", () => {
	assert.notEqual(typeof g.addEventListener, "function");
	const hooks = defaultFallbackHooks();
	let calls = 0;
	const remove = hooks.onOnline(() => { calls++; });
	assert.equal(typeof remove, "function");
	assert.doesNotThrow(remove);
	assert.equal(calls, 0);
});

test("E2: onOnline listens for the window's online event and removes that listener", () => {
	const added: [string, unknown][] = [];
	const removed: [string, unknown][] = [];
	g.addEventListener = (type: string, fn: unknown) => { added.push([type, fn]); };
	g.removeEventListener = (type: string, fn: unknown) => { removed.push([type, fn]); };
	try {
		const fn = (): void => undefined;
		const remove = defaultFallbackHooks().onOnline(fn);
		assert.deepEqual(added, [["online", fn]]);
		assert.deepEqual(removed, []);
		remove();
		assert.deepEqual(removed, [["online", fn]]);
	} finally {
		delete g.addEventListener;
		delete g.removeEventListener;
	}
});

test("online is false only when navigator.onLine is false", () => {
	const hooks = defaultFallbackHooks();
	assert.equal(hooks.online(), true);
	const nav = g.navigator as Record<string, unknown>;
	Object.defineProperty(nav, "onLine", { value: false, configurable: true });
	try {
		assert.equal(hooks.online(), false);
		Object.defineProperty(nav, "onLine", { value: true, configurable: true });
		assert.equal(hooks.online(), true);
	} finally {
		delete nav.onLine;
	}
});

/* ── The system engine for a fallback, and the iPhone unlock (R1) ─────── */

interface FakeUtt { text: string; volume: number }

function installSpeech(): { spoken: FakeUtt[]; listeners: string[]; remove(): void } {
	const spoken: FakeUtt[] = [];
	/** A new SystemEngine listens for voiceschanged: one entry for each engine made. */
	const listeners: string[] = [];
	const synth = {
		speaking: false,
		paused: false,
		speak: (u: FakeUtt) => { spoken.push(u); },
		cancel: () => undefined,
		getVoices: () => [],
		addEventListener: (type: string) => { listeners.push(type); },
		removeEventListener: () => undefined,
	};
	g.speechSynthesis = synth;
	g.SpeechSynthesisUtterance = function (this: FakeUtt, text: string) { this.text = text; this.volume = 1; };
	return {
		spoken,
		listeners,
		remove: () => {
			delete g.speechSynthesis;
			delete g.SpeechSynthesisUtterance;
		},
	};
}

test("without speech synthesis: systemUsable is false, system is null, unlockSystem does nothing", () => {
	const hooks = defaultFallbackHooks();
	const a = env({ platform: { os: "ios", mobile: true, phone: true } });
	assert.equal(hooks.systemUsable(), false);
	assert.equal(hooks.system(a.env), null);
	assert.doesNotThrow(() => hooks.unlockSystem(a.env));
});

test("with speech synthesis: system is the window's shared system engine", () => {
	const speech = installSpeech();
	try {
		const hooks = defaultFallbackHooks();
		const a = env({ source: "openrouter" });
		assert.equal(hooks.systemUsable(), true);
		const sys = hooks.system(a.env);
		assert.ok(sys);
		assert.equal(sys.kind, "system");
		assert.equal(hooks.system(a.env), sys);
		a.device.source = "system";
		assert.equal(resolveEngine(a.env), sys);
		assert.equal(speech.spoken.length, 0);
	} finally {
		speech.remove();
	}
});

test("R1: unlockSystem speaks one silent utterance on iOS, once for the window", () => {
	const speech = installSpeech();
	try {
		const hooks = defaultFallbackHooks();
		const a = env({ source: "openrouter", platform: { os: "ios", mobile: true, phone: true } });
		hooks.unlockSystem(a.env);
		assert.deepEqual(speech.spoken.map((u) => [u.text, u.volume]), [["", 0]]);
		hooks.unlockSystem(a.env);
		defaultFallbackHooks().unlockSystem(a.env);
		assert.equal(speech.spoken.length, 1);
	} finally {
		speech.remove();
	}
});

test("R1: unlockSystem speaks nothing on a computer", () => {
	const speech = installSpeech();
	try {
		defaultFallbackHooks().unlockSystem(env({ source: "openrouter" }).env);
		assert.equal(speech.spoken.length, 0);
	} finally {
		speech.remove();
	}
});

test("SAFE-U2: unlockSystem makes no system engine on a computer or Android; on iOS it makes the shared one", () => {
	const speech = installSpeech();
	try {
		const hooks = defaultFallbackHooks();
		for (const platform of [
			{ os: "mac", mobile: false, phone: false }, { os: "win", mobile: false, phone: false },
			{ os: "linux", mobile: false, phone: false }, { os: "android", mobile: true, phone: true },
		] as const) {
			hooks.unlockSystem(env({ source: "openrouter", platform }).env);
			assert.deepEqual(speech.listeners, [], platform.os);
		}
		hooks.unlockSystem(env({ source: "openrouter", platform: { os: "ios", mobile: true, phone: true } }).env);
		assert.deepEqual(speech.listeners, ["voiceschanged"]);
		assert.equal(speech.spoken.length, 1);
	} finally {
		speech.remove();
	}
});

/* ── F2: the probe ────────────────────────────────────────────────────── */

test("F2: the probe is one GET to the key URL with no key, no header and no body, 5 s timeout", () => {
	const { transport, calls } = fakeTransport();
	probeOpenRouter(transport);
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].req, { url: OPENROUTER_PROBE_URL, method: "GET", timeoutMs: 5000 });
	assert.equal(OPENROUTER_PROBE_URL, "https://openrouter.ai/api/v1/key");
	assert.equal(JSON.stringify(calls[0].req).indexOf(TEST_KEY), -1);
});

test("F2: any HTTP status is ok: 401, 200 and 503", async () => {
	for (const status of [401, 200, 503]) {
		const { transport, calls } = fakeTransport();
		const probe = probeOpenRouter(transport);
		calls[0].resolve(answer(status));
		assert.equal(await probe.done, "ok", String(status));
	}
});

test("F2: a network failure or a timeout is down, and done never rejects", async () => {
	const net = fakeTransport();
	const a = probeOpenRouter(net.transport);
	net.calls[0].reject(new Error("net::ERR_INTERNET_DISCONNECTED"));
	assert.equal(await a.done, "down");

	const slow = fakeTransport();
	const b = probeOpenRouter(slow.transport);
	const timeout = new Error("The request timed out.");
	timeout.name = "TimeoutError";
	slow.calls[0].reject(timeout);
	assert.equal(await b.done, "down");

	const c = probeOpenRouter(() => { throw new Error("no transport"); });
	assert.equal(await c.done, "down");
});

test("F2: cancel resolves down at once and drops a late answer", async () => {
	const { transport, calls } = fakeTransport();
	const probe = probeOpenRouter(transport);
	let result: string | null = null;
	void probe.done.then((r) => { result = r; });
	probe.cancel();
	await flush();
	assert.equal(result, "down");
	calls[0].resolve(answer(200));
	await flush();
	assert.equal(result, "down");
	assert.equal(await probe.done, "down");
	probe.cancel();
});

test("F2: the probe hook is null for sources without a fallback", async () => {
	const hooks = defaultFallbackHooks();
	assert.equal(hooks.probe(env({ source: "system" }).env), null);
	assert.equal(hooks.probe(env({ source: "local" }).env), null);
	// openrouter probes through Obsidian's transport; under Node its stand-in always fails.
	const probe = hooks.probe(env({ source: "openrouter", keyId: "or", secrets: { or: TEST_KEY } }).env);
	assert.ok(probe);
	assert.equal(await probe.done, "down");
});

test("SAFE-U3: through Obsidian's own transport the probe hands requestUrl a bare GET: no header, no body, no key", async () => {
	requestUrlLog.splice(0);
	const probe = defaultFallbackHooks().probe(env({ source: "openrouter", keyId: "or", secrets: { or: TEST_KEY } }).env);
	assert.ok(probe);
	assert.equal(await probe.done, "down");
	assert.deepEqual(requestUrlLog, [
		{ url: OPENROUTER_PROBE_URL, method: "GET", headers: undefined, body: undefined, contentType: undefined, throw: false },
	]);
	assert.equal(JSON.stringify(requestUrlLog).indexOf(TEST_KEY), -1);
});

/* ── F3: the config key ───────────────────────────────────────────────── */

test("F3: configKey changes with the key id, the secret behind it and the model, and never holds the key", () => {
	const hooks = defaultFallbackHooks();
	const base = hooks.configKey(env({ keyId: "or", secrets: { or: TEST_KEY }, model: "m1" }).env);
	assert.equal(base.indexOf(TEST_KEY), -1);
	assert.equal(hooks.configKey(env({ keyId: "or", secrets: { or: TEST_KEY }, model: "m1" }).env), base);
	assert.notEqual(hooks.configKey(env({ keyId: "or2", secrets: { or2: TEST_KEY }, model: "m1" }).env), base);
	const pasted = hooks.configKey(env({ keyId: "or", secrets: { or: TEST_KEY + "-2" }, model: "m1" }).env);
	assert.notEqual(pasted, base);
	assert.equal(pasted.indexOf(TEST_KEY), -1);
	assert.notEqual(hooks.configKey(env({ keyId: "or", secrets: { or: TEST_KEY }, model: "m2" }).env), base);
	assert.notEqual(hooks.configKey(env({ keyId: "or", model: "m1" }).env), base);
});

test("F3: configKey with no secret, or a secret store that throws, is the same as no secret", () => {
	const hooks = defaultFallbackHooks();
	const none = hooks.configKey(env({ keyId: "or", model: "m1" }).env);
	assert.equal(hooks.configKey(env({ keyId: "or", secretThrows: true, model: "m1" }).env), none);
	assert.equal(hooks.configKey(env({ keyId: "or", secrets: { or: "" }, model: "m1" }).env), none);
	assert.notEqual(hooks.configKey(env({ keyId: "", model: "m1" }).env), none);
});
