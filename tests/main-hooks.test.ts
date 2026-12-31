// reader-aloud: checks on main.ts hooks that the unit tests cannot load (main.ts needs a real Obsidian).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setImmediate } from "node:timers";
import { compileFunction } from "node:vm";
import { READER_EXTENSIONS } from "../epub";

const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");

function body(signature: string): string {
	const at = main.indexOf(signature);
	assert.ok(at >= 0, `${signature} is in main.ts`);
	return main.slice(at, main.indexOf("\n\t}\n", at));
}

test("RS-2: after onload stops for Third Mind Reader, onunload returns before touching the page", () => {
	const load = body("\tasync onload(): Promise<void> {");
	const notice = load.indexOf("Turn off Third Mind Reader");
	assert.ok(notice >= 0);
	const afterNotice = load.slice(notice, load.indexOf("return;", notice));
	assert.match(afterNotice, /this\.blockedByUpstream = true;/);
	const unload = body("\tonunload(): void {");
	const guard = unload.indexOf("if (this.blockedByUpstream) return;");
	assert.ok(guard >= 0, "onunload has the guard");
	assert.ok(guard < unload.indexOf("removeClass"), "the guard comes before the body class is removed");
	assert.ok(guard < unload.indexOf("disposeReadAloud"), "and before the module disposals");
});

test("RS-1: the voice position is only stored for the book that is open", () => {
	const record = body("\tprivate recordVoicePosition(");
	assert.match(record, /path !== this\.currentFile\?\.path/);
});

test("F2-GAP-2: on touch the Listen button stays tappable while a selection is live", () => {
	const at = main.indexOf('this.registerDomEvent(document, "selectionchange"');
	assert.ok(at >= 0);
	const handler = main.slice(at, main.indexOf("});", at));
	assert.match(handler, /toggleClass\("tmr-tts-selecting"/);
	const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
	const touch = css.slice(css.indexOf("@media (hover: none) {", css.indexOf("reader-aloud: begin")));
	const block = touch.slice(0, touch.indexOf("\n}\n"));
	assert.match(block, /:not\(\.tmr-chrome-visible\):not\(\.tmr-tts-selecting\) \.tmr-tts-toggle \{\s*pointer-events: none;/);
	assert.match(block, /\.tmr-root\.tmr-tts-selecting \.tmr-tts-toggle \{\s*opacity: 1;/);
});

test("F2-LIVE-D-1: with the quick-highlight note open and empty, the selection it holds is the start", () => {
	const host = main.slice(main.indexOf("\t\t\tselectionRange: () => {"), main.indexOf("\t\t\tclearSelection:"));
	assert.match(host, /return this\.quickHighlightRange\(\);/);
	const fallback = body("\tprivate quickHighlightRange(): Range | null {");
	assert.match(fallback, /this\.editingNoteIdx !== null/);
	assert.match(fallback, /field\.value\.trim\(\) !== ""/);
	assert.match(fallback, /cursorsToRanges\(this\.activeHighlight\)/);
});

test("F2-RDR-2: a voice position marks the share read as due, and a reopen at that place saves it", () => {
	const record = body("\tprivate recordVoicePosition(");
	assert.match(record, /lastRead: Date\.now\(\), pctDue: true, voiceAnchor: true \}/);
	const at = main.indexOf("if (start.anchor && await this.mountAtAnchor(start.anchor)) {");
	assert.ok(at >= 0, "the restore path has a block after the anchor lands");
	const branch = main.slice(at, main.indexOf("return;", at));
	assert.match(branch, /stored\?\.pctDue && this\.countsReady\) this\.schedulePositionSave\(\);/);
	assert.match(body("\tprivate finishCounting(): void {"), /stored\?\.pctDue && !stored\.voiceAnchor\) this\.schedulePositionSave\(\);/);
});

/** Source with line comments taken out, so a comment cannot pass a check on code. */
const code = (src: string): string => src.replace(/\/\/[^\n]*/g, "");

test("RC3-SURFACE-1: a finished count keeps the place the voice stored; the next save of the page clears the mark", () => {
	assert.match(code(body("\tprivate recordVoicePosition(")), /\.\.\.existing,[\s\S]*?pctDue: true, voiceAnchor: true \}/);
	const finish = code(body("\tprivate finishCounting(): void {"));
	assert.match(finish, /if \(stored\?\.pctDue && !stored\.voiceAnchor\) this\.schedulePositionSave\(\);/);
	assert.ok(!/\?\.pctDue\) this\.schedulePositionSave\(\);/.test(finish), "no save that ignores the voice mark");
	// The reopen at the stored anchor still saves: there the page on screen is the voice's place.
	const at = main.indexOf("if (start.anchor && await this.mountAtAnchor(start.anchor)) {");
	const branch = code(main.slice(at, main.indexOf("return;", at)));
	assert.match(branch, /if \(stored\) stored\.voiceAnchor = undefined;[\s\S]*stored\?\.pctDue && this\.countsReady\) this\.schedulePositionSave\(\);/);
});

test("C1-TESTS-2: a page save clears the voice mark (the real writeBookPosition on a stand-in view)", () => {
	const src = body("\tprivate writeBookPosition(");
	const write = compileFunction(src.slice(src.indexOf("{") + 1), ["path", "anchor"]) as (path: string, anchor: unknown) => void;
	const positions: Record<string, Record<string, unknown>> = {
		"b.epub": { anchor: { para: 1, prefix: "x", char: 0 }, pct: 0.2, pctDue: true, voiceAnchor: true },
	};
	const view = {
		currentUnitIndex: 2, currentSpread: 3, countsReady: true, totalSpreads: 10,
		plugin: { settings: { bookPositions: positions }, updateLibraryProgress: () => undefined },
		getProgressFraction: () => 0.5,
		getCurrentUnit: () => ({ startSpine: 1, spreadCount: 4 }),
	};
	write.call(view, "b.epub", null);
	const saved = positions["b.epub"];
	assert.equal(saved.voiceAnchor, undefined);
	assert.equal(saved.pctDue, undefined);
	assert.equal(saved.pct, 0.5);
	assert.equal(saved.spread, 3);
});

test("L3-PHONE-3: the page is at rest on its page start only, and not while a stacked spread still slides", () => {
	const src = body("\tprivate readAloudAtRest(");
	const atRest = compileFunction(src.slice(src.indexOf("{") + 1), ["content"]) as (content: unknown) => boolean;
	let position = 740;
	let translate = "none";
	const view = {
		currentSpread: 2,
		getNavigationStride: () => 370,
		pageFlow: { position: () => position, pageStart: (_content: unknown, stride: number, n: number) => n * stride },
	};
	const g = globalThis as unknown as { getComputedStyle?: unknown };
	const before = g.getComputedStyle;
	g.getComputedStyle = () => ({ translate });
	try {
		assert.equal(atRest.call(view, {}), true, "on the page start");
		position = 741.5;
		assert.equal(atRest.call(view, {}), true, "rounding");
		position = 600;
		assert.equal(atRest.call(view, {}), false, "mid-slide or mid-glide");
		position = 740;
		translate = "0px 120px";
		assert.equal(atRest.call(view, {}), false, "a stacked spread slides by translate");
		translate = "0px";
		assert.equal(atRest.call(view, {}), true);
	} finally {
		g.getComputedStyle = before;
	}
	// place() reports it, and the controller's pill turn waits for it.
	assert.match(body("\t\t\tplace: () => {"), /settled: !this\.contentNode \|\| this\.readAloudAtRest\(this\.contentNode\)/);
});

test("F2-LIVE-T-1: a tablet's help sheet lists every read-aloud key, the same set as a computer", () => {
	const groups = body("function helpGroups(");
	const listening = groups.slice(groups.indexOf('heading: "Listening"'), groups.indexOf('heading: "Annotating'));
	const touch = listening.slice(listening.indexOf("? ["), listening.indexOf(": listenKeys"));
	assert.match(touch, /Platform\.isTablet \? \[\{ key: "p", desc: "With a keyboard: play or pause" \}, \.\.\.listenKeys\.slice\(1\)\]/);
	for (const key of ['"Shift P"', '"Shift ← / →"', '", / ."', '"Shift ↑ / ↓"']) assert.ok(groups.includes(`key: ${key}`), key);
});

test("F2-LIVE-P-01: on a phone, Return and Read here are 44px tall, because overflow clips their reach", () => {
	const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
	const aloud = css.slice(css.indexOf("reader-aloud: begin"));
	const phone = aloud.slice(aloud.indexOf("/* Placements B and C: phone-sized. */"));
	assert.match(phone, /button\.tmr-tts-text \{\s*padding: 0 4px;\s*height: 44px;\s*line-height: 44px;/);
});

test("F2-LIVE-P-03: no automatic turn while a re-layout is pending or running", () => {
	assert.match(body("\tprivate readAloudCanTurn(): boolean {"), /&& !this\.readAloudRelayout/);
	const open = body("\tasync onOpen(): Promise<void> {");
	const observer = open.slice(open.indexOf("new ResizeObserver"), open.indexOf("}, 250);"));
	assert.ok(observer.indexOf("this.readAloudRelayout = true;") >= 0, "the observer marks a pending re-layout");
	assert.ok(observer.indexOf("this.readAloudRelayout = true;") < observer.indexOf("window.setTimeout"), "before the 250 ms wait");
	const queue = body("\tprivate queueResize(): void {");
	const skip = queue.slice(queue.indexOf("if (this.softKeyboardUp()) {"), queue.indexOf("return;", queue.indexOf("if (this.softKeyboardUp()) {")));
	assert.match(skip, /this\.readAloudRelayout = false;/);
	assert.match(queue, /finally \{\s*(\/\/[^\n]*\s*)?if \(--this\.readAloudPasses === 0 && this\.resizeTimer === null\) this\.readAloudRelayout = false;\s*\}/);
});

test("RC1-SURFACE-1: a resize that waits in its timer keeps automatic turns off after the running pass ends", async () => {
	// Runs the real observer callback and queueResize from main.ts against a stand-in view.
	const queueSrc = body("\tprivate queueResize(): void {");
	const open = body("\tasync onOpen(): Promise<void> {");
	const start = open.indexOf("new ResizeObserver(() => {") + "new ResizeObserver(() => {".length;
	const observerSrc = open.slice(start, open.indexOf("\n\t\t});", start));
	let timer: (() => void) | null = null;
	const win = {
		setTimeout: (fn: () => void) => { timer = fn; return 1; },
		clearTimeout: () => { timer = null; },
	};
	const passes: Array<() => void> = [];
	const view: Record<string, unknown> = {
		readAloudRelayout: false,
		readAloudPasses: 0,
		resizeTimer: null,
		layoutPassId: 0,
		syncFrameClearance: () => undefined,
		softKeyboardUp: () => false,
		applyFrozenHeight: () => undefined,
		contentEl: { removeClass: () => undefined },
		handleResize: () => new Promise<void>((resolve) => passes.push(resolve)),
		runLayoutPass: (fn: () => Promise<void>) => fn(),
	};
	const queueResize = compileFunction(queueSrc.slice(queueSrc.indexOf("{") + 1), ["window"]) as (w: unknown) => void;
	const observer = compileFunction(observerSrc, ["window"]) as (w: unknown) => void;
	view.queueResize = () => queueResize.call(view, win);
	const fire = () => { const t = timer; timer = null; t?.(); };
	const settle = () => new Promise((r) => setImmediate(r));

	observer.call(view, win);
	assert.equal(view.readAloudRelayout, true);
	fire(); // pass 1 starts
	observer.call(view, win); // a second size change waits in its 250 ms timer
	passes.shift()?.();
	await settle();
	assert.equal(view.readAloudRelayout, true, "still pending: the waiting timer will re-lay out");
	fire(); // pass 2 starts
	passes.shift()?.();
	await settle();
	assert.equal(view.readAloudRelayout, false, "clear once nothing waits");
});

test("RC2-LOGIC-3: the keyboard coming up while a pass runs keeps automatic turns off until it ends", async () => {
	// Runs the real observer callback and queueResize from main.ts against a stand-in view.
	const queueSrc = body("\tprivate queueResize(): void {");
	const open = body("\tasync onOpen(): Promise<void> {");
	const start = open.indexOf("new ResizeObserver(() => {") + "new ResizeObserver(() => {".length;
	const observerSrc = open.slice(start, open.indexOf("\n\t\t});", start));
	let timer: (() => void) | null = null;
	const win = {
		setTimeout: (fn: () => void) => { timer = fn; return 1; },
		clearTimeout: () => { timer = null; },
	};
	const passes: Array<() => void> = [];
	let keyboard = false;
	const view: Record<string, unknown> = {
		readAloudRelayout: false,
		readAloudPasses: 0,
		resizeTimer: null,
		layoutPassId: 0,
		syncFrameClearance: () => undefined,
		softKeyboardUp: () => keyboard,
		applyFrozenHeight: () => undefined,
		contentEl: { removeClass: () => undefined },
		handleResize: () => new Promise<void>((resolve) => passes.push(resolve)),
		runLayoutPass: (fn: () => Promise<void>) => fn(),
	};
	const queueResize = compileFunction(queueSrc.slice(queueSrc.indexOf("{") + 1), ["window"]) as (w: unknown) => void;
	const observer = compileFunction(observerSrc, ["window"]) as (w: unknown) => void;
	view.queueResize = () => queueResize.call(view, win);
	const fire = () => { const t = timer; timer = null; t?.(); };
	const settle = () => new Promise((r) => setImmediate(r));

	observer.call(view, win);
	fire(); // the pass starts
	keyboard = true;
	(view.queueResize as () => void)(); // onSheetKeyboard while the pass runs
	assert.equal(view.readAloudRelayout, true, "the pass still runs");
	passes.shift()?.();
	await settle();
	assert.equal(view.readAloudRelayout, false, "clear once the pass ends");
});

test("MD-H1: Markdown notes never join the reader's file types or the importer", () => {
	assert.deepEqual(READER_EXTENSIONS, ["epub", "fb2", "fbz"]);
	// book-import.ts needs more of Obsidian than the test stub has, so its list is read as text.
	const importer = readFileSync(new URL("../book-import.ts", import.meta.url), "utf8");
	const list = /^export const IMPORT_EXTENSIONS = (.*);$/m.exec(importer)?.[1];
	assert.equal(list, '[...READER_EXTENSIONS, "pdf"]');
});
