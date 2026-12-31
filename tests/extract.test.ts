import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { blocksFor, extractBlocks, firstRect, forgetBlocks, positionOf, rangeOf } from "../tts/extract";
import type { BlockDom } from "../tts/types";

const SYNTHETIC_OK = new RegExp("^[ \\n\\p{L}]+$", "u");

function spine(html: string, attrs = 'data-spine-index="3" lang="en"'): HTMLElement {
	const { document } = parseHTML(`<!DOCTYPE html><html><body><div class="tmr-spine-item" ${attrs}>${html}</div></body></html>`);
	return document.querySelector(".tmr-spine-item") as unknown as HTMLElement;
}

/** Every character is covered by exactly one run, and real runs copy their node one to one. */
function checkRuns(block: BlockDom): void {
	let at = 0;
	for (const run of block.runs) {
		assert.equal(run.start, at, `runs of ${block.key} are contiguous`);
		assert.ok(run.end > run.start, "runs are not empty");
		const piece = block.text.slice(run.start, run.end);
		if (run.node) {
			assert.equal(run.node.data.slice(run.nodeStart, run.nodeStart + piece.length), piece);
		} else {
			assert.match(piece, SYNTHETIC_OK);
		}
		at = run.end;
	}
	assert.equal(at, block.text.length, `runs of ${block.key} cover the text`);
	assert.ok(block.text.length > 0);
	assert.equal(block.text, block.text.trim());
}

function extract(root: HTMLElement, bookLang: string | null = "en"): BlockDom[] {
	const blocks = extractBlocks(root, 3, bookLang);
	blocks.forEach((b, i) => {
		assert.equal(b.key, "b" + String(i));
		assert.equal(b.spine, 3);
		checkRuns(b);
	});
	return blocks;
}

function texts(html: string): string[] {
	return extract(spine(html)).map((b) => b.text);
}

function textNode(el: Element, text: string): Text {
	const walk = (n: Node): Text | null => {
		if (n.nodeType === 3 && (n as Text).data.includes(text)) return n as Text;
		for (let i = 0; i < n.childNodes.length; i++) {
			const hit = walk(n.childNodes[i]);
			if (hit) return hit;
		}
		return null;
	};
	const hit = walk(el);
	assert.ok(hit, `text node with ${text}`);
	return hit;
}

/** linkedom has no Range: record what rangeOf sets. */
interface FakeRange { sn: Node | null; so: number; en: Node | null; eo: number }
function fakeRanges(root: HTMLElement): void {
	(root.ownerDocument as unknown as { createRange: () => unknown }).createRange = () => {
		const r: FakeRange & { setStart(n: Node, o: number): void; setEnd(n: Node, o: number): void } = {
			sn: null, so: 0, en: null, eo: 0,
			setStart(n: Node, o: number) { r.sn = n; r.so = o; },
			setEnd(n: Node, o: number) { r.en = n; r.eo = o; },
		};
		return r;
	};
}
function rangeText(range: Range | null): string {
	assert.ok(range);
	const r = range as unknown as FakeRange;
	assert.equal(r.sn, r.en, "test ranges stay in one node");
	return (r.sn as Text).data.slice(r.so, r.eo);
}

/* ── Blocks and whitespace ───────────────────────────────────────────────── */

test("T1 inline elements join words and map to their own text node", () => {
	const root = spine("<p>Hello <i>big</i> world.</p>");
	const [b] = extract(root);
	assert.equal(b.text, "Hello big world.");
	const big = b.runs.find((r) => r.node && r.node.data === "big");
	assert.ok(big);
	assert.equal(b.text.slice(big.start, big.end), "big");
	assert.equal(b.el.localName, "p");
});

test("T2 anonymous text around a child block makes its own blocks", () => {
	assert.deepEqual(texts("<div>Intro <p>Para.</p> tail</div>"), ["Intro", "Para.", "tail"]);
});

test("T3 nested wrappers give one block hosted by the inner element", () => {
	const [b] = extract(spine('<div class="a"><div class="b">Text</div></div>'));
	assert.equal(b.text, "Text");
	assert.equal(b.el.getAttribute("class"), "b");
});

test("nested blocks inside a blockquote are separate blocks", () => {
	const blocks = extract(spine("<blockquote><p>A one.</p><p>B two.</p></blockquote>"));
	assert.deepEqual(blocks.map((b) => [b.text, b.el.localName]), [["A one.", "p"], ["B two.", "p"]]);
});

test("T4 block-display spans become lines of one block", () => {
	const [b] = extract(spine('<p><span style="display:block">Line one</span><span style="display: block;">Line two</span></p>'));
	assert.equal(b.text, "Line one\nLine two");
	const nl = b.runs.find((r) => b.text.slice(r.start, r.end) === "\n");
	assert.ok(nl && nl.node === null, "the line break is synthetic");
});

test("inline-block parts get a synthetic space between them", () => {
	const [b] = extract(spine('<p><span style="display:inline-block">Chapter</span><span style="display:inline-block">One</span></p>'));
	assert.equal(b.text, "Chapter One");
	assert.equal(b.runs[1].node, null);
});

test("a floated or short block-display drop-cap wrapper stays in its word", () => {
	assert.deepEqual(texts('<p><span style="float:left;display:block">W</span>hen it began.</p>'), ["When it began."]);
	assert.deepEqual(texts('<p><span style="display:block">W</span>hen it began.</p>'), ["When it began."]);
});

test("T5 collapsed whitespace maps the next word to its node offset", () => {
	const root = spine("<p>a  \n\t b</p>");
	const [b] = extract(root);
	assert.equal(b.text, "a b");
	const run = b.runs.find((r) => r.start <= 2 && r.end > 2);
	assert.ok(run && run.node);
	assert.equal(run.nodeStart + (2 - run.start), 6);
	assert.deepEqual(positionOf([b], textNode(root, "a "), 6), { blockKey: "b0", char: 2 });
});

test("non-breaking and other Unicode spaces collapse to one space", () => {
	const [b] = extract(spine("<p>10\u00A0km \u2003 away\u202F!</p>"));
	assert.equal(b.text, "10 km away !");
});

test("T6 soft hyphens and invisible characters are dropped", () => {
	const root = spine("<p>co\u00ADoperate\u200Bnow wo\u2060rd\uFEFF zw\u200Dj</p>");
	const [b] = extract(root);
	assert.equal(b.text, "cooperatenow word zw\u200Dj");
	const node = textNode(root, "operate");
	assert.deepEqual(positionOf([b], node, 3), { blockKey: "b0", char: 2 });
	assert.deepEqual(positionOf([b], node, 2), { blockKey: "b0", char: 2 }, "a point on the soft hyphen gives the next letter");
});

test("T6b soft hyphen before now maps now to node offset 11", () => {
	const root = spine("<p>co\u00ADoperate now</p>");
	assert.deepEqual(texts("<p>co&shy;operate now</p>"), ["cooperate now"], "the entity form too");
	const [b] = extract(root);
	assert.equal(b.text, "cooperate now");
	const run = b.runs[b.runs.length - 1];
	assert.equal(run.nodeStart + (b.text.indexOf("now") - run.start), 11);
});

test("T7 whitespace across nodes is one space", () => {
	assert.deepEqual(texts("<p>end <b> </b> start</p>"), ["end start"]);
});

test("T8 a <br> between spans gives one line break and no stray spaces", () => {
	assert.deepEqual(texts("<p><span>Line one</span>\n  <br/>\n  <span>line two</span></p>"), ["Line one\nline two"]);
});

test("T9 verse lines keep their break", () => {
	const [b] = extract(spine("<p><span>Roses are red,</span><br/><span>Violets are blue</span></p>"));
	assert.equal(b.text, "Roses are red,\nViolets are blue");
});

test("repeated, leading and trailing <br> are collapsed or dropped", () => {
	assert.deepEqual(texts("<p><br/>One<br/><br/> <br/>Two<br/></p>"), ["One\nTwo"]);
});

test("a hyphen at a <br> joins the word; verse keeps it", () => {
	assert.deepEqual(texts("<p>an exam-<br/>ple of it</p>"), ["an example of it"]);
	assert.deepEqual(texts("<p>Well-<br/>Known</p>"), ["Well-\nKnown"]);
	const [v] = extract(spine('<div class="tmr-stanza"><p>half-<br/>way</p></div>'));
	assert.equal(v.text, "half-\nway");
	assert.equal(v.verse, true);
});

/* ── Note marks and superscripts ─────────────────────────────────────────── */

test("T10 a linked superscript mark is dropped", () => {
	assert.deepEqual(texts('<p>Word<sup><a href="#n1">1</a></sup>. Next.</p>'), ["Word. Next."]);
	assert.deepEqual(texts('<p>Word<a href="#n1"><sup>2</sup></a> next.</p>'), ["Word next."]);
});

test("T11 exponents are kept", () => {
	assert.deepEqual(texts("<p>E = mc<sup>2</sup> holds.</p>"), ["E = mc2 holds."]);
	assert.deepEqual(texts("<p>About 10<sup>6</sup> stars.</p>"), ["About 106 stars."]);
});

test("unlinked digit and symbol superscripts after a word are marks", () => {
	assert.deepEqual(texts("<p>Claimed<sup>12</sup> here<sup>*</sup>.</p>"), ["Claimed here."]);
});

test("M1 letter superscripts are kept and joined to their word", () => {
	assert.deepEqual(texts("<p>The 19<sup>th</sup> century, M<sup>me</sup> Roux, XIX<sup>e</sup> siècle.</p>"),
		["The 19th century, Mme Roux, XIXe siècle."]);
});

test("T12 a cross-reference number after a space is kept", () => {
	assert.deepEqual(texts('<p>See Chapter <a href="#s3-c3">3</a> now.</p>'), ["See Chapter 3 now."]);
});

test("glued and bracketed reference links are marks", () => {
	assert.deepEqual(texts('<p>Claim<a href="#x">1</a>. More <a href="notes.xhtml#n2">[2]</a> text.</p>'), ["Claim. More text."]);
});

test("semantic note references are dropped whatever their text", () => {
	assert.deepEqual(texts('<p>Text<a role="doc-noteref" href="#n">see note</a> and<span data-tmr-epub-type="noteref se:x">†</span> on.</p>'),
		["Text and on."]);
});

test("citations: wrapped links and leftover bracketed numbers are dropped", () => {
	assert.deepEqual(texts('<p>As shown <a class="tmr-citation" href="b.xhtml#tmr-cite-12" data-cite="12">[12]</a>, it works.</p>'),
		["As shown, it works."]);
	assert.deepEqual(texts("<p>As shown [12]. Also [3, 4] here and 1850.[3] Next.</p>"),
		["As shown. Also [3, 4] here and 1850. Next."]);
});

test("T13 page-break markers are dropped", () => {
	assert.deepEqual(texts('<p>Text<span data-tmr-epub-type="pagebreak" title="12">12</span> more <span role="doc-pagebreak">13</span>end</p>'),
		["Text more end"]);
});

/* ── Footnote bodies ─────────────────────────────────────────────────────── */

test("T14 semantic footnote bodies are blocks marked skipped", () => {
	const blocks = extract(spine('<p>Body.</p><aside data-tmr-epub-type="footnote"><p>Note text.</p></aside><div role="doc-endnotes"><p>End note.</p></div>'));
	assert.deepEqual(blocks.map((b) => [b.text, b.skipped]), [["Body.", null], ["Note text.", "footnote"], ["End note.", "footnote"]]);
});

test("an inline footnote-marked element becomes its own skipped block", () => {
	const blocks = extract(spine('<p>Body text.<span role="doc-footnote">Hidden note.</span></p>'));
	assert.deepEqual(blocks.map((b) => [b.text, b.skipped]), [["Body text.", null], ["Hidden note.", "footnote"]]);
});

test("T15 a same-file backlinked note is skipped", () => {
	const blocks = extract(spine('<p>Claim<a id="s3-r1" href="#s3-f1">1</a>.</p><p id="s3-f1"><a href="#s3-r1">1</a> Source text.</p>'));
	assert.deepEqual(blocks.map((b) => [b.text, b.skipped]), [["Claim.", null], ["1 Source text.", "footnote"]]);
});

test("the Calibre pattern: the anchor id sits on the note's own link", () => {
	const blocks = extract(spine('<p>Claim<sup><a id="s3-r1" href="#s3-fn1">1</a></sup>.</p><p class="note"><a id="s3-fn1" href="#s3-r1">[1]</a> Source.</p>'));
	assert.deepEqual(blocks.map((b) => [b.text, b.skipped]), [["Claim.", null], ["Source.", "footnote"]]);
});

test("a block that starts with a link but has no backlink is read", () => {
	const blocks = extract(spine('<p><a href="#s3-x">1</a> Introduction.</p><h2 id="s3-x">One</h2>'));
	assert.equal(blocks[0].skipped, null);
});

test("a leading backlink mark makes a footnote", () => {
	const [b] = extract(spine('<p><a data-tmr-epub-type="backlink" href="ch.xhtml#r">↩</a> A note.</p>'));
	assert.equal(b.text, "A note.");
	assert.equal(b.skipped, "footnote");
});

test("the 80 percent rule marks a notes file", () => {
	const notes = (n: number, total: number) => {
		let html = "<h1>Notes</h1>";
		for (let i = 1; i <= total; i++) {
			html += i <= n ? `<p id="n${i}"><a href="ch1.xhtml#r${i}">${i}</a> Note ${i}.</p>` : `<p>Plain ${i}.</p>`;
		}
		return extract(spine(html));
	};
	assert.ok(notes(4, 5).every((b) => b.skipped === "footnote"));
	assert.ok(notes(3, 5).every((b) => b.skipped === null));
});

test("T31 FB2: notes document marked doc-endnotes, note links dropped", () => {
	const notes = extract(spine('<section role="doc-endnotes"><section id="s9-n1"><h2>1</h2><p>Note text.</p></section></section>'));
	assert.ok(notes.length === 2 && notes.every((b) => b.skipped === "footnote"));
	assert.equal(notes[0].heading, true);
	assert.deepEqual(texts('<p>Text<a role="doc-noteref" href="fb2-notes.xhtml#n1">[1]</a> more.</p>'), ["Text more."]);
});

test("a file of nothing but notes skips its title too", () => {
	// Harden: the notes file of an EPUB 3 book read "Notes" alone at the end of the book.
	const endnotes = extract(spine('<h1>Notes</h1><section data-tmr-epub-type="endnotes"><ol>'
		+ '<li data-tmr-epub-type="endnote" id="en1"><p>One. <a href="ch3.xhtml#er1">↩</a></p></li></ol></section>'));
	assert.deepEqual(endnotes.map((b) => [b.text, b.skipped]), [["Notes", "footnote"], ["One. ↩", "footnote"]]);
	// The FB2 notes body as fb2.ts renders it: a title, then one section per note with role doc-endnote.
	const fb2 = extract(spine('<h1>Notes</h1><section id="n1" role="doc-endnote"><h2>1</h2><p>First note.</p></section>'));
	assert.ok(fb2.length === 3 && fb2.every((b) => b.skipped === "footnote"));
	// A chapter with text keeps its heading.
	const chapter = extract(spine('<h1>Two</h1><p>Body.</p><aside data-tmr-epub-type="footnote"><p>Note.</p></aside>'));
	assert.deepEqual(chapter.map((b) => b.skipped), [null, null, "footnote"]);
});

test("T33 keys do not depend on footnote skipping and the cache is reused", () => {
	const root = spine('<p>A one.</p><aside data-tmr-epub-type="footnote"><p>Note.</p></aside><p>* * *</p><p>B two.</p>');
	const first = blocksFor(root, 3, "en");
	assert.deepEqual(first.map((b) => [b.key, b.text, b.skipped]),
		[["b0", "A one.", null], ["b1", "Note.", "footnote"], ["b2", "B two.", null]]);
	assert.equal(blocksFor(root, 3, "en"), first, "same array from the cache");
});

/* ── Things that are never spoken ────────────────────────────────────────── */

test("nav, hidden content and screen-reader copies produce nothing", () => {
	assert.deepEqual(texts(
		'<nav><ol><li>Chapter 1</li></ol></nav>' +
		'<div data-tmr-epub-type="toc"><p>Contents</p></div>' +
		'<p hidden>Hidden.</p><p style="display:none">None.</p><p>Shown <span style="visibility: hidden">ghost</span>text.</p>' +
		'<p>Lead<span data-epub-sr-only="">copy</span> on.</p>' +
		'<script>var x = 1;</script>'),
	["Shown text.", "Lead on."]);
});

test("T25 blocks without letters or digits produce no block and no key", () => {
	const blocks = extract(spine("<p>A.</p><p>* * *</p><hr/><p>—</p><p>B.</p>"));
	assert.deepEqual(blocks.map((b) => b.key + ":" + b.text), ["b0:A.", "b1:B."]);
});

test("callout separators are not read", () => {
	assert.deepEqual(texts('<div class="tmr-callout-group"><p>Step one.</p><p class="tmr-callout-sep">↓</p><p>Step two.</p></div>'),
		["Step one.", "Step two."]);
});

test("text marked unspoken is shown but not read", () => {
	assert.deepEqual(texts('<p>Text <span class="tmr-unspoken">hidden</span> more.</p>'), ["Text more."]);
	assert.deepEqual(texts('<p>A.</p><p class="tmr-unspoken">Gone.</p><p>B.</p>'), ["A.", "B."]);
});

test("images: alt text is never read, except a leading drop-cap letter", () => {
	assert.deepEqual(texts('<figure><img alt="A map of the harbour"/><figcaption>The harbour.</figcaption></figure>'), ["The harbour."]);
	assert.deepEqual(texts('<p>Text <img alt="X"/> on.</p>'), ["Text on."]);
	const root = spine('<p><img class="dropcap" alt="W" src="w.png"/>hen it began.</p>');
	const [b] = extract(root);
	assert.equal(b.text, "When it began.");
	assert.equal(b.runs[0].node, null, "the capital is synthetic");
	const img = root.querySelector("img") as Element;
	assert.deepEqual(positionOf([b], img.parentNode as Node, 0), { blockKey: "b0", char: 0 });
});

test("T16 an aria-hidden capital is read, the screen-reader copy is not", () => {
	assert.deepEqual(texts('<p><span aria-hidden="true" class="dropcap">W</span><span data-epub-sr-only="">W</span>hen it began.</p>'),
		["When it began."]);
});

test("T18 reader capitals: same text as the raw render, the capital maps to char 0", () => {
	const raw = extract(spine("<h1>One</h1><p>The first sentence.</p>"));
	const root = spine('<h1>One</h1><p class="tmr-drop-cap tmr-has-capital"><span class="tmr-capital" aria-hidden="true" data-letter="T"><canvas></canvas></span><span class="tmr-opening-letter">T</span>he first sentence.</p>');
	const mounted = extract(root);
	assert.deepEqual(mounted.map((b) => [b.key, b.text]), raw.map((b) => [b.key, b.text]));
	const cap = root.querySelector(".tmr-capital") as Element;
	assert.deepEqual(positionOf(mounted, cap, 0), { blockKey: "b1", char: 0 });
	assert.deepEqual(positionOf(mounted, textNode(root, "he first"), 0), { blockKey: "b1", char: 1 });
});

test("T19 ruby annotations are not read", () => {
	assert.deepEqual(texts("<p>漢<ruby>字<rt>じ</rt></ruby>です</p>"), ["漢字です"]);
});

test("T20 numeric tables are skipped, T21 text tables are read cell by cell", () => {
	let rows = "";
	for (let r = 0; r < 5; r++) rows += `<tr><td>${r}</td><td>${r * 2}</td><td>${r * 3}</td><td>${r * 4}</td></tr>`;
	assert.deepEqual(texts(`<p>Before.</p><table>${rows}</table><p>After.</p>`), ["Before.", "After."]);
	assert.deepEqual(texts("<table><tr><th>Name</th><th>Role</th></tr><tr><td>Ann</td><td>Chair</td></tr></table>"),
		["Name", "Role", "Ann", "Chair"]);
});

test("T22 code is skipped; T23 plain pre keeps its lines", () => {
	assert.deepEqual(texts("<pre><code>for (;;) {}</code></pre>"), []);
	assert.deepEqual(texts('<pre class="listing">x = 1</pre>'), []);
	assert.deepEqual(texts("<p>Run <code>npm</code> then <code>const value = computeTheAnswerToEverythingNow(42);</code> ok.</p>"),
		["Run npm then ok."]);
	const root = spine("<pre>Line one\nLine two\n\n   Line three</pre>");
	const [b] = extract(root);
	assert.equal(b.text, "Line one\nLine two\nLine three");
	assert.equal(b.verse, true);
	assert.ok(b.runs[0].node && b.runs[0].end > 8, "the first source line break maps to its own character");
});

test("white-space: pre from the style attribute keeps line breaks", () => {
	assert.deepEqual(texts('<div style="white-space: pre-line">One\nTwo</div>'), ["One\nTwo"]);
});

/* ── Headings, verse, language ───────────────────────────────────────────── */

test("T32 Standard Ebooks headings", () => {
	const blocks = extract(spine('<hgroup><h2><span data-tmr-epub-type="se:label">Book</span> <span data-tmr-epub-type="z3998:ordinal z3998:roman">II</span></h2><p data-tmr-epub-type="title">The Man in the Street</p></hgroup><p>Body text.</p>'));
	assert.deepEqual(blocks.map((b) => [b.text, b.heading]), [["Book II", true], ["The Man in the Street", true], ["Body text.", false]]);
});

test("FB2 verse and titles", () => {
	const blocks = extract(spine('<h1>Part one<br/>The start</h1><div class="tmr-poem"><div class="tmr-stanza"><p class="tmr-verse">A line,</p><p class="tmr-verse">another line.</p></div></div>'));
	assert.deepEqual(blocks.map((b) => [b.text, b.heading, b.verse]),
		[["Part one\nThe start", true, false], ["A line,", false, true], ["another line.", false, true]]);
});

test("T24 language: nearest valid tag, then the root, then the book, then und", () => {
	const blocks = extract(spine('<p>One.</p><div lang="fr"><p>Deux.</p><p lang="!!">Trois.</p></div><p lang="">Four.</p><p>Five <span lang="de">sechs</span>.</p>', 'data-spine-index="3" lang="en-GB"'));
	assert.deepEqual(blocks.map((b) => b.lang), ["en-GB", "fr", "fr", "en-GB", "en-GB"]);
	assert.equal(extract(spine("<p lang=\"en_US\">Hi. There.</p>"))[0].lang, "en-US");
	assert.equal(extract(spine("<p>Hallo.</p>", 'data-spine-index="3"'), "de")[0].lang, "de");
	assert.equal(extract(spine("<p>Hallo.</p>", 'data-spine-index="3" lang="xx_!"'), null)[0].lang, "und");
});

test("the slide copy is never read", () => {
	const { document } = parseHTML('<!DOCTYPE html><html><body><div class="tmr-slide-copy"><div class="tmr-spine-item"><p>Copy.</p></div></div></body></html>');
	assert.deepEqual(extractBlocks(document.querySelector(".tmr-spine-item") as unknown as Element, 0, "en"), []);
});

/* ── Cache ───────────────────────────────────────────────────────────────── */

test("blocksFor re-extracts when stale and after forgetBlocks", () => {
	const root = spine("<p>Alpha beta.</p><p>Gamma delta.</p>");
	const first = blocksFor(root, 3, "en");
	textNode(root, "Gamma").data = "G";
	const second = blocksFor(root, 3, "en");
	assert.notEqual(second, first, "a shortened text node invalidates the cache");
	assert.equal(second[1].text, "G");
	assert.equal(blocksFor(root, 3, "en"), second);
	root.appendChild((root.firstChild as Node).cloneNode(true));
	const third = blocksFor(root, 3, "en");
	assert.equal(third.length, 3, "a new child invalidates the cache");
	forgetBlocks(root);
	assert.notEqual(blocksFor(root, 3, "en"), third);
	assert.notEqual(blocksFor(root, 4, "en"), blocksFor(root, 3, "en"), "another spine index re-extracts");
});

/* ── Ranges and positions ────────────────────────────────────────────────── */

test("rangeOf maps text spans to node offsets and skips synthetic edges", () => {
	const root = spine("<p>Hello <i>big</i> world.</p><p><span style=\"display:block\">Line one</span><span style=\"display:block\">Line two</span></p>");
	fakeRanges(root);
	const [a, b] = extract(root);
	assert.equal(rangeText(rangeOf(a, 6, 9)), "big");
	assert.equal(rangeText(rangeOf(a, 10, 15)), "world");
	assert.equal(rangeText(rangeOf(b, 8, 13)), "Line", "a span starting on the synthetic break starts at the next real character");
	assert.equal(rangeOf(b, 8, 9), null, "only synthetic characters");
	assert.equal(rangeOf(a, 3, 3), null);
	const whole = rangeOf(a, 0, a.text.length) as unknown as FakeRange;
	assert.equal((whole.sn as Text).data, "Hello ");
	assert.equal(whole.so, 0);
	assert.equal((whole.en as Text).data, " world.");
	assert.equal(whole.eo, 7);
});

test("rangeOf returns null for a node detached from the block, or when setting throws", () => {
	const root = spine("<p>Alpha <b>beta</b> gamma.</p>");
	fakeRanges(root);
	const [b] = extract(root);
	(root.querySelector("b") as Element).remove();
	assert.equal(rangeOf(b, 6, 10), null);
	(root.ownerDocument as unknown as { createRange: () => unknown }).createRange = () => ({
		setStart() { throw new Error("IndexSizeError"); },
		setEnd() { /* unused */ },
	});
	assert.equal(rangeOf(b, 0, 5), null);
});

test("T30 range edges inside an emoji snap to the whole grapheme", () => {
	const root = spine("<p>Wave 👨‍👩‍👧 hi.</p>");
	fakeRanges(root);
	const [b] = extract(root);
	const at = b.text.indexOf("👨");
	assert.equal(rangeText(rangeOf(b, at, at + 3)), "👨‍👩‍👧");
	assert.equal(rangeText(rangeOf(b, at + 1, at + 2)), "👨‍👩‍👧");
});

test("positionOf: text points, element points, skipped content and outside", () => {
	const root = spine('<p>Alpha<sup><a href="#n">1</a></sup> beta.</p><div>Intro <p>Para.</p> tail</div>');
	const blocks = extract(root);
	assert.deepEqual(blocks.map((b) => b.text), ["Alpha beta.", "Intro", "Para.", "tail"]);
	assert.deepEqual(positionOf(blocks, textNode(root, "Alpha"), 2), { blockKey: "b0", char: 2 });
	assert.deepEqual(positionOf(blocks, textNode(root, "1"), 0), { blockKey: "b0", char: 5 }, "inside a note mark: the next real character");
	assert.deepEqual(positionOf(blocks, textNode(root, " beta"), 1), { blockKey: "b0", char: 6 });
	const div = root.querySelector("div") as Element;
	assert.deepEqual(positionOf(blocks, div, 1), { blockKey: "b2", char: 0 }, "before the child paragraph");
	assert.deepEqual(positionOf(blocks, div, 2), { blockKey: "b3", char: 0 });
	assert.deepEqual(positionOf(blocks, textNode(root, "Intro"), 5), { blockKey: "b2", char: 0 }, "a trailing space is not read");
	assert.equal(positionOf(blocks, root.ownerDocument.body, 0), null);
	assert.equal(positionOf(blocks, textNode(root, " tail"), 5), null, "after the last real character");
	for (const b of blocks) {
		for (const run of b.runs) {
			if (!run.node) continue;
			assert.deepEqual(positionOf(blocks, run.node, run.nodeStart), { blockKey: b.key, char: run.start }, "round trip");
		}
	}
});

test("firstRect takes the first rectangle with an area", () => {
	const rect = (width: number, height: number) => ({ width, height }) as DOMRect;
	const range = { getClientRects: () => [rect(0, 12), rect(4, 0), rect(5, 12)] } as unknown as Range;
	assert.deepEqual(firstRect(range), rect(5, 12));
	assert.equal(firstRect({ getClientRects: () => [rect(0, 0)] } as unknown as Range), null);
});

/* ── Review regressions ──────────────────────────────────────────────────── */

test("a body paragraph that opens with a note reference is read; its note is skipped", () => {
	const blocks = extract(spine('<p><a id="r1" href="#f1">*</a> All names are invented, he said.</p><p>Chapter text.</p><aside id="f1"><p><a href="#r1">*</a> The author.</p></aside>'));
	assert.deepEqual(blocks.map((b) => b.skipped), [null, null, "footnote"]);
});

test("every paragraph of a multi-paragraph note found by its backlink is skipped", () => {
	const blocks = extract(spine('<p>Ref<a id="r1" href="#f1">1</a>.</p><div id="f1"><p><a href="#r1">1.</a> Source.</p><p>Second para of note.</p></div><p>After.</p>'));
	assert.deepEqual(blocks.map((b) => [b.text, b.skipped]), [["Ref.", null], ["1. Source.", "footnote"], ["Second para of note.", "footnote"], ["After.", null]]);
});

test("bracketed numbers that are content stay; glued or closing ones are citations", () => {
	assert.deepEqual(texts("<p>Matrix [1, 2] is small. Also [3].</p>"), ["Matrix [1, 2] is small. Also."]);
	assert.deepEqual(texts("<p>A claim[3] here.</p>"), ["A claim here."]);
});

test("positionOf: a point between blocks or in skipped content gives the next real character", () => {
	const root = spine("<p>First para.</p><pre><code>x = 1</code></pre><p>Second para.</p>");
	const blocks = extract(root);
	assert.deepEqual(blocks.map((b) => b.text), ["First para.", "Second para."]);
	assert.deepEqual(positionOf(blocks, root, 1), { blockKey: "b1", char: 0 });
	assert.deepEqual(positionOf(blocks, textNode(root, "x = 1"), 2), { blockKey: "b1", char: 0 });
	const other = spine("<p>Elsewhere.</p>");
	assert.equal(positionOf(blocks, other, 0), null, "outside the spine item");
});

test("blocksFor: a text node split inside a middle block makes the cache stale", () => {
	const root = spine("<h2>Title</h2><p>Opening words here.</p><p>Last para.</p>");
	const first = blocksFor(root, 3, "en");
	// What Text.splitText(7) does (linkedom has no splitText).
	const node = textNode(root, "Opening");
	const tail = root.ownerDocument.createTextNode(" words here.");
	node.data = "Opening";
	(node.parentNode as Node).insertBefore(tail, node.nextSibling);
	const second = blocksFor(root, 3, "en");
	assert.notEqual(second, first);
	assert.equal(second[1].text, "Opening words here.");
});

/* ── Review 2 regressions ────────────────────────────────────────────────── */

test("TXT-1 chapter headings that link back to an in-file contents list are read", () => {
	const roman = extract(spine('<ul><li id="toc1"><a href="#ch1">I</a></li><li id="toc2"><a href="#ch2">II</a></li></ul>'
		+ '<section id="ch1"><h2><a href="#toc1">I</a></h2><p>It was the best of times.</p><p>Second paragraph of chapter one.</p></section>'
		+ '<section id="ch2"><h2><a href="#toc2">II</a></h2><p>Chapter two text here.</p></section>'));
	assert.deepEqual(roman.map((b) => [b.text, b.skipped]), [
		["I", null], ["II", null], ["I", null], ["It was the best of times.", null],
		["Second paragraph of chapter one.", null], ["II", null], ["Chapter two text here.", null]]);
	const numbered = extract(spine('<p id="t1"><a href="#c1">1.</a> Beginnings</p><div id="c1"><h3><a href="#t1">1.</a> Beginnings</h3><p>The body of the chapter.</p></div>'));
	assert.deepEqual(numbered.map((b) => b.skipped), [null, null, null]);
	// A real backlinked note is still skipped.
	const note = extract(spine('<p>Ref<a id="r1" href="#f1">1</a>.</p><div id="f1"><p><a href="#r1">1.</a> Source.</p><p>More.</p></div>'));
	assert.deepEqual(note.map((b) => b.skipped), [null, "footnote", "footnote"]);
});

test("TXT-2 a chapter whose paragraphs open with short cross-file links is not a notes file", () => {
	const one = extract(spine('<h1>Chapter 2</h1><p><a href="ch1.xhtml#x">In</a> the previous chapter we saw much. This continues.</p>'));
	assert.deepEqual(one.map((b) => b.skipped), [null, null]);
	let verses = "<h2>Genesis 1</h2>";
	for (let i = 1; i <= 5; i++) verses += `<p><a href="index.xhtml#gen1-${i}">${i}</a> In the beginning verse ${i}.</p>`;
	assert.ok(extract(spine(verses)).every((b) => b.skipped === null));
	// A real notes file: each note carries the id its reference points to.
	let notes = "<h1>Notes</h1>";
	for (let i = 1; i <= 4; i++) notes += `<p id="n${i}"><a href="ch1.xhtml#r${i}">${i}</a> Note ${i}.</p>`;
	assert.ok(extract(spine(notes)).every((b) => b.skipped === "footnote"));
	// Calibre style: the id sits on the lead link; a wrapper div carries it.
	let calibre = "<h1>Notes</h1>";
	for (let i = 1; i <= 3; i++) calibre += `<div id="w${i}"><p><a href="ch1.xhtml#r${i}">[${i}]</a> Note ${i}.</p></div>`;
	assert.ok(extract(spine(calibre)).every((b) => b.skipped === "footnote"));
});

test("TXT-3 a part title with its own footnote keeps its title", () => {
	const blocks = extract(spine('<h1>Part One<a href="#fn1" id="r1" role="doc-noteref">*</a></h1>'
		+ '<aside role="doc-footnote" id="fn1"><p><a href="#r1" role="doc-backlink">*</a> First published in 1920.</p></aside>'));
	assert.deepEqual(blocks.map((b) => [b.text, b.skipped]), [["Part One", null], ["First published in 1920.", "footnote"]]);
});

test("TXT-5 a note link glued to a number is a mark, not part of the number", () => {
	const blocks = extract(spine('<p>In 1850<a href="#n3" id="r3">3</a> the town grew.</p><p id="n3"><a href="#r3">3</a> Census.</p>'));
	assert.equal(blocks[0].text, "In 1850 the town grew.");
});

test("TXT-6 an inline footnote does not split its sentence", () => {
	const root = spine('<p>Text before<span data-tmr-epub-type="footnote">the note</span> and after.</p><p>Next.</p>');
	const blocks = extract(root);
	assert.deepEqual(blocks.map((b) => [b.text, b.skipped]), [["Text before and after.", null], ["the note", "footnote"], ["Next.", null]]);
	// Points still map in document order: in the note, and in the text after it.
	assert.deepEqual(positionOf(blocks, textNode(root, " and after."), 3), { blockKey: "b0", char: 14 });
	assert.deepEqual(positionOf(blocks, textNode(root, "the note"), 2), { blockKey: "b1", char: 2 });
	assert.deepEqual(positionOf(blocks, textNode(root, "Next."), 1), { blockKey: "b2", char: 1 });
});

test("F2-RDR-1 EPUB 2 notes files with the id beside or around the lead link are skipped", () => {
	const notes = (note: (i: number) => string, n = 5) => {
		let html = "<h2>Notes</h2>";
		for (let i = 1; i <= n; i++) html += note(i);
		return extract(spine(html));
	};
	const cases: Record<string, BlockDom[]> = {
		"empty anchor": notes((i) => `<p><a id="n${i}"></a><a href="ch1.xhtml#r${i}">${i}.</a> Note text ${i}.</p>`),
		"id on sup": notes((i) => `<p><sup id="n${i}"><a href="ch1.xhtml#r${i}">${i}</a></sup> Note text ${i}.</p>`),
		"id on span": notes((i) => `<p><span id="n${i}"><a href="ch1.xhtml#r${i}">${i}</a></span> Note text ${i}.</p>`),
		"two notes": notes((i) => `<p id="n${i}"><a href="ch1.xhtml#r${i}">${i}.</a> Note text ${i}.</p>`, 2),
	};
	for (const [name, blocks] of Object.entries(cases)) {
		assert.ok(blocks.length > 1 && blocks.every((b) => b.skipped === "footnote"), name);
	}
	// Still read: a short file of cross-file marks with no id anywhere.
	assert.ok(notes((i) => `<p><a href="index.xhtml#gen1-${i}">${i}</a> In the beginning verse ${i}.</p>`, 2)
		.every((b) => b.skipped === null));
});

test("RC1-LOGIC-1 verse anchors and short chapters with ids are still read", () => {
	const chapter = (title: string, verse: (i: number) => string, n = 5) => {
		let html = `<h2>${title}</h2>`;
		for (let i = 1; i <= n; i++) html += verse(i);
		return extract(spine(html));
	};
	const cases: Record<string, BlockDom[]> = {
		"verse anchor": chapter("Genesis 1", (i) => `<p><a id="v1_${i}"></a><a href="index.xhtml#gen1-${i}">${i}</a> In the beginning verse ${i}.</p>`),
		"verse span": chapter("Genesis 1", (i) => `<p><span class="verse" id="v1_${i}"><a href="index.xhtml#gen1">${i}</a></span> In the beginning verse ${i}.</p>`),
		"short psalm": chapter("Psalm 117", (i) => `<p id="v${i}"><a href="index.xhtml#ps117">${i}</a> Praise the LORD, verse ${i}.</p>`, 2),
		"one paragraph": extract(spine('<p id="p1"><a href="ch3.xhtml#x">1.</a> Continued from the last chapter we go on.</p>')),
	};
	for (const [name, blocks] of Object.entries(cases)) {
		assert.ok(blocks.length > 0 && blocks.every((b) => b.skipped === null), name);
	}
});

test("C1-LOGIC-3 a preface that ends with its own loose-layout notes is still read", () => {
	const layouts: Record<string, (i: number) => string> = {
		"empty anchor": (i) => `<p><a id="n${i}"></a><a href="pre.xhtml#r${i}">${i}.</a> Note text ${i}.</p>`,
		"id on sup": (i) => `<p><sup id="n${i}"><a href="pre.xhtml#r${i}">${i}</a></sup> Note text ${i}.</p>`,
		"id on span": (i) => `<p><span id="n${i}"><a href="pre.xhtml#r${i}">${i}</a></span> Note text ${i}.</p>`,
	};
	for (const [name, note] of Object.entries(layouts)) {
		for (const [body, n] of [["<p>This book began as a lecture given in Paris many years ago.</p>", 5],
			["<p>One.</p><p>Two two.</p><p>Three three.</p>", 12]] as const) {
			let html = `<h2>Preface</h2>${body}<h3>Notes</h3>`;
			for (let i = 1; i <= n; i++) html += note(i);
			const blocks = extract(spine(html));
			assert.ok(blocks.filter((b) => !/^(Notes|\d+\.? Note text)/.test(b.text)).every((b) => b.skipped === null),
				`${name}, ${n} notes: ${blocks.map((b) => `${b.skipped ? "S" : "r"}:${b.text.slice(0, 12)}`).join(" | ")}`);
		}
		// Still skipped whole: a notes file under a notes title, with chapter subheadings.
		let notesFile = "<h2>Notes to Chapter 3</h2><h3>Chapter 3</h3>";
		for (let i = 1; i <= 5; i++) notesFile += note(i);
		assert.ok(extract(spine(notesFile)).every((b) => b.skipped === "footnote"), `${name}: notes file`);
	}
});

/* ── Z-POS-2: rangeOf finds the end run by walking forward ───────────────── */

/** A made-up block over fake text nodes: every node holds its run's text at nodeStart, and is in the block. */
interface ZRange { sn: unknown; so: number; en: unknown; eo: number }
function zBlock(text: string, runs: BlockDom["runs"]): BlockDom {
	const doc = {
		createRange: () => {
			const r = { sn: null as unknown, so: 0, en: null as unknown, eo: 0,
				setStart(n: unknown, o: number) { r.sn = n; r.so = o; },
				setEnd(n: unknown, o: number) { r.en = n; r.eo = o; } };
			return r;
		},
	};
	const el = { ownerDocument: doc, contains: () => true };
	return { key: "b0", spine: 0, text, runs, el } as unknown as BlockDom;
}

/** The rangeOf of 80a533b for ASCII text (no grapheme snapping), kept as the reference. */
function oldRangeOf(block: BlockDom, start: number, end: number): ZRange | null {
	const len = block.text.length;
	let s = Math.max(0, Math.min(start, len));
	let e = Math.max(0, Math.min(end, len));
	if (e <= s) return null;
	let sn: unknown = null;
	let so = 0;
	for (const run of block.runs) {
		if (run.end <= s || !run.node) continue;
		s = Math.max(s, run.start);
		if (s >= e) return null;
		sn = run.node;
		so = run.nodeStart + (s - run.start);
		break;
	}
	if (!sn) return null;
	let en: unknown = null;
	let eo = 0;
	for (let i = block.runs.length - 1; i >= 0; i--) {
		const run = block.runs[i];
		if (run.start >= e || !run.node) continue;
		e = Math.min(e, run.end);
		en = run.node;
		eo = run.nodeStart + (e - run.start);
		break;
	}
	if (!en || e <= s) return null;
	return { sn, so, en, eo };
}

function zPlain(range: Range | null): ZRange | null {
	if (!range) return null;
	const r = range as unknown as ZRange;
	return { sn: r.sn, so: r.so, en: r.en, eo: r.eo };
}

test("Z-POS-2 rangeOf gives the same start and end as the old rangeOf on random run lists", () => {
	let seed = 777;
	const rand = (n: number): number => {
		seed = (seed * 1103515245 + 12345) % 2147483648;
		return seed % n;
	};
	let compared = 0;
	for (let world = 0; world < 300; world++) {
		const runs: BlockDom["runs"] = [];
		let at = 0;
		const count = 1 + rand(12);
		for (let i = 0; i < count; i++) {
			// Empty runs, runs of one character and longer ones; some synthetic (no node).
			const len = [0, 1, 1, 2, 3, 5, 9][rand(7)];
			const synthetic = rand(3) === 0;
			const nodeStart = rand(4);
			const node = synthetic ? null : ({ data: "x".repeat(nodeStart + len + 2) } as unknown as Text);
			runs.push({ node, nodeStart: node ? nodeStart : 0, start: at, end: at + len });
			at += len;
		}
		const block = zBlock("a".repeat(at), runs);
		for (let s = 0; s <= at + 1; s++) {
			for (let e = 0; e <= at + 1; e++) {
				assert.deepEqual(zPlain(rangeOf(block, s, e)), oldRangeOf(block, s, e), `world ${world} [${s}, ${e})`);
				compared++;
			}
		}
	}
	assert.ok(compared > 10000, `compared ${compared}`);
});

test("Z-POS-2 a short range from every sentence of a paragraph with an inline word in each reads the runs in a straight line", () => {
	const reads = (n: number): number => {
		// Sentence i is "Aaaa " in the outer text node, "em" in its own node, then " bbbb cccc. ": 3n runs.
		const outer = { data: "y".repeat(25 * n) } as unknown as Text;
		const runs: BlockDom["runs"] = [];
		const starts: number[] = [];
		let at = 0;
		for (let i = 0; i < n; i++) {
			starts.push(at);
			runs.push({ node: outer, nodeStart: at, start: at, end: at + 5 });
			runs.push({ node: { data: "em" } as unknown as Text, nodeStart: 0, start: at + 5, end: at + 7 });
			runs.push({ node: outer, nodeStart: at + 7, start: at + 7, end: at + 19 });
			at += 19;
		}
		let count = 0;
		const counted = new Proxy(runs, {
			get(target, prop, receiver) {
				if (typeof prop === "string" && /^[0-9]+$/.test(prop)) count++;
				return Reflect.get(target, prop, receiver) as unknown;
			},
		});
		const block = zBlock("Aaaa em bbbb cccc. ".repeat(n).slice(0, at), counted);
		for (const st of starts) assert.ok(rangeOf(block, st, st + 64), `range at ${st}`);
		return count;
	};
	const [a, b, c] = [1000, 2000, 4000].map(reads);
	// The rangeOf of 80a533b read about 2i runs for the start of sentence i, and the walk from the back passes
	// every run after the probe: about 3n reads a call, so 4 times the reads for each doubling.
	assert.ok(b / a < 2.3 && c / b < 2.3, `reads: ${a}, ${b}, ${c}`);
	assert.ok(c < 40 * 4000, `reads for 4,000 sentences: ${c}`);
});
