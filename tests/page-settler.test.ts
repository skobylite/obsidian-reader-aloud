// reader-aloud: the vertical page settler on a linkedom page (L-PHONE-3-02).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PageSettler, type SettlerHost } from "../page-flow";
import { obsidianDom } from "./helpers/obsidian-dom";

const world = obsidianDom();
const g = globalThis as unknown as Record<string, unknown>;
g.document = world.document;
g.window = world.window;
g.createDiv = (o?: { cls?: string }) => world.document.body.createDiv(o);
// The settler reads the turn speed and the clip of the box; nothing is styled here.
const style = { visibility: "visible", display: "block", lineHeight: "24px", clipPath: "", getPropertyValue: () => "0ms" };
(world.window as unknown as { getComputedStyle: () => unknown }).getComputedStyle = () => style;
g.getComputedStyle = () => style;
const win = world.window as unknown as Record<string, unknown>;
win.requestAnimationFrame = () => 0;
win.cancelAnimationFrame = () => undefined;
win.setTimeout = () => 0;
win.clearTimeout = () => undefined;
win.getSelection = () => null;

interface Fake extends SettlerHost {
	count: number;
	recounts: number;
	turns: number[];
}

/** A note's host: one page counted when the touch begins, `after` once it is counted again. */
function host(after: number): Fake {
	const h: Fake = {
		count: 1,
		recounts: 0,
		turns: [],
		selecting: () => false,
		page: () => 0,
		canTurn: (direction) => (direction > 0 ? h.count > 1 : false),
		recount: () => {
			h.recounts++;
			h.count = after;
		},
		turn: (direction) => { h.turns.push(direction); },
		arrive: () => undefined,
		scrolledOn: () => undefined,
		wordAfter: () => null,
	};
	return h;
}

function touch(target: EventTarget, type: string, y: number, at: number): void {
	const e = new world.window.Event(type, { bubbles: true, cancelable: true });
	const touches = type === "touchend" ? [] : [{ clientX: 100, clientY: y }];
	Object.defineProperty(e, "touches", { value: touches });
	Object.defineProperty(e, "timeStamp", { value: at });
	target.dispatchEvent(e);
}

function settle(h: Fake): { scroller: HTMLElement; swipeUp: () => void; swipeDown: () => void } {
	const root = world.root();
	const scroller = root.createDiv("tmr-spread");
	const content = scroller.createDiv("tmr-content");
	const settler = new PageSettler(scroller, content, h);
	settler.load();
	const swipe = (from: number, to: number): void => {
		touch(scroller, "touchstart", from, 0);
		for (let k = 1; k <= 4; k++) touch(scroller, "touchmove", from + ((to - from) * k) / 4, k * 40);
		touch(world.document, "touchend", to, 200);
	};
	return { scroller, swipeUp: () => swipe(500, 300), swipeDown: () => swipe(300, 500) };
}

test("L-PHONE-3-02 a swipe up right after a note opens turns the page once its pages are counted again", () => {
	const h = host(3);
	settle(h).swipeUp();
	assert.equal(h.recounts, 1, "the stale count is checked once, when the page starts to move");
	assert.deepEqual(h.turns, [1], "the page turns");
});

test("L-PHONE-3-02 a swipe with pages known turns at once and counts nothing again", () => {
	const h = host(3);
	h.count = 3;
	settle(h).swipeUp();
	assert.equal(h.recounts, 0);
	assert.deepEqual(h.turns, [1]);
});

test("L-PHONE-3-02 on a real last page the swipe still snaps home and turns nothing", () => {
	const h = host(1);
	settle(h).swipeUp();
	assert.equal(h.recounts, 1);
	assert.deepEqual(h.turns, []);
});

test("L-PHONE-3-02 a swipe down on the first page is left to Obsidian, with nothing counted", () => {
	const h = host(3);
	settle(h).swipeDown();
	assert.equal(h.recounts, 0);
	assert.deepEqual(h.turns, []);
});

test("L-PHONE-3-02 the reader counts again only for a note: a book's swipe is as before", () => {
	const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
	assert.match(main, /recount: \(\) => \{\s*if \(this\.isNote\) this\.recutPages\(\);/);
});
