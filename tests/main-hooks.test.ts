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

test("L-PHONE-2-07: in a note on a phone or tablet, table cells of up to four columns keep a floor, so a short header word stays whole", () => {
	const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
	const aloud = css.slice(css.indexOf("reader-aloud: begin"), css.indexOf("reader-aloud: end"));
	assert.match(aloud, /\.tmr-root\.tmr-note \.tmr-content \{\s*overflow-wrap: anywhere;\s*\}/, "text keeps anywhere, so nothing overflows");
	// Measured in a browser at 390 and 320 px: 4 x (16vw + padding) fits the page, a 60-letter token still wraps.
	assert.match(aloud, /\.tmr-root\.tmr-note \.tmr-content:is\(body\.is-mobile \*\) table:not\(:has\(tr > :nth-child\(5\)\)\) :is\(th, td\) \{\s*min-width: min\(3\.5em, 16vw\);\s*\}/);
	assert.doesNotMatch(aloud, /overflow-wrap: break-word/, "break-word would let a long token widen the table");
	assert.doesNotMatch(css.slice(0, css.indexOf("reader-aloud: begin")), /:is\(th, td\)/, "books are not touched");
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

/** The statements inside a method's braces, ready for compileFunction. */
function inner(signature: string): string {
	const src = body(signature);
	return src.slice(src.indexOf("{") + 1);
}

/** An async method's statements, compiled so that `this` is the stand-in it is called on. */
function asyncMethod(signature: string, params: string[]): (...args: unknown[]) => Promise<void> {
	return compileFunction(`return (async () => {${inner(signature)}\n})();`, params) as (...args: unknown[]) => Promise<void>;
}

test("MD-H2: a note loads through markdownToEpubZip and parseEpubZip, with its stamp taken first and cleared after a failed parse", async () => {
	const load = asyncMethod("\tprivate async loadFile(", [
		"file", "initialPos", "READER_EXTENSIONS", "parseBook", "parseEpubZip", "markdownToEpubZip", "noteSource", "stampOf",
		"verticalPagesOn", "VERTICAL", "PAGED", "showNotePictures", "vaultAddress",
	]);
	const calls: string[] = [];
	const make = (extension: string, parseOk: boolean) => {
		const file = { extension, basename: "My note", path: `n.${extension}`, stat: { mtime: 5, size: 10 } };
		const view = {
			book: "old" as unknown,
			noteStamp: "earlier",
			noteEmbeds: new Map([["Old.md", "1:1"]]),
			noteLinks: new Map<string, string | null>([["old.png", "old.png"]]),
			currentFile: file,
			get isNote() { return this.currentFile.extension === "md"; },
			app: {
				vault: {
					cachedRead: (f: unknown) => { calls.push(`cachedRead ${f === file}`); return Promise.resolve("# Text"); },
					readBinary: () => { calls.push("readBinary"); return Promise.resolve(new ArrayBuffer(1)); },
				},
			},
			resetViewState: () => undefined,
			syncStacked: () => undefined,
			renderShell: () => calls.push("renderShell"),
			adoptCapitals: () => calls.push("adoptCapitals"),
			contentEl: { toggleClass: (cls: string, on: boolean) => calls.push(`toggleClass ${cls} ${on}`) },
			showError: (m: string) => calls.push(`error ${m}`),
			loadEpub: async (parse: () => Promise<unknown>) => {
				calls.push(`stamp before load ${view.noteStamp}`);
				try { view.book = await parse(); } catch { calls.push("parse failed"); }
			},
		};
		return { file, view, parseOk };
	};
	const run = async (extension: string, parseOk: boolean) => {
		calls.length = 0;
		const { file, view } = make(extension, parseOk);
		await load.call(view, file, undefined, ["epub", "fb2", "fbz"],
			() => { calls.push("parseBook"); return "book"; },
			(zip: unknown) => { calls.push(`parseEpubZip ${String(zip)}`); if (!parseOk) throw new Error("bad"); return "note book"; },
			(text: string, title: string, source: unknown) => {
				calls.push(`convert ${text} ${title} ${String(source)}`);
				return Promise.resolve({ zip: "zip", pictures: "pictures" });
			},
			(app: unknown, f: unknown, embeds: unknown, links: unknown) => {
				calls.push(`noteSource ${app === view.app} ${f === file} ${embeds instanceof Map && embeds === view.noteEmbeds && embeds.size === 0}`
					+ ` ${links instanceof Map && links === view.noteLinks && links.size === 0}`);
				return "source";
			},
			(f: { stat: { mtime: number; size: number } }) => `${f.stat.mtime}:${f.stat.size}`,
			() => false, "vertical", "paged",
			(book: string, pictures: string, address: (path: string) => string | null) => {
				calls.push(`showNotePictures ${book} ${pictures} ${String(address("Notes/p.png"))}`);
				return `${book} with pictures`;
			},
			(app: unknown, path: string) => { calls.push(`vaultAddress ${app === view.app} ${path}`); return `app://x/${path}`; });
		return view;
	};

	const ok = await run("md", true);
	assert.equal(ok.book, "note book with pictures");
	assert.equal(ok.noteStamp, "5:10");
	assert.deepEqual(calls, [
		"renderShell", "toggleClass tmr-note true", "adoptCapitals", "stamp before load 5:10",
		"cachedRead true", "noteSource true true true true", "convert # Text My note source", "parseEpubZip zip",
		"vaultAddress true Notes/p.png", "showNotePictures note book pictures app://x/Notes/p.png",
	], "A16: the note's pictures are drawn from the vault by address");

	const failed = await run("md", false);
	assert.equal(failed.book, "old", "a failed parse leaves the old book");
	assert.equal(failed.noteStamp, "", "so the next open retries");

	const book = await run("epub", true);
	assert.equal(book.book, "book");
	assert.equal(book.noteStamp, "earlier", "a book never touches the stamp");
	assert.deepEqual([...book.noteEmbeds], [["Old.md", "1:1"]], "nor the embed stamps");
	assert.deepEqual([...book.noteLinks], [["old.png", "old.png"]], "nor the note's links");
	assert.ok(calls.includes("toggleClass tmr-note false"));
	assert.ok(calls.includes("parseBook") && calls.includes("readBinary"));
	assert.ok(!calls.some((c) => c.startsWith("convert") || c.startsWith("cachedRead")), "a book never goes through md.ts");
	assert.ok(!calls.some((c) => c.startsWith("showNotePictures") || c.startsWith("vaultAddress")), "a book never gets the picture hook");

	const error = body("\tprivate async loadEpub(");
	assert.match(error, /this\.showError\(`\$\{this\.isNote \? "Couldn't open this note" : "Failed to open epub"\}: \$\{\(err as Error\)\.message\}`\);/);
});

test("MD-H2: a note's links resolve from its own path with the #subpath dropped, and a missing file rejects", async () => {
	const at = main.indexOf("function noteSource(app: App, note: TFile, embeds: Map<string, string>, links: Map<string, string | null>): NoteSource {");
	assert.ok(at >= 0);
	const src = main.slice(main.indexOf("{", at) + 1, main.indexOf("\n}\n", at));
	const target = moduleFunction("function linkTarget(app: App, link: string, from: string): string | null {", ["app", "link", "from", "getLinkpath"]);
	const make = compileFunction(src, ["app", "note", "embeds", "links", "linkTarget", "stampOf"]) as (app: unknown, note: unknown, embeds: Map<string, string>,
		links: Map<string, string | null>, linkTarget: (a: unknown, l: string, f: string) => unknown, stampOf: (f: { stat: { mtime: number } }) => string) => {
		resolve(link: string): string | null; readText(path: string): Promise<string>;
	};
	const lookups: string[] = [];
	const files = new Map([["Notes/pic.png", { path: "Notes/pic.png", stat: { mtime: 1 } }], ["Notes/Other.md", { path: "Notes/Other.md", stat: { mtime: 7 } }]]);
	const app = {
		metadataCache: {
			getFirstLinkpathDest: (link: string, from: string) => {
				lookups.push(`${link} from ${from}`);
				return link === "Other" ? files.get("Notes/Other.md") : null;
			},
		},
		vault: {
			getFileByPath: (p: string) => files.get(p) ?? null,
			readBinary: () => { throw new Error("A16: a note never reads a picture"); },
			cachedRead: (f: unknown) => Promise.resolve(f === files.get("Notes/Other.md") ? "other text" : ""),
		},
	};
	// As Obsidian's getLinkpath: the part before the first "#".
	const embeds = new Map<string, string>();
	const links = new Map<string, string | null>();
	const source = make(app, { path: "Notes/Note.md" }, embeds, links, (a, l, f) => target(a, l, f, (x: string) => x.split("#")[0]), (f) => `stamp ${f.stat.mtime}`);
	assert.equal(source.resolve("Other#^abc"), "Notes/Other.md");
	assert.equal(source.resolve("Missing"), null);
	assert.equal(source.resolve("#Part"), null, "a link to the note's own heading is not a file to read");
	assert.deepEqual(lookups, ["Other from Notes/Note.md", "Missing from Notes/Note.md"]);
	assert.deepEqual([...links], [["Other#^abc", "Notes/Other.md"], ["Missing", null], ["#Part", null]],
		"N-PICS-2-02, N-FIX-2-03: every answer is recorded, a missing one too");
	assert.deepEqual(Object.keys(source).sort(), ["readText", "resolve"], "A16: the source has no picture read");
	assert.deepEqual([...embeds], [], "resolving reads nothing");
	assert.equal(await source.readText("Notes/Other.md"), "other text");
	await assert.rejects(source.readText("Notes/gone.md"));
	assert.deepEqual([...embeds], [["Notes/Other.md", "stamp 7"], ["Notes/gone.md", "gone"]], "R-READ-3: each read records the note's stamp at the read");
});

test("A16: a picture's vault address is the vault's resource path of the file, or null when it is gone", () => {
	const at = main.indexOf("function vaultAddress(app: App, path: string): string | null {");
	assert.ok(at >= 0);
	const address = compileFunction(main.slice(main.indexOf("{", at) + 1, main.indexOf("\n}\n", at)), ["app", "path"]) as (app: unknown, path: string) => string | null;
	const pic = { path: "Notes/pic.png" };
	const app = {
		vault: {
			getFileByPath: (p: string) => p === pic.path ? pic : null,
			getResourcePath: (f: unknown) => f === pic ? "app://local/vault/Notes/pic.png?7" : "wrong",
			readBinary: () => { throw new Error("never read"); },
		},
	};
	assert.equal(address(app, "Notes/pic.png"), "app://local/vault/Notes/pic.png?7");
	assert.equal(address(app, "Notes/gone.png"), null);
});

test("MD-H3: a note has no annotation note, so nothing finds or creates one for it", () => {
	const get = compileFunction(inner("\tprivate getCompanionDoc(): TFile | null {"), ["findCompanionDoc"]) as (find: unknown) => unknown;
	const ensure = compileFunction(inner("\tprivate async ensureCompanionDoc(): Promise<TFile | null> {"), ["ensureCompanionDoc"]) as (e: unknown) => unknown;
	let looked = 0;
	const find = () => { looked++; return "doc"; };
	const view = (extension: string) => ({ currentFile: { extension }, isNote: extension === "md", app: {}, companionDocTitle: () => "T" });
	assert.equal(get.call(view("md"), find), null);
	assert.equal(ensure.call(view("md"), find), null);
	assert.equal(looked, 0);
	assert.equal(get.call(view("epub"), find), "doc");
	assert.equal(ensure.call(view("epub"), find), "doc");
	assert.equal(looked, 2, "a book still finds and creates its annotation note");
	assert.match(body("\thasCompanionDoc(): boolean {"), /return this\.getCompanionDoc\(\) !== null;/);
	assert.match(body("\tcapitalBook(): {"), /this\.currentFile && this\.book && !this\.isNote \?/);
});

test("MD-H4: chapter initials are off for a note in bookCapitals, which syncCapitals and adoptCapitals both read", () => {
	const caps = compileFunction(inner("\tprivate bookCapitals(path: string): BookCapitals {"), ["path", "resolveCapitals"]) as (path: string, r: unknown) => { layout: string; family: unknown };
	const resolve = () => ({ layout: "ornate", family: "F" });
	const view = (isNote: boolean) => ({ isNote, keptCapital: null, plugin: { settings: { capitalsByBook: {} } } });
	assert.deepEqual(caps.call(view(true), "n.md", resolve), { layout: "off", family: "F" });
	assert.deepEqual(caps.call(view(false), "b.epub", resolve), { layout: "ornate", family: "F" });
	assert.match(body("\tsyncCapitals(): void {"), /const next = this\.bookCapitals\(file\.path\);/);
	assert.match(body("\tprivate adoptCapitals(): void {"), /this\.bookCapitals\(this\.currentFile\?\.path \?\? ""\)/);
});

test("MD-H5: on a note, a selection raises no Gloss Bar, and the annotation keys and commands do nothing", () => {
	const finalize = code(inner("\tprivate finalizeSelection("));
	assert.match(finalize, /^\s*if \(this\.isNote\) return;\s*const whole = sel\.getRangeAt\(0\);/, "the first statement");
	const shortcut = compileFunction(inner("\tglossShortcutMode(slot: number): string | null {"), ["slot"]) as (slot: number) => string | null;
	const surface = { shortcutMode: () => "explain" };
	assert.equal(shortcut.call({ isNote: true, glossSurface: surface }, 1), null);
	assert.equal(shortcut.call({ isNote: false, glossSurface: surface }, 1), "explain");
	const pane = compileFunction(inner("\ttoggleHighlightsPane(): void {"), []) as () => void;
	let toggles = 0;
	pane.call({ isNote: true, pane: { toggle: () => toggles++ } });
	assert.equal(toggles, 0);
	pane.call({ isNote: false, pane: { toggle: () => toggles++ } });
	assert.equal(toggles, 1);
	assert.match(body("\tasync toggleBookmark(): Promise<void> {"), /^\s*async toggleBookmark\(\): Promise<void> \{\s*if \(!this\.book \|\| this\.isNote\) return;/);
	assert.match(main, /else if \(e\.key === "h"\) \{ if \(!this\.isNote\) this\.pane\.toggle\(\); \}/);
	const command = (id: string) => main.slice(main.indexOf(`id: "${id}"`), main.indexOf("\t\t});", main.indexOf(`id: "${id}"`)));
	assert.match(command("open-annotations"), /if \(!v \|\| v\.isNote\) return false;/);
	assert.match(command("toggle-bookmark"), /if \(!v \|\| v\.isNote\) return false;/);
	assert.match(command("toggle-highlights-pane"), /if \(reader\?\.isNote \|\| \(!reader && !pdf\)\) return false;/);
});

test("MD-H6: the command offers only a note in the editor, and the file menu only a note file", () => {
	const cmd = main.slice(main.indexOf('id: "open-note-in-reader"'), main.indexOf("\t\t});", main.indexOf('id: "open-note-in-reader"')));
	assert.match(cmd, /name: "Open this note in the reader",/);
	const cb = cmd.slice(cmd.indexOf("checkCallback: ") + "checkCallback: ".length, cmd.lastIndexOf("},") + 1);
	const make = compileFunction(`return ${cb};`, ["MarkdownView"]) as (mv: unknown) => (checking: boolean) => boolean;
	class FakeMarkdownView {}
	let active: unknown = null;
	const opened: string[] = [];
	// R-READ-2: both open through openNoteInReader, which saves the note's editors first.
	const plugin = {
		app: { workspace: { getActiveViewOfType: (type: unknown) => (type === FakeMarkdownView ? active : null) } },
		openNoteInReader: (p: string) => { opened.push(p); return Promise.resolve(); },
		openEpubInNewTab: () => { throw new Error("a note opens through openNoteInReader"); },
	};
	const check = make.call(plugin, FakeMarkdownView);
	assert.equal(check(true), false, "no note in the editor");
	active = { file: { extension: "canvas", path: "a.canvas" } };
	assert.equal(check(true), false);
	active = { file: { extension: "md", path: "Notes/a.md" } };
	assert.equal(check(true), true);
	assert.deepEqual(opened, [], "checking opens nothing");
	assert.equal(check(false), true);
	assert.deepEqual(opened, ["Notes/a.md"]);

	const at = main.indexOf('this.app.workspace.on("file-menu", ');
	assert.ok(at >= 0);
	const handler = main.slice(at + 'this.app.workspace.on("file-menu", '.length, main.indexOf("}));", at) + 1);
	const menuFor = compileFunction(`return ${handler};`, ["TFile"]) as (t: unknown) => (menu: unknown, file: unknown) => void;
	class FakeTFile { constructor(readonly path: string, readonly extension: string) {} }
	const items: Record<string, unknown>[] = [];
	const menu = {
		addItem: (fn: (item: unknown) => void) => {
			const it: Record<string, unknown> = {};
			const item = {
				setTitle: (t: string) => { it.title = t; return item; },
				setIcon: (i: string) => { it.icon = i; return item; },
				setSection: (s: string) => { it.section = s; return item; },
				onClick: (f: () => void) => { it.click = f; return item; },
			};
			fn(item);
			items.push(it);
		},
	};
	const onMenu = menuFor.call(plugin, FakeTFile);
	onMenu(menu, new FakeTFile("b.epub", "epub"));
	onMenu(menu, { path: "Folder", extension: "md" });
	assert.equal(items.length, 0, "not for a book, nor for anything that is not a file");
	onMenu(menu, new FakeTFile("Notes/b.md", "md"));
	assert.equal(items.length, 1);
	assert.deepEqual({ ...items[0], click: undefined }, { title: "Open in Reader Aloud", icon: "headphones", section: "quick", click: undefined });
	(items[0].click as () => void)();
	assert.deepEqual(opened, ["Notes/a.md", "Notes/b.md"]);
});

test("MD-H7: opening a note already in a tab reloads it only when it changed, and never while that tab restores itself", async () => {
	const reloadSrc = compileFunction(inner("\treloadIfChanged(): void {"), ["stampOf", "stampAt", "linkTarget"]) as (stampOf: unknown, stampAt: unknown, linkTarget: unknown) => void;
	const targets = new Map<string, string | null>([["photo.png", "A/photo.png"], ["Later", null]]);
	const linkTarget = (_app: unknown, link: string, from: string) => from === "n.md" ? targets.get(link) ?? null : "wrong base";
	const reload = function (this: unknown, so: unknown, sa: unknown) { reloadSrc.call(this, so, sa, linkTarget); };
	const stampOf = (f: { stat: { mtime: number } }) => String(f.stat.mtime);
	const now = new Map([["E.md", "5"]]);
	const stampAt = (_app: unknown, path: string) => now.get(path) ?? "gone";
	const reloads: unknown[] = [];
	// LAST-3: reloadIfChanged looks the note up again by its path; here the vault holds the tab's own file.
	const view = (o: Record<string, unknown>) => {
		const v = {
			isNote: true, released: false, restoring: null, book: null, noteStamp: "1", noteEmbeds: new Map([["E.md", "5"]]), app: {},
			noteLinks: new Map<string, string | null>([["photo.png", "A/photo.png"], ["Later", null]]),
			currentFile: { path: "n.md", stat: { mtime: 2 } } as unknown, reloadInPlace: (f: unknown) => reloads.push(f), ...o,
		};
		v.app = { vault: { getFileByPath: (p: string) => (p === "n.md" ? v.currentFile : null) } };
		return v;
	};
	reload.call(view({ released: true }), stampOf, stampAt);
	reload.call(view({ restoring: Promise.resolve() }), stampOf, stampAt);
	reload.call(view({ noteStamp: "2" }), stampOf, stampAt);
	reload.call(view({ isNote: false }), stampOf, stampAt);
	assert.equal(reloads.length, 0);
	reload.call(view({}), stampOf, stampAt);
	assert.equal(reloads.length, 1, "no book guard: after a failed first open the retry reloads");
	// R-READ-3: an edit to an embedded note reloads too; an unchanged one does not.
	reload.call(view({ noteStamp: "2", noteEmbeds: new Map([["E.md", "4"]]) }), stampOf, stampAt);
	assert.equal(reloads.length, 2, "an embedded note changed");
	reload.call(view({ noteStamp: "2", noteEmbeds: new Map([["Gone.md", "gone"], ["E.md", "5"]]) }), stampOf, stampAt);
	assert.equal(reloads.length, 2, "embeds unchanged, one still missing");
	now.set("Gone.md", "9");
	reload.call(view({ noteStamp: "2", noteEmbeds: new Map([["Gone.md", "gone"]]) }), stampOf, stampAt);
	assert.equal(reloads.length, 3, "an embedded note that failed to read and is now there");
	// N-PICS-2-02, N-FIX-2-03: a link that now resolves elsewhere reloads; the same links do not.
	reload.call(view({ noteStamp: "2" }), stampOf, stampAt);
	assert.equal(reloads.length, 3, "links unchanged");
	targets.set("photo.png", "B/photo.png");
	reload.call(view({ noteStamp: "2" }), stampOf, stampAt);
	assert.equal(reloads.length, 4, "a picture moved while the note was open");
	targets.set("photo.png", "A/photo.png");
	targets.set("Later", "Later.md");
	reload.call(view({ noteStamp: "2" }), stampOf, stampAt);
	assert.equal(reloads.length, 5, "an embedded note that did not exist has been created");
	targets.set("Later", null);
	targets.set("photo.png", null);
	reload.call(view({ noteStamp: "2", noteLinks: new Map([["photo.png", null]]) }), stampOf, stampAt);
	assert.equal(reloads.length, 5, "a picture recorded as missing and still missing: no reload loop");

	const open = asyncMethod("\tasync openEpubInNewTab(filePath: string): Promise<void> {", ["filePath", "READER_VIEW_TYPE", "ReaderView"]);
	class FakeReader {
		calls: string[] = [];
		constructor(readonly file: string, readonly isNote: boolean) {}
		getState() { return { file: this.file }; }
		reloadIfChanged() { this.calls.push("reload"); }
		onRevealed() { this.calls.push("revealed"); }
	}
	const note = new FakeReader("n.md", true);
	const book = new FakeReader("b.epub", false);
	// R-READ-1: every leaf has the view state and loadIfDeferred of an Obsidian 1.7.2 leaf.
	const leaf = (view: FakeReader) => ({ view, getViewState: () => ({ type: "reader", state: { file: view.file } }), loadIfDeferred: () => Promise.resolve() });
	const leaves = [leaf(note), leaf(book)];
	const plugin = {
		_openingEpub: false,
		app: {
			workspace: {
				getLeavesOfType: () => leaves,
				revealLeaf: (leaf: { view: FakeReader }) => { leaf.view.calls.push("reveal"); return Promise.resolve(); },
				setActiveLeaf: (leaf: { view: FakeReader }) => { leaf.view.calls.push("active"); },
				getLeaf: () => { throw new Error("no new tab for an open file"); },
			},
		},
	};
	await open.call(plugin, "n.md", "reader", FakeReader);
	await open.call(plugin, "b.epub", "reader", FakeReader);
	assert.deepEqual(note.calls, ["reload", "reveal", "active", "revealed"], "the check runs before the tab is shown (L-PHONE-2-01: then made active)");
	assert.deepEqual(book.calls, ["reveal"], "a book is only shown");
});

test("MD-H8: styles for notes hide the bookmark and highlights buttons and move the headphones to the right edge", () => {
	const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
	const aloud = css.slice(css.indexOf("reader-aloud: begin"), css.indexOf("reader-aloud: end"));
	assert.match(aloud, /\.tmr-root\.tmr-note :is\(\.tmr-bookmark-toggle, \.tmr-highlights-toggle\) \{\s*display: none;\s*\}/);
	assert.match(aloud, /\.tmr-root\.tmr-note button\.tmr-tts-toggle \{\s*right: var\(--tmr-chrome-inset\);\s*\}/);
	assert.match(aloud, /\.tmr-root\.tmr-note \.tmr-unspoken \{\s*opacity: 0\.6;\s*\}/);
	assert.match(aloud, /\.tmr-root\.tmr-note \.tmr-content \{\s*overflow-wrap: anywhere;\s*\}/);
	// L-PHONE-3-04: the text of a tight item that holds a nested list has no paragraph gap under it.
	assert.match(aloud, /\.tmr-root\.tmr-note \.tmr-content li\.md-item-text > p \{\s*margin: 0;\s*\}/);
	assert.match(aloud, /li\.md-task > p:first-child::before \{\s*content: "☐ ";/);
	assert.match(aloud, /li\.md-task\[data-task="done"\] > p:first-child::before \{\s*content: "☑ ";/);
	// The default place stays for books: two buttons in from the edge.
	assert.match(aloud, /\.tmr-root button\.tmr-tts-toggle \{\s*position: absolute;\s*top: var\(--tmr-chrome-inset\);\s*right: calc\(var\(--tmr-chrome-inset\) \+ 2 \* \(var\(--tmr-chrome-btn\) \+ 0\.5rem\)\);/);
	// Every note rule is scoped to the note's root, also inside an @media block (LAST-4).
	const noteRules = aloud.slice(aloud.indexOf("/* Markdown notes."));
	const heads = [...(noteRules.match(/^[^\s/}@][^{]*\{/gm) ?? []), ...(noteRules.match(/^\t[^\s/}][^{;}]*\{/gm) ?? [])];
	const selectors = heads.flatMap((s) => s.slice(0, -1).split(/,(?![^(]*\))/));
	assert.ok(selectors.length >= 8);
	for (const selector of selectors) assert.match(selector.trim(), /^\.tmr-root\.tmr-note[ .:]/, selector);
});

test("MD-H8: the manifest description names Markdown notes", () => {
	const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8")) as { description: string };
	assert.equal(manifest.description, "An EPUB and Markdown note reader that reads aloud: system, OpenRouter or local voices, "
		+ "highlights, linked notes and an inline AI librarian. A fork of Third Mind Reader.");
});

test("R-READ-1: a note whose reader tab was restored in the background (deferred) is found by its view state, loaded, checked, then shown", async () => {
	const open = asyncMethod("\tasync openEpubInNewTab(filePath: string): Promise<void> {", ["filePath", "READER_VIEW_TYPE", "ReaderView"]);
	const calls: string[] = [];
	class FakeReader {
		constructor(readonly file: string, readonly isNote: boolean) {}
		getState() { return { file: this.file }; }
		reloadIfChanged() { calls.push(`reload ${this.file}`); }
		onRevealed() { calls.push(`revealed ${this.file}`); }
	}
	/** A leaf as Obsidian restores a background tab: a DeferredView until loadIfDeferred. */
	const deferred = (file: string, isNote: boolean) => {
		const l: { view: unknown; getViewState: () => unknown; loadIfDeferred: () => Promise<void> } = {
			view: { getState: () => ({}) },
			getViewState: () => ({ type: "reader", state: { file } }),
			loadIfDeferred: async () => {
				calls.push(`loadIfDeferred ${file}`);
				await Promise.resolve();
				l.view = new FakeReader(file, isNote);
			},
		};
		return l;
	};
	const leaves = [deferred("n.md", true), deferred("b.epub", false)];
	const plugin = {
		_openingEpub: false,
		app: {
			workspace: {
				getLeavesOfType: () => leaves,
				revealLeaf: (l: { getViewState: () => { state: { file: string } } }) => { calls.push(`reveal ${l.getViewState().state.file}`); return Promise.resolve(); },
				setActiveLeaf: (l: { getViewState: () => { state: { file: string } } }) => { calls.push(`active ${l.getViewState().state.file}`); },
				getLeaf: () => {
					calls.push("new tab");
					return { setViewState: () => Promise.resolve(), getViewState: () => ({ state: { file: "new" } }) };
				},
			},
		},
	};
	await open.call(plugin, "n.md", "reader", FakeReader);
	assert.deepEqual(calls, ["loadIfDeferred n.md", "reload n.md", "reveal n.md", "active n.md", "revealed n.md"], "no second tab; loaded before the check");
	calls.length = 0;
	await open.call(plugin, "b.epub", "reader", FakeReader);
	assert.deepEqual(calls, ["new tab", "reveal new"], "a book behaves as before: only a loaded reader tab is found");
});

test("L-PHONE-2-01: opening a note whose tab was released brings it back at once, makes it the active tab, and opens no second tab", async () => {
	const open = asyncMethod("\tasync openEpubInNewTab(filePath: string): Promise<void> {", ["filePath", "READER_VIEW_TYPE", "ReaderView"]);
	const calls: string[] = [];
	class FakeReader {
		constructor(readonly file: string, readonly isNote: boolean) {}
		getState() { return { file: this.file }; }
		reloadIfChanged() { calls.push(`reload ${this.file}`); }
		onRevealed() { calls.push(`revealed ${this.file}`); }
	}
	const loaded = (file: string, isNote: boolean) => {
		const view = new FakeReader(file, isNote);
		return { view, getViewState: () => ({ type: "reader", state: { file } }), loadIfDeferred: () => Promise.resolve() };
	};
	const deferred = (file: string) => {
		const l: { view: unknown; getViewState: () => unknown; loadIfDeferred: () => Promise<void> } = {
			view: { getState: () => ({}) },
			getViewState: () => ({ type: "reader", state: { file } }),
			loadIfDeferred: async () => { calls.push(`loadIfDeferred ${file}`); l.view = new FakeReader(file, true); },
		};
		return l;
	};
	const leaves = [loaded("n.md", true), loaded("b.epub", false), deferred("d.md")];
	const fileOf = (l: { getViewState: () => unknown }) => (l.getViewState() as { state: { file: string } }).state.file;
	const plugin = {
		_openingEpub: false,
		app: {
			workspace: {
				getLeavesOfType: () => leaves,
				revealLeaf: (l: { getViewState: () => unknown }) => { calls.push(`reveal ${fileOf(l)}`); return Promise.resolve(); },
				setActiveLeaf: (l: { getViewState: () => unknown }, params: { focus?: boolean }) => { calls.push(`active ${fileOf(l)} ${params.focus}`); },
				getLeaf: () => { throw new Error("no second tab"); },
			},
		},
	};
	await open.call(plugin, "n.md", "reader", FakeReader);
	assert.deepEqual(calls, ["reload n.md", "reveal n.md", "active n.md true", "revealed n.md"], "checked, shown, made active, then restored");
	calls.length = 0;
	await open.call(plugin, "d.md", "reader", FakeReader);
	assert.deepEqual(calls, ["loadIfDeferred d.md", "reload d.md", "reveal d.md", "active d.md true", "revealed d.md"], "a deferred note");
	calls.length = 0;
	await open.call(plugin, "b.epub", "reader", FakeReader);
	assert.deepEqual(calls, ["reveal b.epub"], "a book behaves as before");

	// onRevealed runs the real visibility sync: a released tab restores with no workspace event,
	// a tab still restoring is not loaded twice, and a hidden-release timer is cleared.
	const reveal = compileFunction(inner("\tonRevealed(): void {"), []) as () => void;
	const sync = compileFunction(inner("\tprivate syncHiddenRelease(): void {"), ["HIDDEN_RELEASE_DELAY_MS", "window"]) as (d: number, w: unknown) => void;
	const cleared: unknown[] = [];
	const win = { clearTimeout: (t: unknown) => cleared.push(t), setTimeout: () => assert.fail("a shown tab starts no release timer") };
	const restore = compileFunction(inner("\tprivate restoreReleased(): Promise<void> {"), []) as () => Promise<void>;
	const live = compileFunction(inner("\tprivate liveFile(): TFile | null {"), []) as () => unknown;
	const loads: string[] = [];
	const shown: string[] = [];
	const view = (o: Record<string, unknown>) => {
		const v: Record<string, unknown> = {
			containerEl: { isShown: () => true }, hiddenReleaseTimer: null, released: false, restoring: null, book: null,
			currentFile: { path: "n.md" }, readAloud: { onShown: () => shown.push("onShown") },
			savedStart: () => undefined,
			loadFile: (f: { path: string }) => { loads.push(f.path); return new Promise<void>((r) => setImmediate(r)); },
			...o,
		};
		v.syncHiddenRelease = () => sync.call(v, 60_000, win);
		v.restoreReleased = () => restore.call(v);
		// Z-UI-1: restoreReleased looks the note up again by its path; here the vault holds the tab's own file.
		v.isNote = true;
		v.app = { vault: { getFileByPath: () => v.currentFile } };
		v.liveFile = () => live.call(v);
		return v;
	};
	const released = view({ released: true });
	reveal.call(released);
	assert.deepEqual(loads, ["n.md"], "a released note loads again");
	assert.equal(released.released, false);
	reveal.call(released);
	assert.deepEqual(loads, ["n.md"], "while it restores, no second load");
	await released.restoring;
	const hidden = view({ hiddenReleaseTimer: 7, book: {} });
	reveal.call(hidden);
	assert.deepEqual(cleared, [7], "the hidden-release timer is cleared, so the tab is not released while on screen");
	assert.equal(hidden.hiddenReleaseTimer, null);
	assert.deepEqual(shown, ["onShown", "onShown"], "a tab that is not released (the restoring one, then this one) is only told it is shown");
	assert.deepEqual(loads, ["n.md"]);
});

test("L-PHONE-2-08: the navbar fill follows the active reader: a switch paints the new tab's progress, a markdown tab clears it", () => {
	const fill = compileFunction(inner("\tprivate syncNavbarFill(): void {"), ["Platform", "document", "ReaderView", "getComputedStyle"]) as (...a: unknown[]) => void;
	const props = new Map<string, string>();
	const classes = new Set<string>();
	const doc = { body: {
		style: { setProperty: (k: string, v: string) => props.set(k, v), removeProperty: (k: string) => props.delete(k) },
		addClass: (c: string) => classes.add(c), removeClass: (c: string) => classes.delete(c),
	} };
	let active: unknown = null;
	const FakeReaderView = { clearNavbarFill: () => { classes.delete("tmr-navbar-fill"); props.clear(); } };
	const workspace = { getActiveViewOfType: () => active };
	const reader = (page: number, left: number) => ({
		app: { workspace }, mobileLocalPage: page, mobilePagesLeft: left,
		contentEl: { hasClass: () => true, style: { getPropertyValue: (k: string) => k === "--tmr-nav-w" ? "300" : "40" } },
	});
	const style = () => ({ getPropertyValue: (k: string) => k === "--color-success" ? "green" : "purple" });
	const run = (v: unknown) => fill.call(v, { isMobile: true }, doc, FakeReaderView, style);
	const embeds = reader(3, 2);
	const deutsch = reader(1, 0);
	active = embeds;
	run(embeds);
	assert.equal(props.get("--tmr-navbar-fill-color"), "purple");
	assert.notEqual(props.get("--tmr-navbar-fill-edge"), "100%");
	// The dedup path now makes the tab active, so active-leaf-change runs syncMobileChrome on each reader.
	active = deutsch;
	run(embeds);
	run(deutsch);
	assert.equal(props.get("--tmr-navbar-fill-edge"), "100%", "a one-page note is full");
	assert.equal(props.get("--tmr-navbar-fill-color"), "green");
	active = null;
	run(deutsch);
	assert.ok(!classes.has("tmr-navbar-fill") && props.size === 0, "a markdown tab clears the fill");
	assert.match(body("\tsyncMobileChrome(): void {"), /this\.syncNavbarFill\(\);/);
});

test("R-READ-2: a note opens in the reader only after the editors that show it have saved it", async () => {
	const open = asyncMethod("\tasync openNoteInReader(path: string): Promise<void> {", ["path", "MarkdownView"]);
	class FakeMarkdownView {
		constructor(readonly file: { path: string } | null, readonly save: () => Promise<void>) {}
	}
	const calls: string[] = [];
	let finish = (): void => undefined;
	const slow = new Promise<void>((resolve) => { finish = resolve; });
	const leaves = [
		{ view: new FakeMarkdownView({ path: "Notes/a.md" }, () => { calls.push("save a"); return slow.then(() => { calls.push("saved a"); }); }) },
		{ view: new FakeMarkdownView({ path: "Notes/b.md" }, () => { calls.push("save b"); return Promise.resolve(); }) },
		{ view: { file: { path: "Notes/a.md" } } },
		{ view: new FakeMarkdownView({ path: "Notes/a.md" }, () => { calls.push("save a2"); return Promise.reject(new Error("disk")); }) },
	];
	const plugin = {
		app: { workspace: { getLeavesOfType: (type: string) => type === "markdown" ? leaves : [] } },
		openEpubInNewTab: (p: string) => { calls.push(`open ${p}`); return Promise.resolve(); },
	};
	const done = open.call(plugin, "Notes/a.md", FakeMarkdownView);
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(calls, ["save a"], "nothing opens before the save lands");
	finish();
	await done;
	assert.deepEqual(calls, ["save a", "saved a", "save a2", "open Notes/a.md"], "only the note's own editors; a failed save still opens");
	calls.length = 0;
	await open.call(plugin, "Notes/c.md", FakeMarkdownView);
	assert.deepEqual(calls, ["open Notes/c.md"], "a note in no editor opens at once");
});

test("R-READ-3: a note's stored page counts are keyed also by the embedded notes it was built from", async () => {
	// The one type annotation in the method is taken out so that it compiles as JavaScript.
	const src = inner("\tprivate async measurementStamp(): Promise<string> {").replace("async (name: string) =>", "async (name) =>");
	const stamp = compileFunction(`return (async () => {${src}\n})();`, []) as () => Promise<string>;
	const view = (isNote: boolean, embeds: [string, string][]) => ({
		isNote, capitalLayout: "off", noteEmbeds: new Map(embeds), currentFile: { stat: { mtime: 3, size: 4 } },
		plugin: { manifest: { version: "1.1.0", dir: "p" } },
		app: { vault: { adapter: { stat: () => Promise.resolve({ mtime: 9 }) } } },
	});
	const a = await stamp.call(view(true, [["E.md", "5:1"]]));
	const b = await stamp.call(view(true, [["E.md", "6:1"]]));
	assert.notEqual(a, b, "an embed that changed changes the stamp");
	assert.equal(a, await stamp.call(view(true, [["E.md", "5:1"]])));
	assert.equal(await stamp.call(view(false, [["E.md", "5:1"]])), "1.1.0:9:9:3:4:off", "a book's stamp is as before");
});

/** A module-level function of main.ts, compiled as JavaScript; `params` names its parameters and the outside names it uses. */
function moduleFunction(signature: string, params: string[]): (...args: unknown[]) => unknown {
	const at = main.indexOf(signature);
	assert.ok(at >= 0, `${signature} is in main.ts`);
	return compileFunction(main.slice(main.indexOf("{", at) + 1, main.indexOf("\n}\n", at)), params) as (...args: unknown[]) => unknown;
}

test("R-TEST-1: the real isNote getter is what every note guard reads", async () => {
	const getter = compileFunction(inner("\tget isNote(): boolean {"), []) as (this: unknown) => boolean;
	/** A stand-in view with the shipped getter. */
	const view = <T extends object>(extension: string | null, more: T): T & { isNote: boolean } => {
		// The field is replaced by the getter at once.
		const v = { currentFile: extension === null ? null : { extension }, ...more, isNote: false };
		Object.defineProperty(v, "isNote", { get: getter });
		return v;
	};
	assert.equal(view("md", {}).isNote, true);
	for (const extension of ["epub", "pdf", "fb2", "markdown", null]) assert.equal(view(extension, {}).isNote, false, String(extension));

	// The h key of the reader.
	const at = main.indexOf('\t\t\t\tif (e.key === "t") this.toggleToc();');
	assert.ok(at >= 0);
	const keys = compileFunction(main.slice(at, main.indexOf("\n", main.indexOf("else this.toggleBookSearch();", at))), ["e"]) as (e: unknown) => void;
	for (const [extension, toggles] of [["md", 0], ["epub", 1]] as const) {
		let n = 0;
		keys.call(view(extension, { pane: { toggle: () => n++ }, toggleToc: () => undefined, toggleBookmark: () => Promise.resolve(), toggleBookSearch: () => undefined }), { key: "h" });
		assert.equal(n, toggles, `h on ${extension}`);
	}

	// toggleBookmark returns before it touches the page on a note.
	const bookmark = asyncMethod("\tasync toggleBookmark(): Promise<void> {", []);
	const reached = { bookmarkIndexOnSpread: () => { throw new Error("reached"); } };
	await bookmark.call(view("md", { book: {}, ...reached }));
	await assert.rejects(bookmark.call(view("epub", { book: {}, ...reached })), /reached/);

	// The three commands are not offered on a note.
	const command = (id: string) => {
		const src = main.slice(main.indexOf(`id: "${id}"`), main.indexOf("\t\t});", main.indexOf(`id: "${id}"`)));
		const cb = src.slice(src.indexOf("checkCallback: ") + "checkCallback: ".length, src.lastIndexOf("},") + 1);
		return compileFunction(`return ${cb};`, []) as () => (checking: boolean) => boolean;
	};
	for (const id of ["open-annotations", "toggle-bookmark", "toggle-highlights-pane"]) {
		for (const [extension, offered] of [["md", false], ["epub", true]] as const) {
			const reader = view(extension, { openCompanionDoc: () => Promise.resolve(), toggleBookmark: () => Promise.resolve(), toggleHighlightsPane: () => undefined });
			const check = command(id).call({ activeReaderView: () => reader, pdfGloss: null });
			assert.equal(check(true), offered, `${id} on ${extension}`);
		}
	}
});

test("R-TEST-2: notes are registered with no viewer, and the Library scan takes books only", () => {
	assert.equal((main.match(/registerExtensions\(/g) ?? []).length, 1, "one registerExtensions call");
	assert.match(main, /\n\t\tthis\.registerExtensions\(READER_EXTENSIONS, READER_VIEW_TYPE\);\n/);
	const scan = readFileSync(new URL("../library-scan.ts", import.meta.url), "utf8");
	const at = scan.indexOf("const isBookFile = (file: TAbstractFile): file is TFile =>");
	assert.ok(at >= 0);
	const expr = scan.slice(scan.indexOf("=>", at) + 2, scan.indexOf(";\n", at));
	class FakeTFile { constructor(readonly extension: string) {} }
	const isBook = compileFunction(`return ${expr.trim()};`, ["file", "TFile", "READER_EXTENSIONS"]) as (f: unknown, t: unknown, r: string[]) => boolean;
	for (const [extension, book] of [["md", false], ["canvas", false], ["epub", true], ["pdf", true], ["fb2", true]] as const) {
		assert.equal(isBook(new FakeTFile(extension), FakeTFile, READER_EXTENSIONS), book, extension);
	}
	assert.equal(isBook({ extension: "epub" }, FakeTFile, READER_EXTENSIONS), false, "a folder is not a book");
	assert.match(scan, /if \(isBookFile\(f\) && !\(excludeAnnotations && f\.path\.startsWith\(annotationsPrefix\)\)\) files\.push\(f\);/,
		"the scan lists through isBookFile");
});

test("R-TEST-3: the real stampOf changes with the note's time or size, and reloadIfChanged runs on it", () => {
	const stampOf = moduleFunction("function stampOf(file: TFile): string {", ["file"]) as (f: unknown) => string;
	const file = (mtime: number, size: number) => ({ stat: { mtime, size } });
	assert.equal(stampOf(file(1, 2)), stampOf(file(1, 2)));
	assert.notEqual(stampOf(file(1, 2)), stampOf(file(3, 2)), "only the time differs");
	assert.notEqual(stampOf(file(1, 2)), stampOf(file(1, 5)), "only the size differs");
	const stampAtSrc = moduleFunction("function stampAt(app: App, path: string): string {", ["app", "path", "stampOf"]) as (a: unknown, p: string, s: unknown) => string;
	const files = new Map([["E.md", file(4, 4)]]);
	const app = { vault: { getFileByPath: (p: string) => files.get(p) ?? null } };
	const stampAt = (a: unknown, p: string) => stampAtSrc(a, p, stampOf);
	assert.equal(stampAt(app, "E.md"), stampOf(file(4, 4)));
	assert.equal(stampAt(app, "Gone.md"), "gone");

	const reload = compileFunction(inner("\treloadIfChanged(): void {"), ["stampOf", "stampAt", "linkTarget"]) as (stampOf: unknown, stampAt: unknown, linkTarget?: unknown) => void;
	let reloads = 0;
	// LAST-3: the open note is in the vault at its path, so reloadIfChanged finds the same file.
	const note = { path: "n.md", ...file(1, 2) };
	files.set("n.md", note);
	const view = { isNote: true, released: false, restoring: null, app, currentFile: note, noteStamp: stampOf(note),
		noteEmbeds: new Map([["E.md", stampAt(app, "E.md")]]), noteLinks: new Map(), reloadInPlace: () => reloads++ };
	reload.call(view, stampOf, stampAt);
	assert.equal(reloads, 0, "nothing changed");
	note.stat.size = 3;
	reload.call(view, stampOf, stampAt);
	assert.equal(reloads, 1, "the note grew");
	view.noteStamp = stampOf(note);
	files.set("E.md", file(4, 9));
	reload.call(view, stampOf, stampAt);
	assert.equal(reloads, 2, "an embedded note grew");
});

test("LAST-3: a note deleted and made again at the same path reloads once in its open tab, with the new file", () => {
	const reload = compileFunction(inner("\treloadIfChanged(): void {"), ["stampOf", "stampAt", "linkTarget"]) as (stampOf: unknown, stampAt: unknown, linkTarget: unknown) => void;
	const stampOf = (f: { stat: { mtime: number; size: number } }) => `${f.stat.mtime}:${f.stat.size}`;
	const stampAt = () => "gone";
	const linkTarget = () => null;
	type File = { path: string; extension: string; stat: { mtime: number; size: number } };
	const vault = new Map<string, File>();
	const lookups: string[] = [];
	const make = (file: File, isNote = true) => {
		const reloads: File[] = [];
		const view = {
			isNote, released: false, restoring: null, currentFile: file, noteStamp: stampOf(file), noteEmbeds: new Map(), noteLinks: new Map(),
			app: { vault: { getFileByPath: (p: string) => { lookups.push(p); return vault.get(p) ?? null; } } },
			reloadInPlace: (f: File) => reloads.push(f),
		};
		return { view, reloads, run: () => reload.call(view, stampOf, stampAt, linkTarget) };
	};
	// (a) The vault holds a new TFile at the same path, even one with the same time and size.
	const old: File = { path: "Notes/a.md", extension: "md", stat: { mtime: 1, size: 10 } };
	const remade: File = { path: "Notes/a.md", extension: "md", stat: { mtime: 1, size: 10 } };
	vault.set(old.path, remade);
	const a = make(old);
	a.run();
	assert.equal(a.reloads.length, 1, "one reload");
	assert.equal(a.reloads[0], remade, "of the new file");
	assert.equal(a.view.currentFile, remade, "the tab holds the new file");
	a.view.noteStamp = stampOf(remade);
	a.run();
	assert.equal(a.reloads.length, 1, "a second call does nothing");
	// (b) Deleted and not made again: no reload, no error, the old text stays.
	vault.clear();
	const b = make({ path: "Notes/b.md", extension: "md", stat: { mtime: 1, size: 10 } });
	assert.doesNotThrow(() => b.run());
	assert.equal(b.reloads.length, 0);
	assert.equal(b.view.currentFile.path, "Notes/b.md");
	// (c) Renamed: the same object at its new path. Unchanged: no reload; edited: reloads the same object.
	const moved: File = { path: "Moved/c.md", extension: "md", stat: { mtime: 1, size: 10 } };
	vault.set(moved.path, moved);
	const c = make(moved);
	c.run();
	assert.equal(c.reloads.length, 0, "a rename alone does not reload");
	moved.stat.size = 11;
	c.run();
	assert.deepEqual(c.reloads, [moved], "an edit after the rename reloads, as before");
	assert.equal(c.view.currentFile, moved);
	// (d) A book tab: untouched, the vault is not even asked.
	lookups.length = 0;
	const book: File = { path: "Books/d.epub", extension: "epub", stat: { mtime: 1, size: 10 } };
	vault.set(book.path, { ...book });
	const d = make(book, false);
	d.run();
	assert.equal(d.reloads.length, 0);
	assert.equal(d.view.currentFile, book);
	assert.deepEqual(lookups, []);
});

test("Z-UI-1: a released note tab restores with the new file after a delete and create at the same path", async () => {
	const restoreSrc = inner("\tprivate restoreReleased(): Promise<void> {");
	const liveSrc = inner("\tprivate liveFile(): TFile | null {");
	const reloadSrc = inner("\treloadIfChanged(): void {");
	const syncCapitalsSrc = inner("\tsyncCapitals(): void {");
	const syncPageFlowSrc = inner("\tsyncPageFlow(): void {");
	const moveSrc = inner("\tprivate async moveToMainWindow(): Promise<void> {");
	type File = { path: string; extension: string; stat: { mtime: number; size: number } };
	const stampOf = (f: File) => `${f.stat.mtime}:${f.stat.size}`;
	const vault = new Map<string, File>();
	const lookups: string[] = [];
	const make = (file: File) => {
		const loads: File[] = [];
		const reloads: File[] = [];
		const opened: File[] = [];
		const view = {
			released: true, restoring: null as Promise<void> | null, book: null as unknown, currentFile: file,
			noteStamp: "", noteEmbeds: new Map(), noteLinks: new Map(), capitalLayout: "a", capitalFamily: "f", verticalPages: false,
			get isNote() { return this.currentFile.extension === "md"; },
			app: { vault: { getFileByPath: (p: string) => { lookups.push(p); return vault.get(p) ?? null; } },
				workspace: { rootSplit: {}, getMostRecentLeaf: () => null, setActiveLeaf: () => undefined,
					getLeaf: () => ({ openFile: async (f: File) => { opened.push(f); } }) } },
			leaf: { detach: () => undefined },
			savedStart: (path: string) => ({ path }),
			loadFile(f: File) { loads.push(f); this.noteStamp = stampOf(f); this.book = "book"; return Promise.resolve(); },
			reloadInPlace: (f: File) => reloads.push(f),
			liveFile(): File | null { return (compileFunction(liveSrc) as () => File | null).call(this); },
			restoreReleased(): Promise<void> { return (compileFunction(restoreSrc) as () => Promise<void>).call(this); },
			reloadIfChanged(): void {
				(compileFunction(reloadSrc, ["stampOf", "stampAt", "linkTarget"]) as (a: unknown, b: unknown, c: unknown) => void)
					.call(this, stampOf, () => "gone", () => null);
			},
			bookCapitals: () => ({ layout: "b", family: "f" }),
			adoptCapitals: () => undefined, paintCapitals: () => undefined, syncStacked: () => undefined,
			syncCapitals(): void { (compileFunction(syncCapitalsSrc) as () => void).call(this); },
			syncPageFlow(): void {
				(compileFunction(syncPageFlowSrc, ["verticalPagesOn"]) as (v: unknown) => void).call(this, () => true);
			},
			moveToMainWindow(): Promise<void> {
				return (compileFunction(`return (async () => {${moveSrc}\n})();`) as () => Promise<void>).call(this);
			},
		};
		return { view, loads, reloads, opened };
	};
	// (a) The vault holds a new TFile at the same path: one load, of the new file, which the tab then holds.
	const old: File = { path: "Notes/a.md", extension: "md", stat: { mtime: 1, size: 10 } };
	const remade: File = { path: "Notes/a.md", extension: "md", stat: { mtime: 2, size: 12 } };
	vault.set(old.path, remade);
	const a = make(old);
	await a.view.restoreReleased();
	assert.deepEqual(a.loads, [remade], "exactly one load, of the new file");
	assert.equal(a.view.currentFile, remade, "the tab holds the new file");
	assert.equal(a.view.released, false);
	a.view.reloadIfChanged();
	assert.equal(a.reloads.length, 0, "a later open does nothing more");
	// A restore already in progress: returned as it is, no second load.
	const busy = make(old);
	const running = Promise.resolve();
	busy.view.restoring = running;
	assert.equal(busy.view.restoreReleased(), running);
	assert.equal(busy.loads.length, 0);
	// (b) Deleted and not made again: restores through the old object, with no error.
	vault.clear();
	const b = make({ path: "Notes/b.md", extension: "md", stat: { mtime: 1, size: 10 } });
	await b.view.restoreReleased();
	assert.equal(b.loads.length, 1);
	assert.equal(b.loads[0].path, "Notes/b.md");
	// (c) Renamed: the same object at its new path, so nothing changes.
	const moved: File = { path: "Moved/c.md", extension: "md", stat: { mtime: 1, size: 10 } };
	vault.set(moved.path, moved);
	const c = make(moved);
	await c.view.restoreReleased();
	assert.deepEqual(c.loads, [moved]);
	assert.equal(c.view.currentFile, moved);
	// (d) A book tab: the vault is not asked, and the held file is loaded, as at 80a533b.
	lookups.length = 0;
	const book: File = { path: "Books/d.epub", extension: "epub", stat: { mtime: 1, size: 10 } };
	vault.set(book.path, { ...book });
	const d = make(book);
	await d.view.restoreReleased();
	assert.deepEqual(d.loads, [book]);
	assert.deepEqual(lookups, []);
	// (e) A page-flow or capital-layout reload, and a move to the main window, use the new file too.
	vault.set(old.path, remade);
	for (const run of [(v: ReturnType<typeof make>) => v.view.syncPageFlow(), (v: ReturnType<typeof make>) => v.view.syncCapitals()]) {
		const e = make(old);
		e.view.released = false;
		e.view.book = "book";
		run(e);
		assert.deepEqual(e.reloads, [remade]);
		assert.equal(e.view.currentFile, remade);
	}
	const m = make(old);
	await m.view.moveToMainWindow();
	assert.deepEqual(m.opened, [remade]);
	const mb = make(book);
	lookups.length = 0;
	await mb.view.moveToMainWindow();
	assert.deepEqual(mb.opened, [book]);
	assert.deepEqual(lookups, []);
});

test("LAST-4: on a phone the title of a note clears two buttons on each side, and wins over the three-button rule", () => {
	const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
	const three = "\t.tmr-root.tmr-tts-ready .tmr-toolbar-title {\n\t\twidth: min(174px, calc(100% - 2 * (3 * var(--tmr-chrome-btn) + 1rem + var(--tmr-chrome-inset))));\n\t}";
	const two = "\t.tmr-root.tmr-note.tmr-tts-ready:not(.tmr-clear-frame) .tmr-toolbar-title {\n\t\twidth: min(174px, calc(100% - 2 * (2 * var(--tmr-chrome-btn) + 1rem + var(--tmr-chrome-inset))));\n\t}";
	const at3 = css.indexOf(three);
	const at2 = css.indexOf(two);
	assert.ok(at3 >= 0 && css.indexOf(three, at3 + 1) < 0, "the three-button rule is there once, unchanged");
	assert.ok(at2 >= 0 && css.indexOf(two, at2 + 1) < 0, "the note rule is there once");
	// Each sits in a (max-width: 550px) block: the nearest @media before it, with no block closed in between.
	for (const at of [at2, at3]) {
		const media = css.lastIndexOf("@media", at);
		assert.ok(css.startsWith("@media (max-width: 550px) {", media), "inside a phone-width block");
		assert.ok(!css.slice(media, at).includes("\n}\n"), "the block is still open");
	}
	// The note rule wins by specificity, (0,5,0) against (0,3,0), and comes later too.
	const classes = (sel: string) => (sel.match(/\.[\w-]+/g) ?? []).length;
	assert.equal(classes(".tmr-root.tmr-note.tmr-tts-ready:not(.tmr-clear-frame) .tmr-toolbar-title"), 5);
	assert.equal(classes(".tmr-root.tmr-tts-ready .tmr-toolbar-title"), 3);
	assert.ok(at2 > at3);
	// Notes only: books keep the three-button rule; the note block is the read-aloud part of the sheet.
	assert.ok(at2 > css.indexOf("/* Markdown notes.") && at2 < css.indexOf("reader-aloud: end"));
});

// ─── One page (C1 to C5) ─────────────────────────────────────────────────────

/** A top-level function's statements: it ends at the first column-zero brace. */
function topLevel(signature: string): string {
	const at = main.indexOf(signature);
	assert.ok(at >= 0, `${signature} is in main.ts`);
	const src = main.slice(at, main.indexOf("\n}\n", at));
	return src.slice(src.indexOf("{") + 1);
}

function constant(name: string): string {
	const m = new RegExp(`const ${name} = "([^"]+)";`).exec(main);
	assert.ok(m, `${name} is a string constant`);
	return m[1];
}

function layoutStatics(): Record<string, number> {
	const out: Record<string, number> = {};
	for (const m of main.matchAll(/private static readonly (SINGLE_PAGE_\w+|GAP) = (\d+(?:\.\d+)?);/g)) out[m[1]] = Number(m[2]);
	return out;
}

function storage(): { app: { loadLocalStorage: (k: string) => unknown; saveLocalStorage: (k: string, v: unknown) => void }; data: Map<string, unknown>; log: string[] } {
	const data = new Map<string, unknown>();
	const log: string[] = [];
	return {
		data, log,
		app: {
			loadLocalStorage: (k) => data.get(k) ?? null,
			saveLocalStorage: (k, v) => { log.push(`store ${k}=${String(v)}`); if (v === null) data.delete(k); else data.set(k, v); },
		},
	};
}

test("ONE-1: onePageOn is true only for the stored value \"one\"", () => {
	const key = constant("PAGES_ON_SCREEN_KEY");
	assert.equal(key, "tmr-pages-on-screen");
	const on = compileFunction(topLevel("function onePageOn(app: App): boolean {"), ["app", "PAGES_ON_SCREEN_KEY"]) as (app: unknown, k: string) => boolean;
	const s = storage();
	assert.equal(on(s.app, key), false, "unset");
	s.data.set(key, "fit");
	assert.equal(on(s.app, key), false, "any other value");
	s.data.set(key, "one");
	assert.equal(on(s.app, key), true);
});

test("ONE-2: with One, resolveLayoutMode answers single at every width, on desktop and tablet, from either previous mode", () => {
	const resolve = compileFunction(inner("\tprivate resolveLayoutMode("), ["candidateWidth", "previous", "Platform", "ReaderView", "onePageOn"]) as
		(this: unknown, w: number, p: string, platform: unknown, rv: unknown, one: unknown) => string;
	const view = { verticalPages: false, app: {}, getZoomFactor: () => 1, getReadableLineWidth: () => 700, getSpreadFontSize: () => 16 };
	for (const isMobile of [false, true]) {
		for (const width of [400, 1056, 2400, 5000]) {
			for (const previous of ["spread", "single"]) {
				assert.equal(resolve.call(view, width, previous, { isMobile }, layoutStatics(), () => true), "single", `${width} ${previous} mobile=${isMobile}`);
			}
		}
	}
});

test("ONE-3: with Two when they fit, resolveLayoutMode keeps today's break points and hysteresis", () => {
	const resolve = compileFunction(inner("\tprivate resolveLayoutMode("), ["candidateWidth", "previous", "Platform", "ReaderView", "onePageOn"]) as
		(this: unknown, w: number, p: string, platform: unknown, rv: unknown, one: unknown) => string;
	const view = { verticalPages: false, app: {}, getZoomFactor: () => 1, getReadableLineWidth: () => 700, getSpreadFontSize: () => 16 };
	const at = (w: number, previous: string, isMobile = false) => resolve.call(view, w, previous, { isMobile }, layoutStatics(), () => false);
	// Desktop: 700 x 0.72 = 504, break point 504 x 2 + 48 = 1056, band 32.
	assert.equal(at(1023, "spread"), "single");
	assert.equal(at(1024, "spread"), "spread");
	assert.equal(at(1088, "single"), "single");
	assert.equal(at(1089, "single"), "spread");
	// Tablet: 24em x 16 px = 384, break point 816, band 8.
	assert.equal(at(807, "spread", true), "single");
	assert.equal(at(808, "spread", true), "spread");
	assert.equal(at(824, "single", true), "single");
	assert.equal(at(825, "single", true), "spread");
	// Phone vertical pages still win.
	assert.equal(resolve.call({ ...view, verticalPages: true }, 3000, "spread", { isMobile: true }, layoutStatics(), () => false), "single");
});

test("TEST-U12 C2: with Page turns Vertical, One and Two when they fit both give one column at every width, on desktop and tablet", () => {
	const resolve = compileFunction(inner("\tprivate resolveLayoutMode("), ["candidateWidth", "previous", "Platform", "ReaderView", "onePageOn"]) as
		(this: unknown, w: number, p: string, platform: unknown, rv: unknown, one: unknown) => string;
	const view = { verticalPages: true, app: {}, getZoomFactor: () => 1, getReadableLineWidth: () => 700, getSpreadFontSize: () => 16 };
	for (const one of [true, false]) {
		for (const isMobile of [false, true]) {
			for (const width of [1100, 2400, 5000]) {
				assert.equal(resolve.call(view, width, "spread", { isMobile }, layoutStatics(), () => one), "single", `${width} one=${one} mobile=${isMobile}`);
			}
		}
	}
	// The same wide pane with Sideways turns: One decides.
	assert.equal(resolve.call({ ...view, verticalPages: false }, 2400, "spread", { isMobile: false }, layoutStatics(), () => true), "single");
	assert.equal(resolve.call({ ...view, verticalPages: false }, 2400, "spread", { isMobile: false }, layoutStatics(), () => false), "spread");
});

test("TEST-U11 C4: One is read only by the layout choice, the appearance signature and its control, so saved places, page numbers, highlights, search and read-aloud follow take the single-page path of a narrow pane", () => {
	const src = code(main);
	const methodOf = (at: number): string => {
		// The nearest method start or top-level declaration before `at`.
		const m = /\n(?:\t(?:private |async |static )*(\w+)\(|(?:export )?(?:async )?(?:function|class|const|let) \w+)/g;
		let name = "(top level)";
		for (let hit = m.exec(src); hit && hit.index < at; hit = m.exec(src)) name = hit[1] ?? "(top level)";
		return name;
	};
	const uses = (pattern: RegExp): string[] => {
		const out: string[] = [];
		for (const hit of src.matchAll(pattern)) out.push(methodOf(hit.index ?? 0));
		return out;
	};
	assert.deepEqual(uses(/\bonePageOn\(this\.app\)/g), ["appearanceSignature", "resolveLayoutMode", "getControlValue"]);
	assert.deepEqual(uses(/\bPAGES_ON_SCREEN_KEY\b/g), ["(top level)", "(top level)", "resetAppearance", "setControlValue"]);
	// Everything else reads the layout mode, and only resolveLayoutMode picks it.
	assert.match(inner("\tprivate resolveLayoutMode("), /if \(this\.verticalPages \|\| onePageOn\(this\.app\)\) return "single";/);
});

test("ONE-4: the appearance signature changes with the choice, so an open book is laid out again", () => {
	const signature = compileFunction(inner("\tprivate appearanceSignature(): string {"), ["onePageOn"]) as (this: unknown, one: unknown) => string;
	const apply = compileFunction(inner("\tapplyReaderAppearance(): void {"), ["applyCssVars", "appearanceVars"]) as (this: unknown, a: unknown, b: unknown) => void;
	let one = false;
	let resizes = 0;
	const view = {
		app: {},
		plugin: { settings: { readerFont: "default", readerLineHeight: null, readerParagraphSpacing: null, readerLineWidth: null, readerMargins: null, readerAdjacentPages: "muted" } },
		contentEl: { toggleClass: () => undefined },
		appliedAppearance: "",
		updateAdjacentMute: () => undefined,
		getSpreadFontSize: () => 16,
		appearanceSignature(): string { return signature.call(this, () => one); },
		queueResize: () => { resizes++; },
	};
	const run = () => apply.call(view, () => undefined, () => ({}));
	run();
	assert.equal(resizes, 0, "the first call only records the signature");
	run();
	assert.equal(resizes, 0, "an unrelated save is free");
	one = true;
	run();
	assert.equal(resizes, 1, "One lays the book out again");
	run();
	assert.equal(resizes, 1);
	one = false;
	run();
	assert.equal(resizes, 2, "and so does going back");
});

test("ONE-5: the control stores the choice on the device before the settings save reaches the open readers", async () => {
	const key = constant("PAGES_ON_SCREEN_KEY");
	// The whole body has TypeScript casts in other cases, so this compiles the new case and the
	// statements after the switch, in their order in main.ts.
	const full = inner("\tasync setControlValue(key: string, value: unknown): Promise<void> {");
	const from = full.indexOf("\t\t\tcase \"pagesOnScreen\":");
	const caseSrc = full.slice(from, full.indexOf("break;", from) + "break;".length);
	const tail = full.slice(full.indexOf("\t\t\tdefault: return;\n\t\t}") + "\t\t\tdefault: return;\n\t\t}".length);
	assert.ok(from >= 0 && tail.includes("await this.plugin.saveSettings();"));
	const set = compileFunction(`return (async () => { switch (key) {\n${caseSrc}\ndefault: return;\n}\n${tail}\n})();`, ["key", "value", "PAGES_ON_SCREEN_KEY"]) as
		(this: unknown, ...args: unknown[]) => Promise<void>;
	const get = compileFunction(inner("\tgetControlValue(key: string): unknown {"), ["key", "onePageOn"]) as (this: unknown, k: string, one: unknown) => unknown;
	const s = storage();
	const view = {
		app: s.app,
		plugin: { settings: {}, saveSettings: async () => { s.log.push("saveSettings"); } },
		styleSample: () => undefined,
		update: () => undefined,
	};
	const value = () => get.call(view, "pagesOnScreen", () => s.data.get(key) === "one");
	assert.equal(value(), "fit", "default");
	await set.call(view, "pagesOnScreen", "one", key);
	assert.equal(s.data.get(key), "one");
	assert.equal(value(), "one");
	assert.deepEqual(s.log, [`store ${key}=one`, "saveSettings"], "stored first, then the save that relays out");
	await set.call(view, "pagesOnScreen", "fit", key);
	assert.equal(s.data.has(key), false, "the default leaves nothing stored");
	assert.equal(value(), "fit");
	await set.call(view, "pagesOnScreen", "nonsense", key);
	assert.equal(value(), "fit");
});

test("ONE-6: Reset appearance clears the choice before it saves", async () => {
	const key = constant("PAGES_ON_SCREEN_KEY");
	const flow = constant("PAGE_FLOW_KEY");
	const reset = asyncMethod("\tprivate async resetAppearance(): Promise<void> {", ["DEFAULT_SETTINGS", "PAGE_FLOW_KEY", "PAGES_ON_SCREEN_KEY"]);
	const s = storage();
	s.data.set(key, "one");
	s.data.set(flow, "vertical");
	const view = { app: s.app, plugin: { settings: {}, saveSettings: async () => { s.log.push("saveSettings"); } }, update: () => undefined };
	await reset.call(view, {}, flow, key);
	assert.equal(s.data.has(key), false);
	assert.equal(s.data.has(flow), false);
	assert.ok(s.log.indexOf(`store ${key}=null`) < s.log.indexOf("saveSettings"));
});

test("ONE-7: the Pages on screen row sits in Page, just before Page turns, and is hidden on a phone only", () => {
	const page = body("\tprivate appearancePage(");
	const row = page.indexOf("name: \"Pages on screen\"");
	assert.ok(row > page.indexOf("heading: \"Page\""));
	assert.ok(row < page.indexOf("name: \"Page turns\""));
	const entry = page.slice(row, page.indexOf("name: \"Page turns\""));
	assert.match(entry, /visible: !Platform\.isPhone,/);
	assert.match(entry, /key: "pagesOnScreen", options: \{ fit: "Two when they fit", one: "One" \}/);
});

test("ONE-8: in single layout the column gap is the side padding, so no other page shows beside the page at rest", () => {
	const gap = compileFunction(inner("\tprivate getSinglePageGap("), ["spread", "getComputedStyle"]) as (this: unknown, spread: unknown, gcs: unknown) => number;
	const view = { getMinSidePaddingPx: () => 72 };
	// A 2400 px pane with a 700 px page: 850 px each side.
	assert.equal(gap.call(view, {}, () => ({ paddingLeft: "850px", paddingRight: "850px" })), 850);
	// The neighbour starts at padding + page + gap = the pane's right edge, where overflow: clip cuts.
	const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
	assert.match(css, /\.tmr-spread \{[^}]*overflow: clip;[^}]*padding: 2\.0625rem var\(--tmr-side-pad\) 1rem;/);
	assert.match(css, /\.tmr-root\.tmr-layout-single \{\n\t--tmr-side-pad: max\(calc\(var\(--tmr-side-pad-min\) \* var\(--tmr-margin-scale, 1\)\), calc\(\(100% - var\(--tmr-line-width\)\) \/ 2\)\);/);
	assert.match(inner("\tprivate getColumnGap("), /mode === "single" \? this\.getSinglePageGap\(spread\)/);
});
