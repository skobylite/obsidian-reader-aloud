import assert from "node:assert/strict";
import { test } from "node:test";
import { HighlightPainter } from "../tts/highlight";
import { HL_SENTENCE, HL_WORD } from "../tts/types";

/* ── fakes ─────────────────────────────────────────────────────────────── */

class FakeHighlight {
	priority = 0;
	ranges = new Set<unknown>();
	add(r: unknown): void { this.ranges.add(r); }
	clear(): void { this.ranges.clear(); }
}

class FakeSheet {
	text = "";
	replaceSync(text: string): void { this.text = text; }
}

interface Probe { className: string; removed: boolean; remove(): void }

type Styles = Record<string, { backgroundColor: string; color: string; tokens: Record<string, string> }>;

function makeWindow(supported = true) {
	const registry = new Map<string, unknown>();
	const doc = { adoptedStyleSheets: [] as unknown[] };
	let styles: Styles = {
		"tmr-tts-probe tmr-tts-probe-sentence": { backgroundColor: "rgb(1, 2, 3)", color: "rgb(0, 0, 0)", tokens: { "--tmr-tts-sentence-bg": "x" } },
		"tmr-tts-probe tmr-tts-probe-word": { backgroundColor: "rgb(4, 5, 6)", color: "rgb(7, 8, 9)", tokens: { "--tmr-tts-word-bg": "y" } },
	};
	const win: Record<string, unknown> = {
		CSS: { highlights: registry },
		document: doc,
		CSSStyleSheet: FakeSheet,
		getComputedStyle: (el: Probe) => {
			const st = styles[el.className] ?? { backgroundColor: "", color: "", tokens: {} };
			return { backgroundColor: st.backgroundColor, color: st.color, getPropertyValue: (name: string) => st.tokens[name] ?? "" };
		},
	};
	if (supported) win.Highlight = FakeHighlight;
	const probes: Probe[] = [];
	const root = {
		ownerDocument: { defaultView: win },
		createSpan: (o: { cls: string }): Probe => {
			const p: Probe = { className: o.cls, removed: false, remove(): void { p.removed = true; } };
			probes.push(p);
			return p;
		},
	} as unknown as HTMLElement;
	return {
		win: win as unknown as Window, registry, doc, root, probes,
		setStyles: (s: Styles) => { styles = s; },
	};
}

function ranges(registry: Map<string, unknown>, name: string): unknown[] {
	const h = registry.get(name) as FakeHighlight | undefined;
	return h ? Array.from(h.ranges) : [];
}

const R1 = { r: 1 } as unknown as Range;
const R2 = { r: 2 } as unknown as Range;

/* ── tests ─────────────────────────────────────────────────────────────── */

test("supported needs Highlight, CSS.highlights and adoptedStyleSheets", () => {
	assert.equal(HighlightPainter.supported(makeWindow().win), true);
	assert.equal(HighlightPainter.supported(makeWindow(false).win), false);
});

test("modes: both paints sentence and word, sentence paints no word, off paints nothing", () => {
	const w = makeWindow();
	const p = new HighlightPainter(w.win);
	const owner = {};
	p.paint(owner, R1, R2);
	assert.deepEqual(ranges(w.registry, HL_SENTENCE), [R1]);
	assert.deepEqual(ranges(w.registry, HL_WORD), [R2]);
	assert.equal((w.registry.get(HL_SENTENCE) as FakeHighlight).priority, 2);
	assert.equal((w.registry.get(HL_WORD) as FakeHighlight).priority, 3);
	p.setMode("sentence");
	assert.deepEqual(ranges(w.registry, HL_SENTENCE), [R1]);
	assert.deepEqual(ranges(w.registry, HL_WORD), []);
	p.setMode("off");
	assert.deepEqual(ranges(w.registry, HL_SENTENCE), []);
	assert.deepEqual(ranges(w.registry, HL_WORD), []);
});

test("clear is a no-op for an owner that did not paint last", () => {
	const w = makeWindow();
	const p = new HighlightPainter(w.win);
	const a = {};
	const b = {};
	p.paint(a, R1, R2);
	p.clear(b);
	assert.deepEqual(ranges(w.registry, HL_SENTENCE), [R1]);
	p.clear(a);
	assert.deepEqual(ranges(w.registry, HL_SENTENCE), []);
	assert.deepEqual(ranges(w.registry, HL_WORD), []);
});

test("unsupported window: every method is a no-op", () => {
	const w = makeWindow(false);
	const p = new HighlightPainter(w.win);
	p.setColours(w.root);
	p.paint({}, R1, R2);
	p.setMode("sentence");
	p.dispose();
	assert.equal(w.registry.size, 0);
	assert.equal(w.doc.adoptedStyleSheets.length, 0);
	assert.equal(w.probes.length, 0);
});

test("setColours writes literal colours from the probe and removes the probe", () => {
	const w = makeWindow();
	const p = new HighlightPainter(w.win);
	p.setColours(w.root);
	assert.equal(w.doc.adoptedStyleSheets.length, 1);
	const sheet = w.doc.adoptedStyleSheets[0] as FakeSheet;
	assert.equal(sheet.text, `::highlight(${HL_SENTENCE}){background-color:rgb(1, 2, 3)}\n::highlight(${HL_WORD}){background-color:rgb(4, 5, 6);color:rgb(7, 8, 9)}`);
	assert.ok(w.probes.length > 0 && w.probes.every((x) => x.removed));
	assert.ok(!sheet.text.includes("var("));
});

test("a sentence token set to transparent paints no wash (forced colours); an unresolved token uses the fallback", () => {
	const w = makeWindow();
	w.setStyles({
		"tmr-tts-probe tmr-tts-probe-sentence": { backgroundColor: "rgba(0, 0, 0, 0)", color: "", tokens: { "--tmr-tts-sentence-bg": "transparent" } },
		"tmr-tts-probe tmr-tts-probe-word": { backgroundColor: "Highlight", color: "HighlightText", tokens: { "--tmr-tts-word-bg": "Highlight" } },
	});
	const p = new HighlightPainter(w.win);
	p.setColours(w.root);
	const sheet = w.doc.adoptedStyleSheets[0] as FakeSheet;
	assert.match(sheet.text, /::highlight\(tmr-tts-sentence\)\{background-color:transparent\}/);
	assert.match(sheet.text, /background-color:Highlight;color:HighlightText/);

	const u = makeWindow();
	u.setStyles({});
	const q = new HighlightPainter(u.win);
	q.setColours(u.root);
	const fallback = u.doc.adoptedStyleSheets[0] as FakeSheet;
	assert.match(fallback.text, /tmr-tts-sentence\)\{background-color:rgba\(110,167,147,0\.14\)\}/);
});

test("dispose removes only our registry entries and our stylesheet", () => {
	const w = makeWindow();
	const foreignSheet = new FakeSheet();
	w.doc.adoptedStyleSheets.push(foreignSheet);
	const p = new HighlightPainter(w.win);
	p.paint({}, R1, R2);
	p.setColours(w.root);
	const foreign = new FakeHighlight();
	w.registry.set(HL_WORD, foreign);
	p.dispose();
	assert.equal(w.registry.has(HL_SENTENCE), false);
	assert.equal(w.registry.get(HL_WORD), foreign, "someone else's entry under the same name stays");
	assert.deepEqual(w.doc.adoptedStyleSheets, [foreignSheet]);
	p.paint({}, R1, R2);
	assert.equal(w.registry.has(HL_SENTENCE), false, "a disposed painter paints nothing");
});

test("a replaced registry entry is re-asserted on the next paint", () => {
	const w = makeWindow();
	const p = new HighlightPainter(w.win);
	p.paint({}, R1, null);
	w.registry.set(HL_SENTENCE, new FakeHighlight());
	p.paint({}, R2, null);
	assert.deepEqual(ranges(w.registry, HL_SENTENCE), [R2]);
});
