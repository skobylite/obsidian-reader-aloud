import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	alignWordTimes, buildChunks, chunkToPos, estimateWordTimes, fingerprint, normaliseLang, posToChunk,
	primaryLang, sentenceSpan, sentenceStarts, skipTarget, wordSpan,
} from "../tts/text";
import type { BlockInfo, ChunkPolicy, ServerWord, SpeechChunk, WordTime } from "../tts/types";

const SYSTEM: ChunkPolicy = { maxChars: 400, mergeUpTo: 0 };
const SERVER: ChunkPolicy = { maxChars: 1000, mergeUpTo: 700 };

function block(n: number, text: string, extra: Partial<BlockInfo> = {}): BlockInfo {
	return { spine: 3, key: "b" + n, text, lang: "en", heading: false, verse: false, skipped: null, ...extra };
}

function parts(text: string, lang: string): string[] {
	const s = sentenceStarts(text, lang);
	return s.map((x, i) => text.slice(x, i + 1 < s.length ? s[i + 1] : text.length).trim());
}

/** The contracts every chunk must keep. */
function checkChunks(chunks: SpeechChunk[], blocks: readonly BlockInfo[], policy: ChunkPolicy): void {
	const byKey = new Map(blocks.map((b) => [b.key, b]));
	for (const c of chunks) {
		assert.ok(c.text.length > 0, "chunk text is not empty");
		assert.ok(c.text.length <= policy.maxChars, `chunk within maxChars: ${c.text.length}`);
		assert.equal(c.text, c.text.replace(/\s+$/, ""), "no trailing whitespace");
		assert.equal(c.sentenceStarts[0], 0);
		for (let i = 1; i < c.sentenceStarts.length; i++) assert.ok(c.sentenceStarts[i] > c.sentenceStarts[i - 1]);
		for (const s of c.sentenceStarts) assert.ok(!/\s/.test(c.text.charAt(s)), "sentence start is not whitespace");
		assert.ok(c.pieces.length > 0);
		const first = byKey.get(c.pieces[0].blockKey);
		assert.ok(first);
		assert.equal(c.id, `${c.spine}:${c.pieces[0].blockKey}:${c.pieces[0].blockStart}:${c.text.length}`);
		assert.equal(c.lang, first.lang);
		assert.equal(c.heading, first.heading);
		assert.equal(c.spine, first.spine);
		let prevEnd = 0;
		for (let i = 0; i < c.pieces.length; i++) {
			const p = c.pieces[i];
			const b = byKey.get(p.blockKey);
			assert.ok(b, "piece block exists");
			assert.equal(c.text.slice(p.start, p.end), b.text.slice(p.blockStart, p.blockStart + (p.end - p.start)), "piece invariant");
			if (i === 0) assert.equal(p.start, 0);
			else {
				assert.equal(p.start, prevEnd + 1, "one synthetic join character");
				assert.equal(c.text.charAt(prevEnd), "\n");
			}
			prevEnd = p.end;
		}
		assert.equal(prevEnd, c.text.length, "last piece ends the text");
	}
}

describe("language tags", () => {
	const cases: Array<[string | null | undefined, string]> = [
		["en", "en"], [" en_gb ", "en-GB"], ["EN-us", "en-US"], ["zh-hant-tw", "zh-Hant-TW"], ["sr_latn", "sr-Latn"],
		["es-419", "es-419"], ["de-CH-1996", "de-CH-1996"], ["sl-rozaj-biske", "sl-rozaj-biske"], ["haw", "haw"],
		["", "und"], [null, "und"], [undefined, "und"], ["   ", "und"], ["und", "und"], ["zxx", "und"], ["MUL", "und"],
		["mis", "und"], ["en-", "und"], ["e", "und"], ["english!", "und"], ["x-private", "und"], ["123", "und"],
		["en-US-u-ca-gregory", "en-US"], ["de-x-private", "de"], ["zh-Hant-t-en", "zh-Hant"], ["en--US", "und"],
		// TXT-7: ISO 639-2 codes from older EPUB 2 files become their two-letter code.
		["eng", "en"], ["fre-CA", "fr-CA"], ["GER", "de"],
	];
	for (const [input, want] of cases) {
		test(`normaliseLang(${JSON.stringify(input)}) = ${want}`, () => assert.equal(normaliseLang(input), want));
	}
	test("primaryLang", () => {
		assert.equal(primaryLang("en-GB"), "en");
		assert.equal(primaryLang("und"), "und");
		assert.equal(primaryLang("zh-Hant-TW"), "zh");
		assert.equal(primaryLang("fr"), "fr");
	});
});

describe("fingerprint", () => {
	test("FNV-1a 32-bit in base 36 with the length", () => {
		assert.equal(fingerprint(""), (0x811c9dc5).toString(36) + ":0");
		assert.equal(fingerprint("a"), (0xe40c292c).toString(36) + ":1");
		assert.equal(fingerprint("foobar"), (0xbf9cf968).toString(36) + ":6");
	});
	test("stable and sensitive", () => {
		assert.equal(fingerprint("Hello world."), fingerprint("Hello world."));
		assert.notEqual(fingerprint("Hello world."), fingerprint("Hello world!"));
		assert.match(fingerprint("é漢😀"), /^[0-9a-z]+:4$/);
	});
});

describe("sentences", () => {
	const cases: Array<[string, string, string[]]> = [
		["en", "Dr. Smith arrived. He sat down.", ["Dr. Smith arrived.", "He sat down."]],
		["en", "Mr. and Mrs. Dursley lived here. Yes.", ["Mr. and Mrs. Dursley lived here.", "Yes."]],
		["en", "Mrs. Hudson knocked. Mr. Holmes answered.", ["Mrs. Hudson knocked.", "Mr. Holmes answered."]],
		["en", "They live on St. James St. in town. Next.", ["They live on St. James St. in town.", "Next."]],
		["en", "Use e.g. this, i.e. that, etc. and more. Done.", ["Use e.g. this, i.e. that, etc. and more.", "Done."]],
		["en", "J. R. R. Tolkien wrote it. Then he rested.", ["J. R. R. Tolkien wrote it.", "Then he rested."]],
		["en", "The U.S. Army came. Then it left.", ["The U.S. Army came.", "Then it left."]],
		["en", "It costs 3.14 dollars. Cheap.", ["It costs 3.14 dollars.", "Cheap."]],
		["en", "Wait... what? Fine.", ["Wait... what?", "Fine."]],
		["en", "He said “Stop.” Then he left.", ["He said “Stop.”", "Then he left."]],
		["en", "He left.\" Then she came.", ["He left.\"", "Then she came."]],
		["en", "He said (quietly.) Then left.", ["He said (quietly.)", "Then left."]],
		["en", "He was right (see p. 5). Next.", ["He was right (see p. 5).", "Next."]],
		["en", "See p. 5. Ok.", ["See p. 5.", "Ok."]],
		["en", "He died in 1850.[3] Next one.", ["He died in 1850.[3]", "Next one."]],
		["en", "It was late. and then it rained.", ["It was late. and then it rained."]],
		["en", "\"Why?\" she asked. Then.", ["\"Why?\" she asked.", "Then."]],
		["en", "“Is it?” he asked. “Yes.” She nodded.", ["“Is it?” he asked.", "“Yes.”", "She nodded."]],
		["en", "Line one\nline two. Roses are red,\nViolets are blue", ["Line one\nline two.", "Roses are red,", "Violets are blue"]],
		["fr", "« Bonjour ! » dit-il. Puis il partit.", ["« Bonjour ! » dit-il.", "Puis il partit."]],
		["fr", "« Bonjour ! » dit-il. Puis.", ["« Bonjour ! » dit-il.", "Puis."]],
		["fr", "M. Dupont arrive. Bien.", ["M. Dupont arrive.", "Bien."]],
		["fr", "Mme Martin et M. Durand parlent. Oui.", ["Mme Martin et M. Durand parlent.", "Oui."]],
		["de", "Dr. Müller kam am 3. Oktober. Gut.", ["Dr. Müller kam am 3. Oktober.", "Gut."]],
		["de", "Wir treffen uns am 3. Mai. Gut.", ["Wir treffen uns am 3. Mai.", "Gut."]],
		["de", "Das ist z. B. gut. Ja.", ["Das ist z. B. gut.", "Ja."]],
		["es", "¿Qué tal? Bien. El Sr. García llegó.", ["¿Qué tal?", "Bien.", "El Sr. García llegó."]],
		["es", "¡Hola! La Dra. Ruiz habló. Fin.", ["¡Hola!", "La Dra. Ruiz habló.", "Fin."]],
		["zh", "你好。今天天气很好！我们走吧？", ["你好。", "今天天气很好！", "我们走吧？"]],
		["ja", "こんにちは。元気ですか？はい。", ["こんにちは。", "元気ですか？", "はい。"]],
	];
	for (const [lang, text, want] of cases) {
		test(`${lang}: ${JSON.stringify(text)}`, () => assert.deepEqual(parts(text, lang), want));
	}

	test("English rules do not run on French text", () => {
		// "Mrs" is an English abbreviation only; in French it ends a sentence like any word.
		assert.deepEqual(parts("Il a vu Mrs. Elle est partie.", "fr"), ["Il a vu Mrs.", "Elle est partie."]);
		// German ordinals are not merged in English.
		assert.deepEqual(parts("We met in 1990. Then we left.", "en"), ["We met in 1990.", "Then we left."]);
	});

	test("verse keeps line breaks even before a lowercase line", () => {
		const verse = [block(0, "the rain falls\nand the wind blows\nSoftly", { verse: true })];
		const chunks = buildChunks(verse, SYSTEM);
		assert.deepEqual(chunks.map((c) => c.text), ["the rain falls", "and the wind blows", "Softly"]);
		// The same text in prose rejoins the lowercase line.
		const prose = buildChunks([block(0, "the rain falls\nand the wind blows\nSoftly")], SYSTEM);
		assert.deepEqual(prose.map((c) => c.text), ["the rain falls\nand the wind blows", "Softly"]);
	});

	test("starts are ascending, start at 0 and never point at whitespace", () => {
		const texts = ["One. Two.  Three!   Four?", "« A ! »   b.  C.", "x", "A.\n\nB.", "  "];
		for (const t of texts) {
			const s = sentenceStarts(t, "en");
			assert.equal(s[0], 0);
			for (let i = 1; i < s.length; i++) {
				assert.ok(s[i] > s[i - 1]);
				assert.ok(!/\s/.test(t.charAt(s[i])));
			}
		}
		assert.deepEqual(sentenceStarts("", "en"), []);
	});

	test("results are stable across calls (cache)", () => {
		const a = sentenceStarts("One. Two. Three.", "en");
		const b = sentenceStarts("One. Two. Three.", "en");
		assert.deepEqual(a, b);
		assert.deepEqual(a, [0, 5, 10]);
	});

	test("languages without spaces and bad tags do not crash", () => {
		const thai = "สวัสดีครับวันนี้อากาศดีมากเราไปเที่ยวกันเถอะ";
		assert.deepEqual(sentenceStarts(thai, "th"), [0]);
		assert.deepEqual(sentenceStarts("Hi. There.", "en_US"), [0, 4]);
		assert.deepEqual(sentenceStarts("Hi. There.", "und"), [0, 4]);
		assert.deepEqual(sentenceStarts("Hi. There.", "not a tag"), [0, 4]);
	});

	test("regex fallback when Intl.Segmenter is missing", () => {
		const saved = Intl.Segmenter;
		Object.defineProperty(Intl, "Segmenter", { value: undefined, configurable: true, writable: true });
		try {
			// A language tag no other test uses, so no segmenter is cached for it.
			assert.deepEqual(parts("One thing. Two things! Three? 你好。再见。", "eo"), ["One thing.", "Two things!", "Three?", "你好。", "再见。"]);
			assert.deepEqual(parts("Dr. Who came. Yes.", "eo-x-a"), ["Dr.", "Who came.", "Yes."]);
			assert.deepEqual(parts("It was late. and then.", "eo-x-b"), ["It was late. and then."]);
			const w = wordSpan("Hello, world", 5, "eo-x-c");
			assert.deepEqual(w, { start: 7, end: 12 });
		} finally {
			Object.defineProperty(Intl, "Segmenter", { value: saved, configurable: true, writable: true });
		}
	});
});

describe("long sentences", () => {
	test("split at clause punctuation first, every part within maxChars", () => {
		const text = "This sentence is long, and it has several clauses; each one is short enough: so it can split, nicely.";
		const blocks = [block(0, text)];
		const policy = { maxChars: 40, mergeUpTo: 0 };
		const chunks = buildChunks(blocks, policy);
		checkChunks(chunks, blocks, policy);
		assert.ok(chunks.length >= 3);
		for (const c of chunks.slice(0, -1)) assert.match(c.text, /[,;:]$/);
		assert.equal(chunks.map((c) => c.text).join(" "), text);
	});

	test("a line break is preferred", () => {
		const text = "first line, with a comma\nsecond line, with another comma";
		const blocks = [block(0, text)];
		const policy = { maxChars: 40, mergeUpTo: 0 };
		const chunks = buildChunks(blocks, policy);
		checkChunks(chunks, blocks, policy);
		assert.equal(chunks[0].text, "first line, with a comma");
	});

	test("spaces when there is no punctuation", () => {
		const text = "word ".repeat(30).trim() + ".";
		const blocks = [block(0, text)];
		const policy = { maxChars: 32, mergeUpTo: 0 };
		const chunks = buildChunks(blocks, policy);
		checkChunks(chunks, blocks, policy);
		for (const c of chunks) assert.ok(!/^\s|\s$/.test(c.text) && !/wor$|^ord/.test(c.text));
	});

	test("Chinese with one full stop splits at a comma or word boundary", () => {
		const clause = "我们今天一起去公园散步然后回家吃饭";
		let text = "";
		while (text.length < 680) text += clause + "，";
		text += "结束。";
		const blocks = [block(0, text, { lang: "zh" })];
		const policy = { maxChars: 500, mergeUpTo: 0 };
		const chunks = buildChunks(blocks, policy);
		checkChunks(chunks, blocks, policy);
		assert.equal(chunks.length, 2);
		assert.match(chunks[0].text, /，$/);
	});

	test("Thai without spaces splits at word boundaries", () => {
		const text = "สวัสดีครับวันนี้อากาศดีมาก".repeat(20);
		const blocks = [block(0, text, { lang: "th" })];
		const policy = { maxChars: 60, mergeUpTo: 0 };
		const chunks = buildChunks(blocks, policy);
		checkChunks(chunks, blocks, policy);
		assert.ok(chunks.length >= text.length / 60);
	});

	test("never cuts inside a grapheme", () => {
		// One long word of letters with combining accents: only grapheme cuts are possible.
		const text = "e\u0301".repeat(20);
		const blocks = [block(0, text, { lang: "fr" })];
		const policy = { maxChars: 7, mergeUpTo: 0 };
		const chunks = buildChunks(blocks, policy);
		checkChunks(chunks, blocks, policy);
		assert.ok(chunks.length >= 6);
		for (const c of chunks) assert.equal(c.text.length % 2, 0, `whole graphemes: ${c.text.length}`);
		// Emoji between letters: cuts fall between whole emoji.
		const family = "👨‍👩‍👧";
		const mixed = ("ab" + family).repeat(6);
		const mb = [block(0, mixed, { lang: "en" })];
		const mp = { maxChars: 12, mergeUpTo: 0 };
		const mc = buildChunks(mb, mp);
		checkChunks(mc, mb, mp);
		for (const c of mc) assert.equal(c.text.split(family).join("").replace(/ab/g, ""), "", JSON.stringify(c.text));
	});

	test("parts merge again under a merging policy, still within maxChars", () => {
		const text = "alpha beta, gamma delta, epsilon zeta, eta theta, iota kappa, lambda mu.";
		const blocks = [block(0, text)];
		const policy = { maxChars: 30, mergeUpTo: 30 };
		const chunks = buildChunks(blocks, policy);
		checkChunks(chunks, blocks, policy);
		const wide = { maxChars: 30, mergeUpTo: 700 };
		const again = buildChunks([block(0, text + " Hi.")], wide);
		checkChunks(again, [block(0, text + " Hi.")], wide);
		assert.ok(again[again.length - 1].text.endsWith("Hi."));
		assert.ok(again.some((c) => c.sentenceStarts.length > 1), "a short sentence joins the last part");
	});
});

describe("buildChunks", () => {
	const book: BlockInfo[] = [
		block(0, "Chapter One", { heading: true }),
		block(1, "It was a dark night. The rain fell. A dog barked."),
		block(2, "* * *"),
		block(3, "She woke. It was late."),
		block(4, "A note about the rain.", { skipped: "footnote" }),
		block(5, "Bonjour. Ça va ?", { lang: "fr" }),
		block(6, "Roses are red,\nViolets are blue", { verse: true }),
		block(7, "The end. Really."),
	];

	test("single-sentence policy", () => {
		const chunks = buildChunks(book, SYSTEM, { skipFootnotes: true });
		checkChunks(chunks, book, SYSTEM);
		assert.deepEqual(chunks.map((c) => c.text), [
			"Chapter One", "It was a dark night.", "The rain fell.", "A dog barked.", "She woke.", "It was late.",
			"Bonjour.", "Ça va ?", "Roses are red,", "Violets are blue", "The end.", "Really.",
		]);
		for (const c of chunks) assert.deepEqual(c.sentenceStarts, [0]);
		assert.equal(chunks[0].heading, true);
		assert.equal(chunks[6].lang, "fr");
		assert.equal(chunks[1].id, "3:b1:0:20");
		assert.equal(chunks[2].id, "3:b1:21:14");
	});

	test("merging policy: headings alone, language boundaries; verse merges like prose", () => {
		const chunks = buildChunks(book, SERVER, { skipFootnotes: true });
		checkChunks(chunks, book, SERVER);
		assert.deepEqual(chunks.map((c) => c.text), [
			"Chapter One",
			"It was a dark night. The rain fell. A dog barked.\nShe woke. It was late.",
			"Bonjour. Ça va ?",
			"Roses are red,\nViolets are blue\nThe end. Really.",
		]);
		const body = chunks[1];
		assert.deepEqual(body.sentenceStarts, [0, 21, 36, 50, 60]);
		assert.equal(body.pieces.length, 2);
		assert.deepEqual(body.pieces[1], { blockKey: "b3", blockStart: 0, start: 50, end: 72 });
		assert.equal(chunks[3].pieces.length, 2, "the verse block is one piece, the next block another");
		assert.equal(chunks[3].pieces[0].end, 31);
		assert.deepEqual(chunks[3].sentenceStarts, [0, 15, 32, 41]);
	});

	test("merging stops at mergeUpTo", () => {
		const blocks = [block(0, "One two three. Four five six. Seven eight nine.")];
		const policy = { maxChars: 400, mergeUpTo: 30 };
		const chunks = buildChunks(blocks, policy);
		checkChunks(chunks, blocks, policy);
		assert.deepEqual(chunks.map((c) => c.text), ["One two three. Four five six.", "Seven eight nine."]);
	});

	test("a heading never merges with body text, even its own sentences stay in the heading", () => {
		const blocks = [block(0, "Intro text."), block(1, "Part Two. The Return", { heading: true }), block(2, "Body.")];
		const chunks = buildChunks(blocks, SERVER);
		checkChunks(chunks, blocks, SERVER);
		assert.deepEqual(chunks.map((c) => c.text), ["Intro text.", "Part Two. The Return", "Body."]);
		assert.deepEqual(chunks.map((c) => c.heading), [false, true, false]);
	});

	test("region changes merge, language changes do not", () => {
		const blocks = [block(0, "Colour.", { lang: "en-GB" }), block(1, "Color.", { lang: "en-US" }), block(2, "Farbe.", { lang: "de" })];
		const chunks = buildChunks(blocks, SERVER);
		assert.deepEqual(chunks.map((c) => c.text), ["Colour.\nColor.", "Farbe."]);
		assert.equal(chunks[0].lang, "en-GB");
	});

	test("skipFootnotes off speaks footnotes", () => {
		const chunks = buildChunks(book, SYSTEM, { skipFootnotes: false });
		checkChunks(chunks, book, SYSTEM);
		assert.ok(chunks.some((c) => c.text === "A note about the rain."));
		const none = buildChunks(book, SYSTEM);
		assert.ok(none.some((c) => c.text === "A note about the rain."), "default is to speak");
		const on = buildChunks(book, SYSTEM, { skipFootnotes: true });
		assert.ok(!on.some((c) => c.pieces.some((p) => p.blockKey === "b4")));
	});

	test("unspeakable blocks and sentences are dropped", () => {
		const blocks = [block(0, "* * *"), block(1, "…"), block(2, "Hello. !!! World.")];
		const chunks = buildChunks(blocks, SERVER);
		checkChunks(chunks, blocks, SERVER);
		assert.equal(chunks.length, 1);
		assert.equal(chunks[0].text, "Hello. !!! World.".slice(0, 17));
		const single = buildChunks([block(0, "One.\n***\nTwo.")], SYSTEM);
		assert.deepEqual(single.map((c) => c.text), ["One.", "Two."]);
	});

	test("a dropped sentence inside a block splits the piece", () => {
		const blocks = [block(0, "One.\n***\nTwo.")];
		const chunks = buildChunks(blocks, SERVER);
		checkChunks(chunks, blocks, SERVER);
		assert.equal(chunks.length, 1);
		assert.equal(chunks[0].text, "One.\n\nTwo.");
		assert.deepEqual(chunks[0].pieces[1], { blockKey: "b0", blockStart: 9, start: 6, end: 10 });
		assert.equal(chunks[0].pieces.length, 2);
	});

	test("opts.from forces a single-sentence chunk", () => {
		const blocks = [block(0, "One. Two. Three. Four."), block(1, "Five. Six.")];
		const chunks = buildChunks(blocks, SERVER, { from: { blockKey: "b0", char: 11 } });
		checkChunks(chunks, blocks, SERVER);
		assert.deepEqual(chunks.map((c) => c.text), ["One. Two.", "Three.", "Four.\nFive. Six."]);
		assert.equal(chunks[1].id, "3:b0:10:6");
		// The start of the sentence works too.
		const at = buildChunks(blocks, SERVER, { from: { blockKey: "b0", char: 10 } });
		assert.deepEqual(at.map((c) => c.text), ["One. Two.", "Three.", "Four.\nFive. Six."]);
		// A position in the trailing space of a sentence belongs to that sentence.
		const space = buildChunks(blocks, SERVER, { from: { blockKey: "b0", char: 9 } });
		assert.deepEqual(space.map((c) => c.text), ["One.", "Two.", "Three. Four.\nFive. Six."]);
		// First sentence of the second block.
		const second = buildChunks(blocks, SERVER, { from: { blockKey: "b1", char: 0 } });
		assert.deepEqual(second.map((c) => c.text), ["One. Two. Three. Four.", "Five.", "Six."]);
	});

	test("opts.from with an unknown or skipped block is ignored", () => {
		const blocks = [block(0, "One. Two."), block(1, "Note.", { skipped: "footnote" }), block(2, "Three.")];
		const plain = buildChunks(blocks, SERVER, { skipFootnotes: true });
		assert.deepEqual(buildChunks(blocks, SERVER, { skipFootnotes: true, from: { blockKey: "b9", char: 0 } }), plain);
		assert.deepEqual(buildChunks(blocks, SERVER, { skipFootnotes: true, from: { blockKey: "b1", char: 0 } }), plain);
		assert.deepEqual(plain.map((c) => c.text), ["One. Two.\nThree."]);
	});

	test("opts.from under the single-sentence policy changes nothing", () => {
		const blocks = [block(0, "One. Two. Three.")];
		assert.deepEqual(buildChunks(blocks, SYSTEM, { from: { blockKey: "b0", char: 6 } }), buildChunks(blocks, SYSTEM));
	});

	test("empty input", () => {
		assert.deepEqual(buildChunks([], SYSTEM), []);
	});
});

describe("position maps", () => {
	const blocks: BlockInfo[] = [
		block(0, "Chapter Two", { heading: true }),
		block(1, "The first paragraph has words. It has two sentences."),
		block(2, "Hidden note text.", { skipped: "footnote" }),
		block(3, "Second paragraph, short. Done."),
		block(4, "Bonjour tout le monde.", { lang: "fr" }),
	];

	for (const [name, policy] of [["single", SYSTEM], ["merged", SERVER]] as const) {
		test(`chunkToPos and posToChunk round trip for every word start (${name})`, () => {
			const chunks = buildChunks(blocks, policy, { skipFootnotes: true });
			checkChunks(chunks, blocks, policy);
			let count = 0;
			chunks.forEach((c, index) => {
				let at = 0;
				for (;;) {
					const w = wordSpan(c.text, at, c.lang);
					if (!w) break;
					const pos = chunkToPos(c, w.start);
					assert.equal(pos.spine, 3);
					const b = blocks.find((x) => x.key === pos.blockKey);
					assert.ok(b);
					assert.equal(b.text.slice(pos.char, pos.char + (w.end - w.start)), c.text.slice(w.start, w.end));
					assert.deepEqual(posToChunk(chunks, pos), { index, char: w.start });
					count++;
					at = w.end;
				}
			});
			assert.ok(count >= 19);
		});
	}

	test("chunkToPos clamps and maps the synthetic gap to the next piece", () => {
		const chunks = buildChunks(blocks, SERVER, { skipFootnotes: true });
		const body = chunks[1];
		assert.equal(body.pieces.length, 2);
		const gap = body.pieces[0].end;
		assert.equal(body.text.charAt(gap), "\n");
		assert.deepEqual(chunkToPos(body, gap), { spine: 3, blockKey: "b3", char: 0 });
		assert.deepEqual(chunkToPos(body, -5), { spine: 3, blockKey: "b1", char: 0 });
		assert.deepEqual(chunkToPos(body, body.text.length), { spine: 3, blockKey: "b3", char: blocks[3].text.length });
		assert.deepEqual(chunkToPos(body, 9999), { spine: 3, blockKey: "b3", char: blocks[3].text.length });
	});

	test("posToChunk for skipped, trimmed and outside positions", () => {
		const chunks = buildChunks(blocks, SYSTEM, { skipFootnotes: true });
		const second = chunks.findIndex((c) => c.pieces[0].blockKey === "b3");
		assert.deepEqual(posToChunk(chunks, { spine: 3, blockKey: "b2", char: 4 }), { index: second, char: 0 });
		// The space after "words." is trimmed from its chunk: it maps to the next sentence.
		const space = blocks[1].text.indexOf(" It has");
		const next = chunks.findIndex((c) => c.pieces[0].blockKey === "b1" && c.pieces[0].blockStart === space + 1);
		assert.deepEqual(posToChunk(chunks, { spine: 3, blockKey: "b1", char: space }), { index: next, char: 0 });
		assert.equal(posToChunk(chunks, { spine: 3, blockKey: "b9", char: 0 }), null);
		assert.equal(posToChunk(chunks, { spine: 3, blockKey: "b4", char: 999 }), null);
		assert.equal(posToChunk(chunks, { spine: 4, blockKey: "b1", char: 0 }), null);
		assert.equal(posToChunk([], { spine: 3, blockKey: "b1", char: 0 }), null);
		// Keys compare by number, not as strings ("b10" comes after "b9").
		const many = buildChunks([block(9, "Nine."), block(10, "Ten."), block(11, "Eleven.")], SYSTEM);
		assert.deepEqual(posToChunk(many, { spine: 3, blockKey: "b10", char: 99 }), { index: 2, char: 0 });
	});

	test("sentenceSpan", () => {
		const [chunk] = buildChunks([block(0, "One two. Three four.  Five."), block(1, "Six.")], SERVER);
		assert.deepEqual(chunk.sentenceStarts, [0, 9, 22, 28]);
		assert.deepEqual(sentenceSpan(chunk, 0), { start: 0, end: 8 });
		assert.deepEqual(sentenceSpan(chunk, 8), { start: 0, end: 8 });
		assert.deepEqual(sentenceSpan(chunk, 9), { start: 9, end: 20 });
		assert.deepEqual(sentenceSpan(chunk, 21), { start: 9, end: 20 });
		assert.deepEqual(sentenceSpan(chunk, 27), { start: 22, end: 27 }, "the join belongs to the sentence before");
		assert.deepEqual(sentenceSpan(chunk, 30), { start: 28, end: 32 });
		assert.deepEqual(sentenceSpan(chunk, 999), { start: 28, end: 32 });
		assert.deepEqual(sentenceSpan(chunk, -1), { start: 0, end: 8 });
	});

	test("wordSpan", () => {
		const t = "Hello, wide world. Don't stop!";
		assert.deepEqual(wordSpan(t, 0, "en"), { start: 0, end: 5 });
		assert.deepEqual(wordSpan(t, 3, "en"), { start: 0, end: 5 });
		assert.deepEqual(wordSpan(t, 5, "en"), { start: 7, end: 11 }, "punctuation: next word");
		assert.deepEqual(wordSpan(t, 6, "en"), { start: 7, end: 11 }, "space: next word");
		assert.deepEqual(wordSpan(t, 19, "en"), { start: 19, end: 24 }, "contraction is one word");
		assert.equal(wordSpan(t, 29, "en"), null);
		assert.equal(wordSpan(t, 100, "en"), null);
		assert.equal(wordSpan("", 0, "en"), null);
		assert.equal(wordSpan("... !!!", 0, "en"), null);
		const zh = "我们今天去公园。";
		const w = wordSpan(zh, 0, "zh");
		assert.ok(w && w.start === 0 && w.end >= 1 && w.end < zh.length);
	});
});

function checkTimes(times: WordTime[], text: string, lang: string, duration: number): void {
	const words: Array<{ start: number; end: number }> = [];
	for (let at = 0; ;) {
		const w = wordSpan(text, at, lang);
		if (!w) break;
		words.push(w);
		at = w.end;
	}
	assert.deepEqual(times.map((t) => [t.start, t.end]), words.map((w) => [w.start, w.end]), "one entry per word, in order");
	let prev = 0;
	for (const t of times) {
		assert.ok(t.t0 >= prev - 1e-9, "ascending");
		assert.ok(t.t1 >= t.t0);
		assert.ok(t.t0 >= 0 && t.t1 <= duration + 1e-9, "inside the clip");
		prev = t.t0;
	}
}

describe("word timing", () => {
	const text = "The quick brown fox, it jumps. Over the lazy dog!";

	test("estimateWordTimes is monotonic and inside the clip", () => {
		const times = estimateWordTimes(text, "en", 4);
		checkTimes(times, text, "en", 4);
		assert.equal(times.length, 10);
		assert.equal(times[0].t0, 0);
	});

	test("pauses after punctuation", () => {
		const times = estimateWordTimes("aa, bb cc. dd", "en", 10);
		const gapComma = times[1].t0 - times[0].t1;
		const gapSpace = times[2].t0 - times[1].t1;
		const gapStop = times[3].t0 - times[2].t1;
		assert.ok(gapSpace < 1e-9);
		assert.ok(gapComma > 0);
		assert.ok(gapStop > gapComma);
		const nl = estimateWordTimes("aa\nbb", "en", 10);
		assert.ok(nl[1].t0 - nl[0].t1 > 0);
	});

	test("estimateWordTimes edge cases", () => {
		assert.deepEqual(estimateWordTimes("", "en", 3), []);
		assert.deepEqual(estimateWordTimes("— !", "en", 3), []);
		for (const d of [0, -1, NaN, Infinity]) {
			const t = estimateWordTimes("one two", "en", d);
			assert.equal(t.length, 2);
			for (const w of t) assert.ok(w.t0 === 0 && w.t1 === 0);
		}
	});

	test("alignWordTimes with exact server words keeps their times", () => {
		const server: ServerWord[] = [];
		let t = 0;
		for (let at = 0; ;) {
			const w = wordSpan(text, at, "en");
			if (!w) break;
			server.push({ text: text.slice(w.start, w.end), start: t, end: t + 0.3 });
			t += 0.4;
			at = w.end;
		}
		const times = alignWordTimes(text, "en", server, 5);
		checkTimes(times, text, "en", 5);
		times.forEach((x, i) => {
			assert.ok(Math.abs(x.t0 - server[i].start) < 1e-9);
			assert.ok(Math.abs(x.t1 - server[i].end) < 1e-9);
		});
	});

	test("alignWordTimes with noisy server words", () => {
		const t2 = "Café owners met in 1850, and they argued. Then they left.";
		const server: ServerWord[] = [
			{ text: "cafe", start: 0, end: 0.4 },
			{ text: "OWNERS", start: 0.4, end: 0.8 },
			{ text: "met", start: 0.8, end: 1.0 },
			{ text: "in", start: 1.0, end: 1.1 },
			{ text: "eighteen", start: 1.1, end: 1.5 },
			{ text: "fifty,", start: 1.5, end: 1.9 },
			{ text: "and", start: 2.0, end: 2.1 },
			{ text: "um", start: 2.1, end: 2.2 },
			{ text: "they", start: 2.2, end: 2.4 },
			{ text: "argued.", start: 2.4, end: 2.9 },
			{ text: "Then", start: 3.2, end: 3.4 },
			{ text: "they", start: 3.4, end: 3.6 },
			{ text: "left.", start: 3.6, end: 4.0 },
		];
		const times = alignWordTimes(t2, "en", server, 4.2);
		checkTimes(times, t2, "en", 4.2);
		const at = (word: string) => times.find((x) => t2.slice(x.start, x.end) === word);
		assert.equal(at("Café")?.t0, 0);
		assert.equal(at("argued")?.t0, 2.4);
		assert.equal(at("left")?.t1, 4.0);
		const year = at("1850");
		assert.ok(year && year.t0 >= 1.0 && year.t1 <= 2.0, "unmatched word sits between its neighbours");
	});

	test("alignWordTimes joins split words and CJK runs", () => {
		const t3 = "Don't stop now.";
		const split = alignWordTimes(t3, "en", [
			{ text: "Don", start: 0, end: 0.2 }, { text: "'t", start: 0.2, end: 0.4 },
			{ text: "stop", start: 0.5, end: 0.8 }, { text: "now", start: 0.9, end: 1.2 },
		], 1.3);
		checkTimes(split, t3, "en", 1.3);
		assert.equal(split[0].t1, 0.4);
		assert.equal(split[1].t0, 0.5);
		const zh = "我们今天去公园。";
		const words: Array<{ start: number; end: number }> = [];
		for (let at = 0; ;) {
			const w = wordSpan(zh, at, "zh");
			if (!w) break;
			words.push(w);
			at = w.end;
		}
		const run = alignWordTimes(zh, "zh", [{ text: "我们今天去公园", start: 0.1, end: 2.1 }], 2.5);
		checkTimes(run, zh, "zh", 2.5);
		assert.equal(run.length, words.length);
		assert.equal(run[0].t0, 0.1);
		assert.ok(Math.abs(run[run.length - 1].t1 - 2.1) < 1e-9);
	});

	test("alignWordTimes falls back to estimates for useless input", () => {
		const junk: ServerWord[] = ["zebra", "piano", "orbit", "candle", "violet", "harbor", "pencil"].map((w, i) => ({ text: w, start: i * 0.5, end: i * 0.5 + 0.4 }));
		assert.deepEqual(alignWordTimes(text, "en", junk, 4), estimateWordTimes(text, "en", 4));
		assert.deepEqual(alignWordTimes(text, "en", [], 4), estimateWordTimes(text, "en", 4));
		// Fewer than half of the words match.
		const few: ServerWord[] = [{ text: "The", start: 0, end: 0.2 }, { text: "quick", start: 0.2, end: 0.5 }];
		assert.deepEqual(alignWordTimes(text, "en", few, 4), estimateWordTimes(text, "en", 4));
		// Unknown clip length: the last server word ends the clip.
		const unknown = alignWordTimes("one two", "en", [{ text: "one", start: 0, end: 0.5 }, { text: "two", start: 0.6, end: 1 }], Infinity);
		checkTimes(unknown, "one two", "en", 1);
		assert.equal(unknown[1].t1, 1);
	});

	test("alignWordTimes clamps out-of-order and overlong times", () => {
		const times = alignWordTimes("one two three", "en", [
			{ text: "one", start: 0, end: 0.6 }, { text: "two", start: 0.5, end: 0.9 }, { text: "three", start: 0.8, end: 9 },
		], 2);
		checkTimes(times, "one two three", "en", 2);
		assert.equal(times[2].t1, 2);
	});
});

describe("skipTarget", () => {
	// Five chunks of 30 characters, each one sentence; then one chunk with two sentences.
	const blocks = [
		block(0, "Aaaaa aaaaa aaaaa aaaaa aaaa."),
		block(1, "Bbbbb bbbbb bbbbb bbbbb bbbb."),
		block(2, "Ccccc ccccc ccccc ccccc cccc."),
		block(3, "Ddddd ddddd ddddd ddddd dddd."),
		block(4, "Eeeee eeeee. Fffff fffff ffff."),
	];
	const chunks = buildChunks(blocks, SYSTEM);
	const merged = buildChunks(blocks, SERVER);

	test("setup", () => {
		assert.equal(chunks.length, 6);
		assert.equal(merged.length, 1);
		assert.equal(chunks[0].text.length, 29);
	});

	test("forward lands on the first sentence start at or after the target", () => {
		// 2 s at 15 chars/s = 30 chars from chunk 0 char 0: chunk 2 starts at 58 >= 30, chunk 1 at 29 < 30.
		assert.deepEqual(skipTarget(chunks, { index: 0, char: 0 }, 2, 15), { index: 2, char: 0, clamped: null });
		assert.deepEqual(skipTarget(chunks, { index: 0, char: 0 }, 1, 15), { index: 1, char: 0, clamped: null });
		// Inside one merged chunk the result is a sentence start inside it.
		const m = skipTarget(merged, { index: 0, char: 0 }, 5, 15);
		assert.equal(m.index, 0);
		assert.ok(merged[0].sentenceStarts.indexOf(m.char) >= 0 && m.char >= 75);
	});

	test("forward moves at least to the next sentence", () => {
		assert.deepEqual(skipTarget(chunks, { index: 1, char: 0 }, 0.01, 15), { index: 2, char: 0, clamped: null });
		assert.deepEqual(skipTarget(chunks, { index: 1, char: 20 }, 0.01, 15), { index: 2, char: 0, clamped: null });
	});

	test("forward past the end clamps", () => {
		assert.deepEqual(skipTarget(chunks, { index: 1, char: 0 }, 60, 15), { index: 5, char: 0, clamped: "end" });
		assert.deepEqual(skipTarget(chunks, { index: 5, char: 3 }, 1, 15), { index: 5, char: 0, clamped: "end" });
	});

	test("backward lands on the sentence start at or before the target", () => {
		// From chunk 3 char 20 (global 107), back 2 s = 30 chars -> 77: chunk 2 (58).
		assert.deepEqual(skipTarget(chunks, { index: 3, char: 20 }, -2, 15), { index: 2, char: 0, clamped: null });
		assert.deepEqual(skipTarget(chunks, { index: 3, char: 20 }, -4, 15), { index: 1, char: 0, clamped: null });
	});

	test("backward within 2 s of the sentence start goes to the previous sentence", () => {
		// 10 chars into chunk 3 is under 30 chars (2 s): previous sentence.
		assert.deepEqual(skipTarget(chunks, { index: 3, char: 10 }, -0.5, 15), { index: 2, char: 0, clamped: null });
		// Far enough into a long sentence: back to its own start.
		const long = buildChunks([block(0, "x".repeat(200) + ". Next sentence here.")], SYSTEM);
		assert.deepEqual(skipTarget(long, { index: 0, char: 150 }, -1, 15), { index: 0, char: 0, clamped: null });
		assert.deepEqual(skipTarget(long, { index: 1, char: 5 }, -0.1, 15), { index: 0, char: 0, clamped: null });
	});

	test("backward before the first sentence clamps to the start", () => {
		assert.deepEqual(skipTarget(chunks, { index: 1, char: 5 }, -15, 15), { index: 0, char: 0, clamped: "start" });
		assert.deepEqual(skipTarget(chunks, { index: 0, char: 5 }, -0.1, 15), { index: 0, char: 0, clamped: "start" });
	});

	test("empty plan", () => {
		assert.deepEqual(skipTarget([], { index: 0, char: 0 }, 15, 15), { index: 0, char: 0, clamped: "end" });
		assert.deepEqual(skipTarget([], { index: 0, char: 0 }, -15, 15), { index: 0, char: 0, clamped: "start" });
	});
});

describe("review regressions", () => {
	test("sentenceStarts follows the verse flag", () => {
		const text = "the rain falls\nand the wind blows\nSoftly";
		assert.deepEqual(sentenceStarts(text, "en", true), [0, 15, 34]);
		assert.deepEqual(sentenceStarts(text, "en"), [0, 34]);
	});

	test("post-pass does not merge real sentences", () => {
		assert.deepEqual(parts("Smiley :( here. Next. Again.", "en"), ["Smiley :( here.", "Next.", "Again."]);
		assert.deepEqual(parts("She paused (for effect. Nothing. Then more. And more.", "en").length, 4);
		assert.deepEqual(parts("Das war im Jahr 1990. Danach zogen wir um.", "de"), ["Das war im Jahr 1990.", "Danach zogen wir um."]);
		assert.deepEqual(parts("Neither did I. The next day was cold.", "en"), ["Neither did I.", "The next day was cold."]);
		assert.deepEqual(parts("He got an A. Then he cheered.", "en"), ["He got an A.", "Then he cheered."]);
	});

	test("post-pass still keeps names, day numbers and closed brackets together", () => {
		assert.deepEqual(parts("John F. Kennedy spoke. Then left.", "en"), ["John F. Kennedy spoke.", "Then left."]);
		assert.deepEqual(parts("J. R. R. Tolkien wrote it.", "en"), ["J. R. R. Tolkien wrote it."]);
		assert.deepEqual(parts("Er kam am 3. Mai zurück.", "de"), ["Er kam am 3. Mai zurück."]);
		assert.deepEqual(parts("He left (see ch. 3. It is long.) Then more.", "en").length, 2);
	});

	test("posToChunk: a position in a skipped footnote between merged blocks maps to the next piece", () => {
		const blocks = [
			block(4, "Alpha."), block(5, "Note.", { skipped: "footnote" }), block(6, "Beta gamma."), block(7, "Delta."),
		].map((b) => ({ ...b, spine: 0 }));
		const chunks = buildChunks(blocks, { maxChars: 400, mergeUpTo: 300 }, { skipFootnotes: true });
		assert.equal(chunks.length, 1);
		assert.equal(chunks[0].text, "Alpha.\nBeta gamma.\nDelta.");
		assert.deepEqual(posToChunk(chunks, { spine: 0, blockKey: "b5", char: 1 }), { index: 0, char: 7 });
	});

	test("posToChunk: a position in an unspeakable sentence inside a merged block maps to the next piece", () => {
		const blocks = [{ ...block(0, "One two. *** . Three four. Five six."), spine: 0 }];
		const chunks = buildChunks(blocks, SERVER);
		assert.equal(chunks.length, 1);
		checkChunks(chunks, blocks, SERVER);
		assert.equal(chunks[0].pieces.length, 2);
		for (const char of [9, 10, 12]) {
			const at = posToChunk(chunks, { spine: 0, blockKey: "b0", char });
			assert.ok(at, `char ${char}`);
			assert.equal(at.index, 0);
			assert.equal(chunks[0].text.slice(at.char, at.char + 5), "Three");
		}
	});
});
