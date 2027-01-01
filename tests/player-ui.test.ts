import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Component, Menu, Modal, Setting } from "obsidian";
import { PlayerUi, sleepTitle } from "../tts/player-ui";
import { endpointHint, existingOpenRouterKeyId, onThisPage, voiceLabel } from "../tts/settings-page";
import { voiceGroupHeading } from "../tts/pickers";
import type { PlayerActions, PlayerState, ReadAloudSettings } from "../tts/types";
import { DEFAULT_READ_ALOUD } from "../tts/types";
import { obsidianDom } from "./helpers/obsidian-dom";

test("the sleep timer item says how many minutes are left", () => {
	assert.equal(sleepTitle({ kind: "minutes", minutes: 15 }), "Sleep timer: 15 minutes left");
	assert.equal(sleepTitle({ kind: "minutes", minutes: 1 }), "Sleep timer: 1 minute left");
	assert.equal(sleepTitle({ kind: "chapter" }), "Sleep timer: end of chapter");
	assert.equal(sleepTitle({ kind: "off" }), "Sleep timer…");
});

test("on the settings page a sample error points up, not to the page it is on", () => {
	assert.equal(onThisPage("OpenRouter did not accept this API key. Check the key in Read aloud settings."),
		"OpenRouter did not accept this API key. Check the key above.");
	assert.equal(onThisPage("Add an OpenRouter API key in Read aloud settings."), "Add an OpenRouter API key above.");
	assert.equal(onThisPage("The speech server had a problem."), "The speech server had a problem.");
});

/* ── The pill itself, on a linkedom root ─────────────────────────────────── */


const gw = globalThis as unknown as Record<string, unknown>;
if (gw.window === undefined) gw.window = globalThis;

// The stub Menu has no onHide and keeps no record of what was shown; give it both.
const shownMenus: Menu[] = [];
const menuProto = Menu.prototype as unknown as Record<string, unknown>;
menuProto.onHide = function (this: { hideCb?: () => void }, cb: () => void): void { this.hideCb = cb; };
menuProto.showAtPosition = function (this: Menu): Menu { shownMenus.push(this); return this; };
menuProto.hide = function (this: { hideCb?: () => void }): unknown { const cb = this.hideCb; this.hideCb = undefined; cb?.(); return this; };
/** What tests/stubs/obsidian.ts records for each menu item. */
interface StubMenuItem { title: string; checked: boolean | null; disabled: boolean; click: (() => void) | null }
const itemsOf = (m: Menu): StubMenuItem[] => (m as unknown as { items: StubMenuItem[] }).items;

function state(patch: Partial<PlayerState> = {}): PlayerState {
	return {
		status: "idle", stalled: false, away: false, rate: 1, rateRange: { min: 0.5, max: 3 },
		sleep: { kind: "off" }, autoTurn: true, flash: null, ...patch,
	};
}

function mountPill(): {
	ui: PlayerUi; root: HTMLElement; shell: Component; calls: string[];
	q: (cls: string) => HTMLElement; doc: Document;
} {
	const dom = obsidianDom();
	const root = dom.root();
	root.createDiv({ cls: "tmr-toc-toggle" });
	root.createEl("button", { cls: "tmr-bookmark-toggle" });
	root.createDiv({ cls: "tmr-highlights-toggle" });
	const calls: string[] = [];
	const actions: PlayerActions = {
		captureSelection: () => calls.push("capture"),
		toggle: () => calls.push("toggle"),
		stop: () => calls.push("stop"),
		skip: (d) => calls.push(`skip ${d}`),
		returnToVoice: () => calls.push("return"),
		readHere: () => calls.push("here"),
		setRate: (r) => calls.push(`rate ${r}`),
		setSleep: (c) => calls.push(`sleep ${JSON.stringify(c)}`),
		toggleAutoTurn: () => calls.push("autoTurn"),
		openVoicePicker: () => calls.push("voice"),
		openSettings: () => calls.push("settings"),
	};
	const ui = new PlayerUi(actions, {} as never);
	const shell = new Component();
	shell.load();
	ui.mount(root, shell);
	const q = (cls: string): HTMLElement => {
		const el = root.querySelector(`.${cls}`);
		assert.ok(el, cls);
		return el as HTMLElement;
	};
	return { ui, root, shell, calls, q, doc: dom.document };
}

/** Compares by identity: a failing assert.equal on two DOM elements hangs while it prints them. */
function assertFocus(doc: Document, el: Element): void {
	const at = doc.activeElement as HTMLElement | null;
	assert.ok(at === el, `focus is on ${at?.className || at?.tagName}`);
}

const click = (el: HTMLElement): void => { el.dispatchEvent(new (el.win as unknown as { Event: typeof Event }).Event("click", { bubbles: true })); };

test("pill: hidden while idle, shown otherwise; idle moves focus out of the pill to the toggle", () => {
	const { ui, q, doc } = mountPill();
	const pill = q("tmr-tts-player");
	ui.update(state());
	assert.ok(pill.hasClass("tmr-hidden"));
	ui.update(state({ status: "playing" }));
	assert.ok(!pill.hasClass("tmr-hidden"));
	q("tmr-tts-close").focus();
	ui.update(state());
	assert.ok(pill.hasClass("tmr-hidden"));
	assertFocus(doc, q("tmr-tts-toggle"));
});

test("pill: aria-pressed, the play label and the busy state follow the status", () => {
	const { ui, q } = mountPill();
	const toggle = q("tmr-tts-toggle");
	const play = q("tmr-tts-play");
	const pill = q("tmr-tts-player");
	ui.update(state({ status: "loading" }));
	assert.equal(toggle.getAttribute("aria-pressed"), "true");
	assert.equal(play.getAttribute("aria-label"), "Loading");
	assert.equal(play.getAttribute("aria-busy"), "true");
	assert.ok(pill.hasClass("tmr-tts-loading"));
	ui.update(state({ status: "playing" }));
	assert.equal(play.getAttribute("aria-label"), "Pause");
	assert.equal(play.getAttribute("aria-busy"), null);
	assert.ok(!pill.hasClass("tmr-tts-loading"));
	ui.update(state({ status: "playing", stalled: true }));
	assert.equal(play.getAttribute("aria-busy"), "true");
	ui.update(state({ status: "paused" }));
	assert.equal(toggle.getAttribute("aria-pressed"), "false");
	assert.equal(play.getAttribute("aria-label"), "Play");
	assert.equal(play.getAttribute("aria-busy"), null);
});

test("pill: away swaps the skips for Return and Read here, and focus goes with them", () => {
	const { ui, q, doc } = mountPill();
	ui.update(state({ status: "playing" }));
	const back = q("tmr-tts-back");
	const forward = q("tmr-tts-forward");
	const ret = q("tmr-tts-return");
	const here = q("tmr-tts-here");
	back.focus();
	ui.update(state({ status: "playing", away: true }));
	assert.ok(back.hasClass("tmr-hidden") && forward.hasClass("tmr-hidden"));
	assert.ok(!ret.hasClass("tmr-hidden") && !here.hasClass("tmr-hidden"));
	assertFocus(doc, ret);
	ui.update(state({ status: "playing", away: false }));
	assertFocus(doc, back);
	forward.focus();
	ui.update(state({ status: "playing", away: true }));
	assertFocus(doc, here);
});

test("pill: Read here's accessible name starts with its visible text (WCAG 2.5.3)", () => {
	const { q } = mountPill();
	const here = q("tmr-tts-here");
	const name = here.getAttribute("aria-label") ?? "";
	assert.ok(name.startsWith(here.textContent ?? "-"), name);
	const ret = q("tmr-tts-return");
	assert.ok((ret.getAttribute("aria-label") ?? "").startsWith(ret.textContent ?? "-"));
});

test("pill: the speed label shows the rate; a flash shows apart from it, in a live region", () => {
	const { ui, q } = mountPill();
	const label = q("tmr-tts-speed-label");
	const flash = q("tmr-tts-flash");
	ui.update(state({ status: "playing", rate: 1.25 }));
	assert.equal(label.textContent, "1.25×");
	assert.equal(q("tmr-tts-speed").getAttribute("aria-label"), "Speed 1.25×");
	assert.ok(flash.hasClass("tmr-hidden"));
	ui.update(state({ status: "playing", rate: 1.25, flash: "Volume 0%" }));
	// The speed button keeps its width: its text does not change.
	assert.equal(label.textContent, "1.25×");
	assert.equal(flash.textContent, "Volume 0%");
	assert.ok(!flash.hasClass("tmr-hidden"));
	assert.equal(flash.getAttribute("role"), "status");
	assert.equal(flash.getAttribute("aria-live"), "polite");
	ui.update(state({ status: "playing", rate: 1.25, flash: null }));
	assert.ok(flash.hasClass("tmr-hidden"));
});

test("pill: the sleep dot and the More label show a running timer", () => {
	const { ui, q } = mountPill();
	ui.update(state({ status: "playing", sleep: { kind: "minutes", minutes: 10 } }));
	assert.ok(q("tmr-tts-player").hasClass("tmr-tts-sleeping"));
	assert.equal(q("tmr-tts-more").getAttribute("aria-label"), "More, sleep timer on");
	ui.update(state({ status: "playing" }));
	assert.ok(!q("tmr-tts-player").hasClass("tmr-tts-sleeping"));
	assert.equal(q("tmr-tts-more").getAttribute("aria-label"), "More");
});

test("toolbar order: pill, Listen, bookmark, so Tab follows the screen from left to right", () => {
	const { root } = mountPill();
	const kids = Array.from(root.children).map((el) => el.className.split(" ")[0]);
	const pill = kids.indexOf("tmr-tts-player");
	const toggle = kids.indexOf("tmr-tts-toggle");
	const bookmark = kids.indexOf("tmr-bookmark-toggle");
	assert.ok(pill >= 0 && pill < toggle && toggle < bookmark, kids.join(","));
	assert.ok(kids.indexOf("tmr-toc-toggle") < pill);
});

test("toolbar order without a bookmark: the toggle and pill are still added", () => {
	const dom = obsidianDom();
	const root = dom.root();
	const ui = new PlayerUi({} as PlayerActions, {} as never);
	const shell = new Component();
	shell.load();
	ui.mount(root, shell);
	const kids = Array.from(root.children).map((el) => el.className.split(" ")[0]);
	assert.deepEqual(kids, ["tmr-tts-player", "tmr-tts-toggle"]);
});

test("pill: buttons call their actions; pill clicks never reach the reader; mousedown keeps focus", () => {
	const { q, root, calls } = mountPill();
	let reachedRoot = 0;
	root.addEventListener("click", () => { reachedRoot++; });
	click(q("tmr-tts-play"));
	click(q("tmr-tts-back"));
	click(q("tmr-tts-forward"));
	click(q("tmr-tts-return"));
	click(q("tmr-tts-here"));
	click(q("tmr-tts-close"));
	assert.deepEqual(calls, ["toggle", "skip -1", "skip 1", "return", "here", "stop"]);
	assert.equal(reachedRoot, 0);
	const down = new (root.win as unknown as { Event: typeof Event }).Event("mousedown", { cancelable: true });
	q("tmr-tts-play").dispatchEvent(down);
	assert.ok(down.defaultPrevented);
});

test("pill: pointerdown on the toggle and the play button captures the selection first", () => {
	const { q, calls } = mountPill();
	const Ev = (q("tmr-tts-play").win as unknown as { Event: typeof Event }).Event;
	q("tmr-tts-toggle").dispatchEvent(new Ev("pointerdown"));
	q("tmr-tts-play").dispatchEvent(new Ev("pointerdown"));
	q("tmr-tts-back").dispatchEvent(new Ev("pointerdown"));
	assert.deepEqual(calls, ["capture", "capture"]);
});

test("speed menu: ticks the current preset, disables presets out of range, and reports aria-expanded", () => {
	const { ui, q, calls } = mountPill();
	const speed = q("tmr-tts-speed");
	assert.equal(speed.getAttribute("aria-expanded"), "false");
	ui.update(state({ status: "playing", rate: 1.25, rateRange: { min: 0.5, max: 2 } }));
	shownMenus.length = 0;
	click(speed);
	const menu = shownMenus[0];
	assert.ok(menu);
	assert.equal(speed.getAttribute("aria-expanded"), "true");
	const items = itemsOf(menu);
	assert.deepEqual(items.filter((i) => i.checked).map((i) => i.title), ["1.25×"]);
	assert.deepEqual(items.filter((i) => i.disabled).map((i) => i.title), ["2.5×", "3×"]);
	assert.equal(items[items.length - 1].title, "More speeds…");
	items.find((i) => i.title === "1.5×")?.click?.();
	assert.deepEqual(calls, ["rate 1.5"]);
	menu.hide();
	assert.equal(speed.getAttribute("aria-expanded"), "false");
});

test("More menu: its items, the sleep submenu, and aria-expanded on the owner", async () => {
	const { ui, q, calls } = mountPill();
	const more = q("tmr-tts-more");
	ui.update(state({ status: "playing", autoTurn: false }));
	shownMenus.length = 0;
	click(more);
	const menu = shownMenus[0];
	assert.equal(more.getAttribute("aria-expanded"), "true");
	const items = itemsOf(menu);
	assert.deepEqual(items.map((i) => i.title), ["Voice…", "Sleep timer…", "Turn pages automatically", "Stop", "Read aloud settings…"]);
	assert.equal(items[2].checked, false);
	items[0].click?.();
	items[2].click?.();
	items[3].click?.();
	items[4].click?.();
	assert.deepEqual(calls, ["voice", "autoTurn", "stop", "settings"]);
	items[1].click?.();
	await new Promise((r) => window.setTimeout(r, 5));
	const sleep = shownMenus[shownMenus.length - 1];
	assert.notEqual(sleep, menu);
	assert.equal(more.getAttribute("aria-expanded"), "true");
	const sleepItems = itemsOf(sleep);
	assert.deepEqual(sleepItems.map((i) => i.title), ["Off", "5 minutes", "10 minutes", "15 minutes", "30 minutes", "45 minutes", "60 minutes", "End of chapter"]);
	assert.equal(sleepItems[0].checked, true);
	sleepItems[3].click?.();
	assert.equal(calls[calls.length - 1], `sleep ${JSON.stringify({ kind: "minutes", minutes: 15 })}`);
	sleep.hide();
	assert.equal(more.getAttribute("aria-expanded"), "false");
});

test("pillRect: null while idle, a rectangle while the pill shows", () => {
	const { ui, q } = mountPill();
	ui.update(state());
	assert.equal(ui.pillRect(), null);
	ui.update(state({ status: "playing" }));
	const pill = q("tmr-tts-player");
	// linkedom does no layout: give the pill a box.
	(pill as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
		({ top: 669, bottom: 718, left: 10, right: 380, width: 370, height: 49 }) as DOMRect;
	assert.deepEqual(ui.pillRect() && { top: ui.pillRect()?.top, bottom: ui.pillRect()?.bottom }, { top: 669, bottom: 718 });
});

test("L1-PHONE-1, L2-DESKTOP-1: pillRect spans the whole line in every bottom placement", () => {
	// Node has no DOMRect; Obsidian (Electron and the mobile web views) does.
	const g = globalThis as unknown as { DOMRect?: unknown };
	g.DOMRect ??= class {
		constructor(public x = 0, public y = 0, public width = 0, public height = 0) {}
		get left(): number { return this.x; }
		get top(): number { return this.y; }
		get right(): number { return this.x + this.width; }
		get bottom(): number { return this.y + this.height; }
	};
	const { ui, root, q } = mountPill();
	ui.update(state({ status: "playing" }));
	const pill = q("tmr-tts-player");
	(pill as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
		({ top: 669, bottom: 718, left: 37, right: 353, width: 316, height: 49 }) as DOMRect;
	(root as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
		({ top: 0, bottom: 844, left: 0, right: 390, width: 390, height: 844 }) as DOMRect;
	const edges = (): unknown => {
		const r = ui.pillRect();
		return r && { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
	};
	let phoneWidth = false;
	const win = root.win as unknown as { matchMedia: (q: string) => { matches: boolean } };
	const prev = win.matchMedia;
	win.matchMedia = (q) => ({ matches: phoneWidth && q === "(max-width: 550px)" });
	try {
		const OWN = { top: 669, bottom: 718, left: 37, right: 353 };
		const LINE = { top: 669, bottom: 718, left: 0, right: 390 };
		// Placement A (a wide pane in a wide window): the pill hangs in the top band and keeps its own box.
		assert.deepEqual(edges(), OWN);
		// A phone turned sideways tracks the navbar, but its window is wide: placement A too.
		root.addClass("tmr-navbar-tracked");
		assert.deepEqual(edges(), OWN);
		// Placements B1 and B2 (a window of 550px or less): the root's width, the pill's own top and bottom.
		phoneWidth = true;
		assert.deepEqual(edges(), LINE);
		// Placement C in a small window (no navbar: iPad Split View): the root's width too.
		root.removeClass("tmr-navbar-tracked");
		assert.deepEqual(edges(), LINE);
		// L2-DESKTOP-1, placement C in a narrow pane of a wide window: the root's width too.
		phoneWidth = false;
		root.addClass("tmr-tts-narrow");
		assert.deepEqual(edges(), LINE);
		// Back to a wide pane: read fresh, the pill's own box again.
		root.removeClass("tmr-tts-narrow");
		assert.deepEqual(edges(), OWN);
	} finally {
		win.matchMedia = prev;
	}
});

test("narrow pane: the root is marked at 550px or less, whatever the window width", () => {
	const dom = obsidianDom();
	const root = dom.root();
	let width = 420;
	(root as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => ({ width }) as DOMRect;
	let fire: (() => void) | null = null;
	let disconnected = 0;
	(dom.window as unknown as Record<string, unknown>).ResizeObserver = class {
		constructor(cb: () => void) { fire = cb; }
		observe(): void {}
		disconnect(): void { disconnected++; }
	};
	const ui = new PlayerUi({} as PlayerActions, {} as never);
	const shell = new Component();
	shell.load();
	ui.mount(root, shell);
	assert.ok(root.hasClass("tmr-tts-narrow"));
	width = 900;
	(fire as unknown as () => void)();
	assert.ok(!root.hasClass("tmr-tts-narrow"));
	width = 550;
	(fire as unknown as () => void)();
	assert.ok(root.hasClass("tmr-tts-narrow"));
	shell.unload();
	assert.equal(disconnected, 1);
});

/* ── Settings page helpers ───────────────────────────────────────────────── */

function appWith(readAloud: ReadAloudSettings, aiProviders: unknown[]): never {
	return { plugins: { plugins: { "reader-aloud": { settings: { readAloud, aiProviders } } } } } as never;
}

test("API key pre-fill takes only a provider on https://openrouter.ai itself", () => {
	const ra: ReadAloudSettings = { ...DEFAULT_READ_ALOUD };
	const look = (endpoint: string): string => existingOpenRouterKeyId(appWith(ra, [{ endpoint, apiKeyId: "k1" }]), ra);
	assert.equal(look("https://openrouter.ai/api/v1"), "k1");
	assert.equal(look("https://OpenRouter.AI/api/v1"), "k1");
	// Look-alike host, a path match, plain http and nonsense are not OpenRouter.
	assert.equal(look("https://openrouter.ai.my-proxy.example/api"), "");
	assert.equal(look("https://proxy.example/openrouter.ai/v1"), "");
	// F2-TST-8: hosts that only end in "openrouter.ai" are not it either.
	assert.equal(look("https://evil-openrouter.ai/api/v1"), "");
	assert.equal(look("https://x.notopenrouter.ai/"), "");
	assert.equal(look("http://openrouter.ai/api/v1"), "");
	assert.equal(look("openrouter.ai"), "");
	// The first real one wins over an earlier look-alike.
	const app = appWith(ra, [
		{ endpoint: "https://proxy.example/openrouter.ai/", apiKeyId: "proxy" },
		{ endpoint: "https://openrouter.ai/api/v1", apiKeyId: "real" },
	]);
	assert.equal(existingOpenRouterKeyId(app, ra), "real");
	// Another plugin's settings object is never used.
	assert.equal(existingOpenRouterKeyId(appWith({ ...ra }, [{ endpoint: "https://openrouter.ai/api/v1", apiKeyId: "x" }]), ra), "");
});

test("server address help: iPhone and iPad get a .local example the page accepts; Android keeps the numeric one", () => {
	const ios = endpointHint({ os: "ios", mobile: true, phone: true }, "http://localhost:8880/v1");
	assert.equal(ios.placeholder, "http://my-mac.local:8880/v1");
	assert.match(ios.desc, /my-mac\.local:8880\/v1/);
	assert.doesNotMatch(ios.desc + ios.placeholder, /192\.168/);
	const android = endpointHint({ os: "android", mobile: true, phone: true }, "http://localhost:8880/v1");
	assert.equal(android.placeholder, "http://192.168.1.20:8880/v1");
	const mac = endpointHint({ os: "mac", mobile: false, phone: false }, "http://localhost:11434/v1");
	assert.equal(mac.placeholder, "http://localhost:11434/v1");
});

test("OpenRouter voice row shows the catalogue name, or the id for a typed voice", () => {
	const model = { voices: [{ id: "af_heart", name: "Heart (US English, female)" }, { id: "bare", name: "" }] };
	assert.equal(voiceLabel(model, "af_heart"), "Heart (US English, female)");
	assert.equal(voiceLabel(model, "bare"), "bare");
	assert.equal(voiceLabel(model, "typed-voice"), "typed-voice");
	assert.equal(voiceLabel(null, "af_heart"), "af_heart");
	assert.equal(voiceLabel(model, null), "No voice chosen");
});

/* ── Voice picker headings ───────────────────────────────────────────────── */

test("voice picker: a current voice moved to the top is labelled Current, and no group heading repeats", () => {
	// A current French voice moved above the English group.
	const shown = [
		{ group: "Other languages" },
		{ group: "English" }, { group: "English" },
		{ group: "Other languages" }, { group: "Other languages" },
		{ group: "Less suited to books" },
	];
	const heads = shown.map((_, i) => voiceGroupHeading(shown, i, true)).filter((h) => h);
	assert.deepEqual(heads, ["Current voice", "English", "Other languages", "Less suited to books"]);
	// A current English voice moved first: the English group still gets its heading.
	const mine = [{ group: "English" }, { group: "English" }, { group: "Other languages" }];
	assert.deepEqual(mine.map((_, i) => voiceGroupHeading(mine, i, true)), ["Current voice", "English", "Other languages"]);
	// Nothing reordered: plain group headings.
	assert.deepEqual(mine.map((_, i) => voiceGroupHeading(mine, i, false)), ["English", "", "Other languages"]);
	assert.equal(voiceGroupHeading(mine, 9, false), "");
});

test("F2-UI-2: in a narrow pane, Stop hides while away, so its focus moves to Read here", () => {
	const { ui, root, q, doc } = mountPill();
	ui.update(state({ status: "playing" }));
	root.addClass("tmr-tts-narrow");
	const close = q("tmr-tts-close");
	close.focus();
	ui.update(state({ status: "playing", away: true }));
	assertFocus(doc, q("tmr-tts-here"));
});

test("F2-UI-2: in a wide pane Stop stays shown while away and keeps its focus", () => {
	const { ui, q, doc } = mountPill();
	ui.update(state({ status: "playing" }));
	const close = q("tmr-tts-close");
	close.focus();
	ui.update(state({ status: "playing", away: true }));
	assertFocus(doc, close);
});

test("F2-UI-3: a re-draw of the settings page after a voice change stops a sample still loading", () => {
	// The stub Setting builds no DOM, so the page cannot be drawn here; check the source instead.
	const src = readFileSync(new URL("../tts/settings-page.ts", import.meta.url), "utf8");
	const at = src.indexOf("\tdraw(focusKey: string | null): void {");
	assert.ok(at >= 0);
	const draw = src.slice(at, src.indexOf("\n\t}\n", at));
	const stop = draw.indexOf("if (focusKey !== null) stopSample();");
	assert.ok(stop >= 0, "draw stops the sample");
	assert.ok(stop < draw.indexOf("el.empty();"), "before the old Test voice button goes");
	for (const key of ["source", "preset"]) assert.ok(src.includes(`this.draw("${key}");`), `the ${key} change re-draws`);
});

test("F2-TST-12: opening the Speed menu over the More menu resets More's aria-expanded", () => {
	const { ui, q } = mountPill();
	const more = q("tmr-tts-more");
	const speed = q("tmr-tts-speed");
	ui.update(state({ status: "playing" }));
	shownMenus.length = 0;
	click(more);
	assert.equal(more.getAttribute("aria-expanded"), "true");
	click(speed);
	assert.equal(shownMenus.length, 2);
	assert.equal(more.getAttribute("aria-expanded"), "false");
	assert.equal(speed.getAttribute("aria-expanded"), "true");
});

/* ── The "More speeds…" slider ───────────────────────────────────────────── */

/** The stub Modal and Setting build no DOM: give the speed modal what it uses, and record the slider. */
function watchSpeedModal(root: HTMLElement): {
	slider: () => { el: HTMLInputElement; limits: number[]; value: number };
	reset: () => void;
	restore: () => void;
} {
	const modalProto = Modal.prototype as unknown as Record<string, unknown>;
	const settingProto = Setting.prototype as unknown as Record<string, unknown>;
	const saved = { open: modalProto.open, addSlider: settingProto.addSlider, addButton: settingProto.addButton };
	const g = globalThis as unknown as Record<string, unknown>;
	const savedCreateDiv = g.createDiv;
	let slider: { el: HTMLInputElement; limits: number[]; value: number } | null = null;
	let resetClick: (() => void) | null = null;
	g.createDiv = (o?: { cls?: string; text?: string }): HTMLElement => root.createDiv(o);
	modalProto.open = function (this: Record<string, unknown> & { onOpen(): void }): void {
		this.modalEl = root.createDiv();
		this.titleEl = root.createDiv();
		this.contentEl = root.createDiv();
		this.onOpen();
	};
	settingProto.addSlider = function (this: Record<string, unknown>, build: (c: unknown) => void): unknown {
		this.controlEl = root.createDiv();
		const el = root.createEl("input");
		const rec = { el, limits: [] as number[], value: Number.NaN };
		slider = rec;
		const component = {
			sliderEl: el,
			setLimits(min: number, max: number, step: number) { rec.limits = [min, max, step]; return component; },
			setValue(value: number) { rec.value = value; el.value = String(value); return component; },
		};
		build(component);
		return this;
	};
	settingProto.addButton = function (this: unknown, build: (c: unknown) => void): unknown {
		const component = {
			setButtonText() { return component; },
			onClick(cb: () => void) { resetClick = cb; return component; },
		};
		build(component);
		return this;
	};
	return {
		slider: () => { assert.ok(slider, "the speed modal opened"); return slider; },
		reset: () => { assert.ok(resetClick); resetClick(); },
		restore: () => {
			modalProto.open = saved.open;
			settingProto.addSlider = saved.addSlider;
			settingProto.addButton = saved.addButton;
			g.createDiv = savedCreateDiv;
		},
	};
}

test("d2-TEST-U3 More speeds during a fallback: the slider opens at the heard speed within the narrowed range, and a drag to the heard maximum chooses it", () => {
	const { ui, root, q, calls } = mountPill();
	const modal = watchSpeedModal(root);
	try {
		// What the controller shows while a system voice that stops at 2 stands in for a saved 2.5 (d1-CODE-U5).
		ui.update(state({ status: "playing", rate: 2, rateRange: { min: 0.5, max: 2 } }));
		shownMenus.length = 0;
		click(q("tmr-tts-speed"));
		const more = itemsOf(shownMenus[0]).find((i) => i.title === "More speeds…");
		assert.ok(more?.click);
		more.click();
		const s = modal.slider();
		assert.deepEqual(s.limits, [0.5, 2, 0.05], "the slider offers only the speeds the system voice reads at");
		assert.equal(s.value, 2, "it opens at the heard speed");
		assert.ok(root.querySelector(".tmr-tts-speed-value")?.textContent === "2×", "the value label shows the heard speed");
		assert.deepEqual(calls, [], "opening chooses nothing");
		const drag = (value: number): void => {
			s.el.value = String(value);
			s.el.dispatchEvent(new (s.el.win as unknown as { Event: typeof Event }).Event("input"));
		};
		drag(1.5);
		drag(2);
		// The controller saves the 2 that is heard with no restart (d2-CODE-U6).
		assert.deepEqual(calls, ["rate 1.5", "rate 2"], "a drag that ends on the heard maximum chooses 2, never more");
		drag(2.5);
		assert.equal(calls[calls.length - 1], "rate 2", "a value past the narrowed range is held at its edge");
		modal.reset();
		assert.equal(calls[calls.length - 1], "rate 1");
	} finally {
		modal.restore();
	}
});

test("d2-TEST-U3 More speeds: a shown speed above the range opens the slider at the range's edge", () => {
	const { ui, root, q, calls } = mountPill();
	const modal = watchSpeedModal(root);
	try {
		ui.update(state({ status: "playing", rate: 2.5, rateRange: { min: 0.5, max: 2 } }));
		shownMenus.length = 0;
		click(q("tmr-tts-speed"));
		itemsOf(shownMenus[0]).find((i) => i.title === "More speeds…")?.click?.();
		assert.equal(modal.slider().value, 2);
		assert.deepEqual(calls, []);
	} finally {
		modal.restore();
	}
});
