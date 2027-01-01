// reader-aloud: the desktop vertical turn (spread-slide.ts) with "Pages on screen: One" in a wide pane.
// Fake elements stand in for the DOM: the test checks where the copy sits and how far each part moves.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SpreadSlide } from "../spread-slide";

interface FakeAnimation { keyframes: unknown; cancelled: boolean; finished: Promise<void>; cancel(): void }

class FakeEl {
	classes = new Set<string>();
	css: Record<string, string> = {};
	style = { transform: "", columnWidth: "" };
	computed: Record<string, string> = {};
	children: FakeEl[] = [];
	animations: FakeAnimation[] = [];
	isConnected = true;
	inert = false;
	ariaHidden: string | null = null;
	clientWidth = 0;
	clientHeight = 0;
	className = "";
	firstElementChild: FakeEl | null = null;

	createDiv(o: { cls: string }): FakeEl {
		const el = new FakeEl();
		el.className = o.cls;
		this.children.push(el);
		return el;
	}
	addClass(...names: string[]): void { for (const n of names) this.classes.add(n); }
	removeClass(...names: string[]): void { for (const n of names) this.classes.delete(n); }
	setCssStyles(styles: Record<string, string>): void { Object.assign(this.css, styles); }
	appendChild(el: FakeEl): void { this.children.push(el); }
	remove(): void { this.isConnected = false; }
	querySelectorAll(): FakeEl[] { return []; }
	cloneNode(): FakeEl {
		const el = new FakeEl();
		el.computed = { ...this.computed };
		return el;
	}
	animate(keyframes: unknown): FakeAnimation {
		const a: FakeAnimation = { keyframes, cancelled: false, finished: new Promise<void>(() => undefined), cancel: () => { a.cancelled = true; } };
		this.animations.push(a);
		return a;
	}
}

const g = globalThis as unknown as Record<string, unknown>;

test("SAFE-U4: One page with Vertical turns on a desktop: the copy covers the one centred page and both move by the pane height", async () => {
	const timers: Array<() => void> = [];
	const saved = { window: g.window, getComputedStyle: g.getComputedStyle };
	g.window = {
		setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; },
		clearTimeout: () => undefined,
		requestIdleCallback: (fn: () => void) => { fn(); },
		matchMedia: () => ({ matches: false }),
	};
	g.getComputedStyle = (el: FakeEl) => ({ ...el.computed, getPropertyValue: (name: string) => el.computed[name] ?? "" });
	try {
		// A 2400 px pane in single layout: one 700 px page, the side padding centres it.
		const spread = new FakeEl();
		spread.clientWidth = 2400;
		spread.clientHeight = 900;
		spread.computed = { paddingLeft: "850px", paddingTop: "33px" };
		const content = new FakeEl();
		content.firstElementChild = new FakeEl();
		content.clientWidth = 700;
		content.clientHeight = 851;
		content.computed = { width: "700px", height: "851px", translate: "0px 0px", opacity: "1", fontSize: "16px", "--tmr-page-turn-duration": "250ms" };
		const slide = new SpreadSlide(spread as unknown as HTMLElement, content as unknown as HTMLElement);
		slide.load();
		slide.prepare();
		for (const fn of timers.splice(0)) fn();
		const copy = spread.children.find((el) => el.classes.has("tmr-slide-copy"));
		assert.ok(copy, "a copy of the page is made ahead");
		assert.deepEqual(copy.css, { left: "850px", top: "33px", width: "700px", height: "851px" }, "the copy sits on the centred page only");
		assert.equal(copy.classes.has("tmr-slide-parked"), true);

		let turned = 0;
		await slide.run(1, () => { turned++; return Promise.resolve(); });
		assert.equal(turned, 1);
		assert.deepEqual(content.animations[0].keyframes, [{ translate: "0 900px", opacity: 0.2 }, { translate: "0 0", opacity: 1 }], "the new page comes up by the pane height");
		assert.deepEqual(copy.animations[0].keyframes, [{ translate: "0 0px", opacity: "1" }, { translate: "0 -900px", opacity: 0.2 }], "the old page leaves by the pane height");
		assert.equal(copy.classes.has("tmr-slide-parked"), false);
		slide.unload();
		assert.equal(copy.isConnected, false, "unload removes the copy");
	} finally {
		g.window = saved.window;
		g.getComputedStyle = saved.getComputedStyle;
	}
});
