// reader-aloud: pure text logic. Language tags, sentences, chunks, position maps,
// word timing and skip targets. No DOM and no runtime import of "obsidian", so Node
// unit tests can load it.

import { primaryLanguage } from "./voices";
import type { BlockInfo, ChunkPiece, ChunkPolicy, ServerWord, SpeechChunk, TextPos, WordTime } from "./types";

/* ── Language tags ────────────────────────────────────────────────────────── */

const LANG_RE = /^([a-z]{2,3}|[a-z]{4,8})(?:-([a-z]{4}))?(?:-([a-z]{2}|\d{3}))?((?:-(?:[a-z\d]{5,8}|\d[a-z\d]{3}))*)$/i;
const NO_LANG = ["und", "zxx", "mul", "mis"];

export function normaliseLang(tag: string | null | undefined): string {
	if (typeof tag !== "string") return "und";
	// Extensions and private-use parts ("-u-ca-gregory", "-x-foo") say nothing about the voice: drop them.
	const raw = tag.trim().replace(/_/g, "-");
	const cut = raw.search(/-[a-z\d](?:-|$)/i);
	const m = LANG_RE.exec(cut > 0 ? raw.slice(0, cut) : raw);
	if (!m) return "und";
	// Three-letter ISO 639-2 codes with a two-letter form ("eng", "fre") use it, as voices.ts does.
	const language = primaryLanguage(m[1].toLowerCase());
	if (NO_LANG.indexOf(language) >= 0) return "und";
	let out = language;
	if (m[2]) out += "-" + m[2].charAt(0).toUpperCase() + m[2].slice(1).toLowerCase();
	if (m[3]) out += "-" + m[3].toUpperCase();
	if (m[4]) out += m[4].toLowerCase();
	return out;
}

export function primaryLang(tag: string): string {
	const i = tag.indexOf("-");
	return (i < 0 ? tag : tag.slice(0, i)).toLowerCase();
}

export function fingerprint(text: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(36) + ":" + text.length;
}

/* ── Segmenters ───────────────────────────────────────────────────────────── */

type Granularity = "sentence" | "word" | "grapheme";
const segmenters = new Map<string, Intl.Segmenter | null>();

/** Null when this runtime has no usable Intl.Segmenter. Invalid tags fall back to no locale. */
function segmenter(lang: string, granularity: Granularity): Intl.Segmenter | null {
	const key = granularity + "|" + lang;
	const cached = segmenters.get(key);
	if (cached !== undefined) return cached;
	let seg: Intl.Segmenter | null = null;
	if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
		if (lang !== "und") {
			try { seg = new Intl.Segmenter(lang, { granularity }); } catch { seg = null; }
		}
		if (!seg) {
			try { seg = new Intl.Segmenter(undefined, { granularity }); } catch { seg = null; }
		}
	}
	segmenters.set(key, seg);
	return seg;
}

/** Small bounded cache: callers ask again and again for the same block. */
class Lru<T> {
	private map = new Map<string, T>();
	constructor(private readonly max: number) {}
	get(key: string): T | undefined {
		const v = this.map.get(key);
		if (v !== undefined) {
			this.map.delete(key);
			this.map.set(key, v);
		}
		return v;
	}
	set(key: string, v: T): void {
		this.map.delete(key);
		this.map.set(key, v);
		if (this.map.size > this.max) {
			const first = this.map.keys().next();
			if (!first.done) this.map.delete(first.value);
		}
	}
}

const SPACE_RE = /\s/;
const SPEAKABLE_RE = /[\p{L}\p{N}]/u;

function isSpace(c: string): boolean {
	return c !== "" && SPACE_RE.test(c);
}

function trimEnd(text: string, start: number, end: number): number {
	while (end > start && isSpace(text.charAt(end - 1))) end--;
	return end;
}

/* ── Sentences ────────────────────────────────────────────────────────────── */

interface Seg { s: number; e: number }

const TERMINATORS = ".!?…。！？‼⁇⁈⁉؟।";
const CJK_TERMINATORS = "。！？";
/** Always closing. */
const CLOSERS = "»”)]}›」』】〉》）］｝";
/** Closing only when followed by a space or the end (else an apostrophe or opening quote). */
const AMBIGUOUS_CLOSERS = "’\"'";
const OPENERS_SKIP = /[\s"'«“‘„‚([{¿¡—–-]/;

const ABBREVIATIONS: Record<string, string[]> = {
	en: ["Mr", "Mrs", "Ms", "Messrs", "Mme", "Mlle", "Dr", "Prof", "St", "Rev", "Fr", "Gen", "Col", "Capt", "Lt", "Sgt",
		"Hon", "Mt", "vs", "p", "pp", "vol", "fig", "cf", "e.g", "i.e", "viz", "approx", "ch"],
	fr: ["M", "MM", "Mme", "Mmes", "Mlle", "Mlles", "Mgr", "Dr", "St", "Ste", "p", "cf"],
	de: ["Dr", "Prof", "Nr", "Str", "z", "B", "usw", "bzw", "ca", "vgl", "Hr", "Fr", "St"],
	es: ["Sr", "Sra", "Srta", "Dr", "Dra", "D", "Dña", "Prof", "pág", "Sig"],
	it: ["Sr", "Sra", "Dr", "Dra", "Sig", "Sigg", "Prof", "pág"],
	pt: ["Sr", "Sra", "Dr", "Dra", "Prof", "pág", "Sig"],
};
const ORDINAL_LANGS = ["de", "da", "no", "nb", "nn", "fi", "cs", "pl"];

const ABBREV_END_RE = /(?:^|[^\p{L}\p{N}.])(\p{L}[\p{L}.]*)\.$/u;
// Day numbers only ("am 3. Mai"); a year such as "1990." ends a sentence.
const ORDINAL_END_RE = /(?:^|[^\p{N}.])\p{N}{1,2}\.$/u;
const INITIAL_END_RE = /(?:^|[^\p{L}\p{N}.])(?:\p{Lu}\.)+$/u;
const MULTI_INITIAL_END_RE = /(?:^|[^\p{L}\p{N}.])(?:\p{Lu}\.\s?){2,}$/u;
const LAST_WORD_RE = /(\S+)\s*$/u;
// How far ahead a closing bracket may be for an open one to hold the sentence together.
const BRACKET_REACH = 200;

function isCloserAt(text: string, i: number): boolean {
	const c = text.charAt(i);
	if (CLOSERS.indexOf(c) >= 0) return true;
	if (c !== "" && AMBIGUOUS_CLOSERS.indexOf(c) >= 0) {
		const n = text.charAt(i + 1);
		return n === "" || isSpace(n) || CLOSERS.indexOf(n) >= 0;
	}
	return false;
}

/** First character of a segment after quotes, brackets and spaces. */
function leadChar(text: string, seg: Seg): string {
	for (let i = seg.s; i < seg.e; i++) {
		const c = text.charAt(i);
		if (!OPENERS_SKIP.test(c)) return c;
	}
	return "";
}

function bracketDepth(t: string): number {
	let d = 0;
	for (let i = 0; i < t.length; i++) {
		const c = t.charAt(i);
		if (c === "(" || c === "[" || c === "{") d++;
		else if ((c === ")" || c === "]" || c === "}") && d > 0) d--;
	}
	return d;
}

function rawSegments(text: string, lang: string): Seg[] {
	const seg = segmenter(lang, "sentence");
	const out: Seg[] = [];
	if (seg) {
		try {
			for (const s of seg.segment(text)) out.push({ s: s.index, e: s.index + s.segment.length });
			if (out.length) return out;
		} catch {
			out.length = 0;
		}
	}
	return regexSegments(text);
}

/** Used only where Intl.Segmenter is missing or fails. */
function regexSegments(text: string): Seg[] {
	const out: Seg[] = [];
	let start = 0;
	let i = 0;
	while (i < text.length) {
		const c = text.charAt(i);
		if (c === "\n" || TERMINATORS.indexOf(c) >= 0) {
			let j = i + 1;
			if (c !== "\n") {
				while (j < text.length && TERMINATORS.indexOf(text.charAt(j)) >= 0) j++;
				while (j < text.length && isCloserAt(text, j)) j++;
			}
			const cjk = CJK_TERMINATORS.indexOf(c) >= 0;
			if (c === "\n" || cjk || j >= text.length || isSpace(text.charAt(j))) {
				while (j < text.length && isSpace(text.charAt(j))) j++;
				if (j < text.length) {
					out.push({ s: start, e: j });
					start = j;
				}
				i = j;
				continue;
			}
			i = j;
			continue;
		}
		i++;
	}
	out.push({ s: start, e: text.length });
	return out;
}

function shouldMerge(text: string, prev: Seg, cur: Seg, primary: string, verse: boolean): boolean {
	const prevEnd = trimEnd(text, prev.s, prev.e);
	const before = text.slice(prev.s, prevEnd);
	const lead = leadChar(text, cur);
	const brokeAtLine = prevEnd < prev.e && text.slice(prevEnd, prev.e).indexOf("\n") >= 0;
	// Rule 2: a lowercase continuation (not across a verse line break).
	if (lead && /\p{Ll}/u.test(lead) && !(verse && brokeAtLine)) return true;
	if (brokeAtLine) return false;
	// Rule 3: abbreviations of this language only.
	const list = ABBREVIATIONS[primary];
	if (list) {
		const m = ABBREV_END_RE.exec(before);
		if (m && list.indexOf(m[1]) >= 0) return true;
	}
	// Rule 4: ordinals such as "am 3. Mai".
	if (ORDINAL_LANGS.indexOf(primary) >= 0 && ORDINAL_END_RE.test(before)) return true;
	// Rule 5: initials and dotted capitals before a capitalised word.
	if (INITIAL_END_RE.test(before) && /\p{Lu}/u.test(lead) && isInitial(before, primary)) return true;
	// Rule 6: the segment ends inside an open bracket that closes soon after.
	if (bracketDepth(before) > 0 && hasCloser(text.slice(cur.s, cur.s + BRACKET_REACH))) return true;
	return false;
}

/** "J. R. Tolkien", "John F. Kennedy", "J. Smith": a name. "an A.", "did I.": a sentence end. */
function isInitial(before: string, primary: string): boolean {
	if (MULTI_INITIAL_END_RE.test(before)) return true;
	if (primary === "en" && /(?:^|[^\p{L}\p{N}.])I\.$/u.test(before)) return false;
	const m = LAST_WORD_RE.exec(before.slice(0, before.length - 2));
	return !m || /^\p{Lu}/u.test(m[1]);
}

function hasCloser(t: string): boolean {
	return t.indexOf(")") >= 0 || t.indexOf("]") >= 0 || t.indexOf("}") >= 0;
}

function splitSentences(text: string, lang: string, verse: boolean): Seg[] {
	if (!text) return [];
	const raw = rawSegments(text, lang);
	// Rule 1: leading closing punctuation belongs to the sentence before.
	const segs: Seg[] = [];
	for (const r of raw) {
		const seg = { s: r.s, e: r.e };
		const prev = segs.length ? segs[segs.length - 1] : null;
		if (prev) {
			let j = seg.s;
			let closer = false;
			while (j < seg.e) {
				if (isCloserAt(text, j)) closer = true;
				else if (!isSpace(text.charAt(j))) break;
				j++;
			}
			if (closer) {
				prev.e = j;
				seg.s = j;
			}
			if (seg.s >= seg.e) {
				prev.e = seg.e;
				continue;
			}
		}
		segs.push(seg);
	}
	const primary = primaryLang(lang);
	const out: Seg[] = [];
	for (const seg of segs) {
		const prev = out.length ? out[out.length - 1] : null;
		if (!prev) {
			out.push(seg);
			continue;
		}
		// "1850.[3] Next": the note mark belongs to the sentence before.
		const prevEnd = trimEnd(text, prev.s, prev.e);
		const lastC = text.charAt(prevEnd - 1);
		if (prevEnd === prev.e && (lastC === "[" || lastC === "(") && TERMINATORS.indexOf(text.charAt(prevEnd - 2)) >= 0) {
			const close = lastC === "[" ? "]" : ")";
			const k = text.indexOf(close, seg.s);
			if (k >= 0 && k < seg.e) {
				let j = k + 1;
				while (j < seg.e && isSpace(text.charAt(j))) j++;
				prev.e = j;
				seg.s = j;
				if (seg.s >= seg.e) {
					prev.e = seg.e;
					continue;
				}
				out.push(seg);
				continue;
			}
		}
		if (shouldMerge(text, prev, seg, primary, verse)) prev.e = seg.e;
		else out.push(seg);
	}
	// No sentence starts on whitespace.
	const clean: Seg[] = [];
	for (const seg of out) {
		const prev = clean.length ? clean[clean.length - 1] : null;
		let s = seg.s;
		if (prev) while (s < seg.e && isSpace(text.charAt(s))) s++;
		if (prev && s >= seg.e) {
			prev.e = seg.e;
			continue;
		}
		if (prev) prev.e = s;
		clean.push({ s, e: seg.e });
	}
	if (clean.length) clean[0].s = 0;
	return clean;
}

const sentenceCache = new Lru<Seg[]>(400);

function sentencesOf(text: string, lang: string, verse: boolean): Seg[] {
	const key = (verse ? "v|" : "p|") + lang + "\n" + text;
	let segs = sentenceCache.get(key);
	if (!segs) {
		segs = splitSentences(text, lang, verse);
		sentenceCache.set(key, segs);
	}
	return segs;
}

/** `verse` must match the block's flag so starts agree with the chunks built for it. */
export function sentenceStarts(text: string, lang: string, verse = false): number[] {
	return sentencesOf(text, lang, verse).map((s) => s.s);
}

/* ── Words ────────────────────────────────────────────────────────────────── */

interface Word { start: number; end: number; text: string }

const WORD_RE = /[\p{L}\p{N}\p{M}]+(?:['’][\p{L}\p{N}\p{M}]+)*/gu;
const wordCache = new Lru<Word[]>(200);

function wordsOf(text: string, lang: string): Word[] {
	const key = lang + "\n" + text;
	const hit = wordCache.get(key);
	if (hit) return hit;
	let out: Word[] = [];
	const seg = segmenter(lang, "word");
	let done = false;
	if (seg) {
		try {
			for (const s of seg.segment(text)) {
				const like = s.isWordLike === undefined ? SPEAKABLE_RE.test(s.segment) : s.isWordLike;
				if (like) out.push({ start: s.index, end: s.index + s.segment.length, text: s.segment });
			}
			done = true;
		} catch {
			out = [];
		}
	}
	if (!done) {
		WORD_RE.lastIndex = 0;
		let m: RegExpExecArray | null;
		while ((m = WORD_RE.exec(text)) !== null) out.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
	}
	wordCache.set(key, out);
	return out;
}

export function wordSpan(text: string, char: number, lang: string): { start: number; end: number } | null {
	for (const w of wordsOf(text, lang)) {
		if (w.end > char) return { start: w.start, end: w.end };
	}
	return null;
}

/* ── Long sentences ───────────────────────────────────────────────────────── */

const CLAUSE = ";:,，、；：—–";

/** Grapheme or word boundaries inside (from, to]; ascending. */
function boundaries(text: string, lang: string, granularity: "word" | "grapheme", from: number, to: number): number[] {
	const out: number[] = [];
	const seg = segmenter(lang, granularity);
	const slice = text.slice(from, Math.min(text.length, to + 16));
	if (seg) {
		try {
			for (const s of seg.segment(slice)) {
				const b = from + s.index;
				if (b > from && b <= to) out.push(b);
			}
			return out;
		} catch {
			out.length = 0;
		}
	}
	// No segmenter: code point boundaries (never inside a surrogate pair).
	for (let i = from + 1; i <= to && i <= text.length; i++) {
		const lo = text.charCodeAt(i);
		if (!(lo >= 0xdc00 && lo <= 0xdfff)) out.push(i);
	}
	return out;
}

/** Starts of the parts of text[start, end) so no part (trailing space trimmed) is longer than maxChars. */
function splitLong(text: string, start: number, end: number, maxChars: number, lang: string): number[] {
	const starts = [start];
	let pos = start;
	while (trimEnd(text, pos, end) - pos > maxChars) {
		const limit = pos + maxChars;
		const minGood = pos + Math.floor(maxChars / 4);
		let cut = -1;
		let fallback = -1;
		const consider = (c: number): boolean => {
			if (c <= pos || c >= end) return false;
			if (c >= minGood) {
				cut = c;
				return true;
			}
			if (fallback < 0) fallback = c;
			return false;
		};
		// 1. line breaks
		const nl = text.lastIndexOf("\n", limit - 1);
		if (nl >= pos) consider(nl + 1);
		// 2. clause punctuation
		for (let i = limit - 1; cut < 0 && i >= pos; i--) {
			if (CLAUSE.indexOf(text.charAt(i)) >= 0) consider(i + 1);
		}
		// 3. spaces
		for (let i = limit; cut < 0 && i > pos; i--) {
			if (isSpace(text.charAt(i)) && !isSpace(text.charAt(i - 1))) consider(i);
		}
		// 4. word boundaries, 5. graphemes
		if (cut < 0) {
			const wb = boundaries(text, lang, "word", pos, limit);
			if (wb.length) consider(wb[wb.length - 1]);
		}
		if (cut < 0 && fallback < 0) {
			const gb = boundaries(text, lang, "grapheme", pos, limit);
			if (gb.length) consider(gb[gb.length - 1]);
		}
		if (cut < 0) cut = fallback >= 0 ? fallback : Math.min(limit, end - 1);
		while (cut < end && isSpace(text.charAt(cut))) cut++;
		if (cut <= pos || cut >= end) break;
		starts.push(cut);
		pos = cut;
	}
	return starts;
}

/* ── Chunks ───────────────────────────────────────────────────────────────── */

interface Unit {
	block: BlockInfo;
	num: number;
	start: number;
	/** Includes the whitespace that follows. */
	end: number;
	trimmed: number;
}

function blockNumber(key: string): number {
	const n = parseInt(key.slice(1), 10);
	return isNaN(n) ? -1 : n;
}

function unitsOf(block: BlockInfo, maxChars: number): Unit[] {
	const out: Unit[] = [];
	const text = block.text;
	const num = blockNumber(block.key);
	for (const seg of sentencesOf(text, block.lang, block.verse)) {
		const parts = splitLong(text, seg.s, seg.e, maxChars, block.lang);
		for (let i = 0; i < parts.length; i++) {
			const s = parts[i];
			const e = i + 1 < parts.length ? parts[i + 1] : seg.e;
			const t = trimEnd(text, s, e);
			if (!SPEAKABLE_RE.test(text.slice(s, t))) continue;
			out.push({ block, num, start: s, end: e, trimmed: t });
		}
	}
	return out;
}

interface Group {
	units: Unit[];
	/** Length of the text built so far, trailing whitespace included. */
	length: number;
	forced: boolean;
}

function joinedLength(group: Group, u: Unit): { untrimmed: number; trimmed: number } {
	const last = group.units[group.units.length - 1];
	const contiguous = last.block === u.block && last.end === u.start;
	const gap = contiguous ? 0 : 1;
	return { untrimmed: group.length + gap + (u.end - u.start), trimmed: group.length + gap + (u.trimmed - u.start) };
}

function toChunk(group: Group): SpeechChunk {
	const pieces: ChunkPiece[] = [];
	const starts: number[] = [];
	let text = "";
	let lastUnit: Unit | null = null;
	for (const u of group.units) {
		const contiguous = lastUnit !== null && lastUnit.block === u.block && lastUnit.end === u.start;
		if (!contiguous) {
			if (lastUnit) text += "\n";
			pieces.push({ blockKey: u.block.key, blockStart: u.start, start: text.length, end: text.length });
		}
		starts.push(text.length);
		text += u.block.text.slice(u.start, u.end);
		pieces[pieces.length - 1].end = text.length;
		lastUnit = u;
	}
	const trimmed = trimEnd(text, 0, text.length);
	text = text.slice(0, trimmed);
	const lastPiece = pieces[pieces.length - 1];
	if (lastPiece.end > trimmed) lastPiece.end = Math.max(lastPiece.start, trimmed);
	const first = group.units[0].block;
	return {
		id: first.spine + ":" + pieces[0].blockKey + ":" + pieces[0].blockStart + ":" + text.length,
		spine: first.spine,
		text,
		lang: first.lang,
		pieces,
		sentenceStarts: starts,
		heading: first.heading,
	};
}

export function buildChunks(blocks: readonly BlockInfo[], policy: ChunkPolicy,
	opts?: { from?: { blockKey: string; char: number }; skipFootnotes?: boolean }): SpeechChunk[] {
	const maxChars = Math.max(1, Math.floor(policy.maxChars) || 1);
	const mergeUpTo = Math.max(0, Math.floor(policy.mergeUpTo) || 0);
	const skipFootnotes = opts?.skipFootnotes === true;
	const units: Unit[] = [];
	for (const b of blocks) {
		if (skipFootnotes && b.skipped === "footnote") continue;
		if (!b.text) continue;
		for (const u of unitsOf(b, maxChars)) units.push(u);
	}
	let forced: Unit | null = null;
	const from = opts?.from;
	if (from) {
		for (const u of units) {
			if (u.block.key !== from.blockKey) continue;
			if (!forced || u.start <= from.char) forced = u;
			if (u.start > from.char) break;
		}
	}
	const groups: Group[] = [];
	let cur: Group | null = null;
	for (const u of units) {
		const isForced = u === forced;
		if (cur && !isForced && !cur.forced && mergeUpTo > 0) {
			const head = cur.units[0].block;
			const last = cur.units[cur.units.length - 1].block;
			const sameBlock = last === u.block;
			const ok = (sameBlock || (!head.heading && !u.block.heading))
				&& primaryLang(head.lang) === primaryLang(u.block.lang);
			if (ok) {
				const len = joinedLength(cur, u);
				if (len.trimmed <= mergeUpTo && len.trimmed <= maxChars) {
					cur.units.push(u);
					cur.length = len.untrimmed;
					continue;
				}
			}
		}
		cur = { units: [u], length: u.end - u.start, forced: isForced };
		groups.push(cur);
	}
	return groups.map(toChunk);
}

/* ── Position maps ────────────────────────────────────────────────────────── */

export function chunkToPos(chunk: SpeechChunk, char: number): TextPos {
	const c = Math.max(0, Math.min(chunk.text.length, Math.floor(char) || 0));
	for (const p of chunk.pieces) {
		if (c < p.start) return { spine: chunk.spine, blockKey: p.blockKey, char: p.blockStart };
		if (c < p.end) return { spine: chunk.spine, blockKey: p.blockKey, char: p.blockStart + (c - p.start) };
	}
	const last = chunk.pieces[chunk.pieces.length - 1];
	return { spine: chunk.spine, blockKey: last.blockKey, char: last.blockStart + (last.end - last.start) };
}

export function posToChunk(chunks: readonly SpeechChunk[], pos: TextPos): { index: number; char: number } | null {
	if (!chunks.length || chunks[0].spine !== pos.spine) return null;
	for (let i = 0; i < chunks.length; i++) {
		for (const p of chunks[i].pieces) {
			if (p.blockKey === pos.blockKey && pos.char >= p.blockStart && pos.char < p.blockStart + (p.end - p.start)) {
				return { index: i, char: p.start + (pos.char - p.blockStart) };
			}
		}
	}
	// In skipped or unspeakable text, also in a gap inside a merged chunk: the next piece after it.
	const num = blockNumber(pos.blockKey);
	for (let i = 0; i < chunks.length; i++) {
		for (const p of chunks[i].pieces) {
			const n = blockNumber(p.blockKey);
			if (n > num || (n === num && p.blockStart >= pos.char)) return { index: i, char: p.start };
		}
	}
	return null;
}

export function sentenceSpan(chunk: SpeechChunk, char: number): { start: number; end: number } {
	const text = chunk.text;
	const c = Math.max(0, Math.min(text.length, Math.floor(char) || 0));
	const starts = chunk.sentenceStarts.length ? chunk.sentenceStarts : [0];
	let k = 0;
	for (let i = 0; i < starts.length; i++) {
		if (starts[i] <= c) k = i;
		else break;
	}
	const start = starts[k];
	const end = trimEnd(text, start, k + 1 < starts.length ? starts[k + 1] : text.length);
	return { start, end };
}

/* ── Word timing ──────────────────────────────────────────────────────────── */

const STOP_PAUSE = 6;
const CLAUSE_PAUSE = 3;

function pauseWeight(gap: string): number {
	if (gap.indexOf("\n") >= 0) return STOP_PAUSE;
	for (let i = 0; i < gap.length; i++) if (TERMINATORS.indexOf(gap.charAt(i)) >= 0) return STOP_PAUSE;
	for (let i = 0; i < gap.length; i++) if (CLAUSE.indexOf(gap.charAt(i)) >= 0) return CLAUSE_PAUSE;
	return 0;
}

function safeDuration(d: number): number {
	return isFinite(d) && d > 0 ? d : 0;
}

/** Spread [t0, t1] over words[from, to) by weight. */
function spread(text: string, words: Word[], from: number, to: number, t0: number, t1: number, out: WordTime[], tail: boolean): void {
	const weights: number[] = [];
	let total = 0;
	for (let i = from; i < to; i++) {
		const w = words[i];
		const next = i + 1 < words.length ? words[i + 1].start : text.length;
		const pause = i + 1 < to || tail ? pauseWeight(text.slice(w.end, next)) : 0;
		const len = Math.max(1, w.end - w.start);
		weights.push(len, pause);
		total += len + pause;
	}
	const span = Math.max(0, t1 - t0);
	let acc = 0;
	for (let i = from; i < to; i++) {
		const len = weights[(i - from) * 2];
		const pause = weights[(i - from) * 2 + 1];
		const a = total > 0 ? t0 + (acc / total) * span : t0;
		acc += len;
		const b = total > 0 ? t0 + (acc / total) * span : t0;
		acc += pause;
		out.push({ start: words[i].start, end: words[i].end, t0: a, t1: b });
	}
}

export function estimateWordTimes(text: string, lang: string, duration: number): WordTime[] {
	const words = wordsOf(text, lang);
	const out: WordTime[] = [];
	if (!words.length) return out;
	spread(text, words, 0, words.length, 0, safeDuration(duration), out, true);
	return out;
}

function fold(s: string): string {
	return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

const LOOK = 4;

export function alignWordTimes(text: string, lang: string, words: readonly ServerWord[], duration: number): WordTime[] {
	const segs = wordsOf(text, lang);
	if (!segs.length) return [];
	const server = words
		.filter((w) => isFinite(w.start) && isFinite(w.end))
		.map((w) => ({ key: fold(w.text), start: Math.max(0, w.start), end: Math.max(w.start, w.end) }))
		.filter((w) => w.key !== "");
	let dur = safeDuration(duration);
	if (!dur) for (const w of server) dur = Math.max(dur, w.end);
	if (!server.length || !dur) return estimateWordTimes(text, lang, dur);
	const keys = segs.map((s) => fold(s.text));
	const times: Array<{ t0: number; t1: number } | null> = segs.map(() => null);
	let i = 0;
	let j = 0;
	let misses = 0;
	let matched = 0;
	const take = (si: number, t0: number, t1: number): void => {
		times[si] = { t0, t1 };
		matched++;
	};
	while (i < segs.length && j < server.length) {
		const k = keys[i];
		if (k === "") { i++; continue; }
		if (k === server[j].key) {
			take(i, server[j].start, server[j].end);
			i++; j++; misses = 0;
			continue;
		}
		// One text word read as several server words ("don't" -> "don" "t").
		if (k.indexOf(server[j].key) === 0) {
			let acc = server[j].key;
			let e = j;
			while (acc.length < k.length && e + 1 < server.length && e - j < LOOK) { e++; acc += server[e].key; }
			if (acc === k) {
				take(i, server[j].start, server[e].end);
				i++; j = e + 1; misses = 0;
				continue;
			}
		}
		// Several text words in one server span (CJK runs).
		if (server[j].key.indexOf(k) === 0) {
			let acc = k;
			let e = i;
			while (acc.length < server[j].key.length && e + 1 < segs.length && e - i < LOOK) { e++; acc += keys[e]; }
			if (acc === server[j].key) {
				const total = Math.max(1, acc.length);
				let t = server[j].start;
				const span = server[j].end - server[j].start;
				for (let x = i; x <= e; x++) {
					const t1 = t + (span * Math.max(0, keys[x].length)) / total;
					take(x, t, t1);
					t = t1;
				}
				i = e + 1; j++; misses = 0;
				continue;
			}
		}
		// Look ahead on either side for words added or left out.
		let found = false;
		for (let d = 1; d <= LOOK && !found; d++) {
			if (j + d < server.length && server[j + d].key === k) {
				take(i, server[j + d].start, server[j + d].end);
				i++; j += d + 1; found = true;
			} else if (i + d < segs.length && keys[i + d] === server[j].key) {
				take(i + d, server[j].start, server[j].end);
				i += d + 1; j++; found = true;
			}
		}
		if (found) { misses = 0; continue; }
		misses++;
		if (misses >= 3) return estimateWordTimes(text, lang, dur);
		i++; j++;
	}
	const countable = keys.filter((k) => k !== "").length;
	if (matched * 2 < countable) return estimateWordTimes(text, lang, dur);
	// Fill the words with no match between their matched neighbours.
	const out: WordTime[] = [];
	let x = 0;
	let prevEnd = 0;
	while (x < segs.length) {
		const t = times[x];
		if (t) {
			const t0 = Math.min(dur, Math.max(prevEnd, t.t0));
			const t1 = Math.min(dur, Math.max(t0, t.t1));
			out.push({ start: segs[x].start, end: segs[x].end, t0, t1 });
			prevEnd = t1;
			x++;
			continue;
		}
		let y = x;
		while (y < segs.length && !times[y]) y++;
		const nextT = y < segs.length ? (times[y] as { t0: number }).t0 : dur;
		const hi = Math.min(dur, Math.max(prevEnd, nextT));
		const before = out.length;
		spread(text, segs, x, y, prevEnd, hi, out, y >= segs.length);
		if (out.length > before) prevEnd = out[out.length - 1].t1;
		x = y;
	}
	return out;
}

/* ── Skip ─────────────────────────────────────────────────────────────────── */

export function skipTarget(chunks: readonly SpeechChunk[], at: { index: number; char: number }, seconds: number,
	charsPerSecond: number): { index: number; char: number; clamped: "start" | "end" | null } {
	if (!chunks.length) return { index: 0, char: 0, clamped: seconds < 0 ? "start" : "end" };
	const starts: Array<{ index: number; char: number; g: number }> = [];
	let base = 0;
	const index = Math.max(0, Math.min(chunks.length - 1, at.index));
	let here = 0;
	for (let k = 0; k < chunks.length; k++) {
		const c = chunks[k];
		const ss = c.sentenceStarts.length ? c.sentenceStarts : [0];
		for (const s of ss) starts.push({ index: k, char: s, g: base + s });
		if (k === index) here = base + Math.max(0, Math.min(c.text.length, at.char));
		base += c.text.length;
	}
	const cps = isFinite(charsPerSecond) && charsPerSecond > 0 ? charsPerSecond : 0;
	const dist = Math.abs(isFinite(seconds) ? seconds : 0) * cps;
	const pick = (s: { index: number; char: number }, clamped: "start" | "end" | null) => ({ index: s.index, char: s.char, clamped });
	if (seconds >= 0) {
		const target = here + dist;
		for (const s of starts) {
			if (s.g > here && s.g >= target) return pick(s, null);
		}
		return pick(starts[starts.length - 1], "end");
	}
	const target = here - dist;
	if (target < starts[0].g) return { index: 0, char: 0, clamped: "start" };
	let cur = 0;
	let cand = 0;
	for (let k = 0; k < starts.length; k++) {
		if (starts[k].g <= here) cur = k;
		if (starts[k].g <= target) cand = k;
	}
	if (cand === cur && here - starts[cur].g < 2 * cps) {
		if (cur === 0) return { index: 0, char: 0, clamped: "start" };
		cand = cur - 1;
	}
	return pick(starts[cand], null);
}
