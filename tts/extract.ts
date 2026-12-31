// reader-aloud: book DOM to speakable blocks, and back from text offsets to DOM ranges.
// Only basic DOM is used, so the same code runs on the live page, on an inert parse
// from another document, and under linkedom in Node tests.

import type { BlockDom, TextRun } from "./types";
import { normaliseLang } from "./text";

const ELEMENT = 1;
const TEXT = 3;

/** Elements that own their text as a block of their own. */
const BOUNDARY_TAGS = new Set([
	"p", "li", "blockquote", "div", "h1", "h2", "h3", "h4", "h5", "h6", "figcaption", "td", "th",
	"dt", "dd", "pre", "caption", "section", "article", "aside", "header", "footer", "main", "figure",
	"address", "details", "summary", "center", "hgroup", "legend", "dialog", "tr", "table", "ul", "ol",
	"dl", "body", "fieldset", "hr",
]);

/** Never spoken, with everything inside. */
const REJECT_TAGS = new Set([
	"script", "style", "nav", "rt", "rp", "svg", "math", "audio", "video", "canvas", "iframe", "object",
	"embed", "template", "noscript", "button", "select", "textarea", "input", "head", "title",
]);

const BLOCK_DISPLAYS = new Set(["block", "list-item", "table", "table-row", "table-cell", "table-caption",
	"flex", "grid", "flow-root"]);
const GAP_DISPLAYS = new Set(["inline-block", "inline-flex", "inline-grid", "inline-table"]);

const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "hgroup"]);
const HEADING_TYPES = new Set(["title", "subtitle", "fulltitle", "halftitle", "covertitle"]);
const VERSE_CLASSES = new Set(["tmr-verse", "tmr-poem", "tmr-stanza"]);
const VERSE_TYPES = new Set(["z3998:verse", "z3998:poem", "z3998:song", "z3998:hymn", "z3998:lyrics"]);
const FOOTNOTE_ROLES = new Set(["doc-footnote", "doc-endnote", "doc-endnotes"]);
const FOOTNOTE_TYPES = new Set(["footnote", "footnotes", "endnote", "endnotes", "rearnote", "rearnotes"]);
const REJECT_ROLES = new Set(["doc-pagebreak", "doc-noteref", "doc-backlink", "doc-toc", "doc-pagelist"]);
const REJECT_TYPES = new Set(["pagebreak", "noteref", "backlink", "toc", "landmarks", "page-list"]);
const REJECT_CLASSES = new Set(["tmr-capital", "tmr-callout-sep", "tmr-unspoken"]);
const BACKLINK_ROLES = new Set(["doc-backlink"]);
const CITATION_CLASS = new Set(["tmr-citation"]);
const HEADING_ROLE = new Set(["heading"]);
const HEADING_SELECTOR = "h1, h2, h3, h4, h5, h6, [role~=\"heading\"]";
const BACKLINK_TYPES = new Set(["backlink"]);

/** Collapsible whitespace, Unicode spaces included. */
const SPACES = new Set([" ", "\t", "\n", "\r", "\f", "\u00A0", "\u1680", "\u2000", "\u2001", "\u2002",
	"\u2003", "\u2004", "\u2005", "\u2006", "\u2007", "\u2008", "\u2009", "\u200A", "\u2028", "\u2029",
	"\u202F", "\u205F", "\u3000"]);
/** Invisible characters that carry nothing for speech. ZWNJ and ZWJ stay: scripts and emoji need them. */
const DROPPED = new Set(["\u00AD", "\u200B", "\u2060", "\uFEFF"]);

// Built at runtime: the type library targets ES6, which has no property escapes.
const HAS_WORD = new RegExp("[\\p{L}\\p{N}]", "u");
const IS_LETTER = new RegExp("\\p{L}", "u");
const ALT_CAPITAL = new RegExp("^\\p{L}{1,2}$", "u");

/** An unlinked superscript that is a note mark. Letters (19th, Mme) are never marks. */
const SUP_MARK = /^(?:\d{1,3}|[*†‡§¶]{1,3}|\[\d{1,3}\])$/;
/** The text of a link that may be a note mark. */
const LINK_MARK = /^(?:\d{1,3}|[*†‡§¶]{1,3}|\[\d{1,3}\]|\(\d{1,3}\))$/;
/** The text of the link a note body starts with. */
const LEAD_MARK = /^[[(]?(?:\d{1,4}|[*†‡§¶]{1,3}|[a-z]{1,2}|[ivxlcdm]{1,6})[\])]?[.):]?$/i;
/** The lead link of a note in a notes file: digits, symbols, a bracketed mark or a dotted roman
 *  numeral. A bare short word ("In", "Mix") is ordinary text. */
const FOREIGN_MARK = /^(?:[[(](?:\d{1,4}|[*†‡§¶]{1,3}|[a-z]{1,2}|[ivxlcdm]{1,6})[\])][.):]?|(?:\d{1,4}|[*†‡§¶]{1,3})[\])]?[.):]?|[ivxlcdm]{1,6}[.)])$/i;
/** Bracketed numeric citations left as plain text. */
const CITATION = /\[\d{1,3}(?:[,–-]\s?\d{1,3})*\]/g;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
/** After one of these, a short link is glued to the word before it: a note mark. */
const GLUED_AFTER = new RegExp("[\\p{L}\\p{N}.,;:!?)\\]”’\"']", "u");
const CODE_CLASS = /code|listing|source/i;
const CLOSING = /[.,;:!?)\]”’»]/;

/** Share of a spine item's blocks that must start with a marker link to another file. */
const NOTES_ITEM_SHARE = 0.8;
/** Fewer blocks than this are too few to call a file a notes file by that share. */
const NOTES_ITEM_MIN = 3;
/** The title of a notes file. Weaker note tests count only under such a title. */
const NOTES_TITLE = /^(?:(?:end|foot|chapter )?notes?|notas|anmerkungen|endnoten|fu(?:ß|ss)noten|noten|примечания)(?!\p{L})/iu;
const NUMERIC_TABLE_CELLS = 12;
const NUMERIC_TABLE_SHARE = 0.6;
const LONG_INLINE_CODE = 40;

interface InlineStyle {
	display: string;
	float: string;
	visibility: string;
	whiteSpace: string;
}

interface Host {
	el: HTMLElement;
	lang: string;
	footnote: boolean;
	heading: boolean;
	verse: boolean;
}

function lower(el: Element): string {
	return (el.localName || el.tagName || "").toLowerCase();
}

function parseStyle(el: Element): InlineStyle | null {
	const style = el.getAttribute("style");
	if (!style) return null;
	const out: InlineStyle = { display: "", float: "", visibility: "", whiteSpace: "" };
	for (const decl of style.split(";")) {
		const colon = decl.indexOf(":");
		if (colon < 0) continue;
		const name = decl.slice(0, colon).trim().toLowerCase();
		const value = decl.slice(colon + 1).replace(/!\s*important/i, "").trim().toLowerCase();
		if (name === "display") out.display = value;
		else if (name === "float") out.float = value;
		else if (name === "visibility") out.visibility = value;
		else if (name === "white-space") out.whiteSpace = value;
	}
	return out;
}

function hasToken(el: Element, attr: string, set: Set<string>): boolean {
	const value = el.getAttribute(attr);
	if (!value) return false;
	for (const token of value.toLowerCase().split(/\s+/)) {
		if (token && set.has(token)) return true;
	}
	return false;
}

function contains(outer: Node, inner: Node): boolean {
	return outer === inner || outer.contains(inner);
}

function trimmedText(el: Element): string {
	return (el.textContent ?? "").replace(/\s+/g, " ").trim();
}

function isFootnoteEl(el: Element): boolean {
	return hasToken(el, "role", FOOTNOTE_ROLES) || hasToken(el, "data-tmr-epub-type", FOOTNOTE_TYPES);
}

function isNumericTable(table: Element): boolean {
	const cells = table.querySelectorAll("td, th");
	if (cells.length <= NUMERIC_TABLE_CELLS) return false;
	let bare = 0;
	for (let i = 0; i < cells.length; i++) {
		if (!IS_LETTER.test(cells[i].textContent ?? "")) bare++;
	}
	return bare / cells.length > NUMERIC_TABLE_SHARE;
}

/** Rejections that do not depend on the text around the element. */
function rejectedAlways(el: Element, tag: string, style: InlineStyle | null): boolean {
	if (REJECT_TAGS.has(tag)) return true;
	if (el.hasAttribute("hidden") || el.hasAttribute("data-epub-sr-only")) return true;
	if (style && (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse")) return true;
	if (hasToken(el, "class", REJECT_CLASSES)) return true;
	if (hasToken(el, "role", REJECT_ROLES) || hasToken(el, "data-tmr-epub-type", REJECT_TYPES)) return true;
	if (tag === "a" && hasToken(el, "class", CITATION_CLASS)) return true;
	if (tag === "pre" && (el.querySelector("code") || CODE_CLASS.test(el.getAttribute("class") ?? ""))) return true;
	if (tag === "code" && trimmedText(el).length > LONG_INLINE_CODE) return true;
	if (tag === "table" && isNumericTable(el)) return true;
	return false;
}
function isPreStyle(tag: string, style: InlineStyle | null, inherited: boolean): boolean {
	const ws = style?.whiteSpace ?? "";
	if (ws.startsWith("pre") || ws === "break-spaces") return true;
	if (ws === "normal" || ws === "nowrap") return false;
	return inherited || tag === "pre";
}

function isLowerLetter(ch: string): boolean {
	return ch.toLowerCase() === ch && ch.toUpperCase() !== ch;
}

/** Builds the blocks of one spine item in one document-order walk. */
class Extractor {
	readonly blocks: BlockDom[] = [];
	private readonly foreignLead: boolean[] = [];
	/** The lead passes only the weaker id test: an id on a wrapper or an empty anchor before it. */
	private readonly looseLead: boolean[] = [];
	private host: Host;
	private ids: Map<string, Element> | null = null;

	// The open block: one entry per UTF-16 unit of its text.
	private t: string[] = [];
	private n: (Text | null)[] = [];
	private o: number[] = [];
	/** The link the open block starts with, before any of its text. */
	private lead: Element | null = null;
	/** Note containers found by the backlink test: their later paragraphs belong to the note too. */
	private noteHomes: Element[] = [];
	/** Inline footnotes of the open block: read as blocks of their own once it is flushed. */
	private deferred: Array<{ el: Element; pre: boolean }> = [];

	// Separator waiting for the next kept character: 0 none, 1 space, 2 line break.
	private level = 0;
	/** A DOM character that is exactly the separator, so it can map one to one. */
	private candNode: Text | null = null;
	private candOff = 0;
	/** The line break came from a <br>, where a hyphen at the line end may join a word. */
	private brJoin = false;
	/** A mark was left out right after the pending space: "shown [12], it" loses that space. */
	private dropGap = false;

	constructor(private readonly root: Element, private readonly spine: number, bookLang: string | null) {
		let lang = normaliseLang(root.getAttribute("lang"));
		if (lang === "und") lang = normaliseLang(bookLang);
		this.host = {
			el: root as HTMLElement,
			lang,
			footnote: isFootnoteEl(root),
			heading: false,
			verse: false,
		};
	}

	run(): BlockDom[] {
		this.visitChildren(this.root, isPreStyle(lower(this.root), parseStyle(this.root), false));
		this.flush();
		this.markNotesItem();
		return this.blocks;
	}

	private visitChildren(parent: Node, pre: boolean): void {
		const kids = parent.childNodes;
		for (let i = 0; i < kids.length; i++) {
			const node = kids[i];
			if (node.nodeType === TEXT) this.addText(node as Text, pre);
			else if (node.nodeType === ELEMENT) this.visitElement(node as Element, pre);
		}
	}

	private visitElement(el: Element, pre: boolean): void {
		const tag = lower(el);
		if (tag === "br") {
			this.lineBreak(true);
			return;
		}
		if (tag === "img") {
			this.image(el);
			return;
		}
		const style = parseStyle(el);
		const boundaryTag = BOUNDARY_TAGS.has(tag);
		if (rejectedAlways(el, tag, style) || (!boundaryTag && this.rejectedHere(el, tag))) {
			if (boundaryTag) this.flush();
			else if (this.level === 1) this.dropGap = true;
			if (!boundaryTag) this.noteLead(tag === "a" && el.hasAttribute("href") ? el : el.querySelector("a[href]"));
			return;
		}
		const display = style?.display ?? "";
		const innerPre = isPreStyle(tag, style, pre);
		if (!boundaryTag && isFootnoteEl(el)) {
			// An inline note must not cut its sentence in two: it becomes a block after this one.
			if (this.level === 1) this.dropGap = true;
			this.deferred.push({ el, pre: innerPre });
			return;
		}
		if (boundaryTag) {
			this.flush();
			const outer = this.host;
			this.host = this.hostFor(el, tag, outer);
			this.visitChildren(el, innerPre);
			this.flush();
			this.host = outer;
			return;
		}
		if (tag === "a" && el.hasAttribute("href")) this.noteLead(el);
		// A floated or very short block-display wrapper is a source drop cap, which the reader
		// flattens in openers: reading it as a line of its own would make the two DOMs differ.
		const lineLike = BLOCK_DISPLAYS.has(display) && (!style?.float || style.float === "none")
			&& Array.from(trimmedText(el)).length > 2;
		const gap = !lineLike && GAP_DISPLAYS.has(display);
		if (lineLike) this.lineBreak(false);
		else if (gap) this.gap();
		this.visitChildren(el, innerPre);
		if (lineLike) this.lineBreak(false);
		else if (gap) this.gap();
	}

	private hostFor(el: Element, tag: string, outer: Host): Host {
		let lang = outer.lang;
		const own = el.getAttribute("lang");
		if (own !== null) {
			const tagged = normaliseLang(own);
			if (tagged !== "und") lang = tagged;
		}
		return {
			el: el as HTMLElement,
			lang,
			footnote: outer.footnote || isFootnoteEl(el),
			heading: outer.heading || HEADING_TAGS.has(tag) || hasToken(el, "role", HEADING_ROLE)
				|| hasToken(el, "data-tmr-epub-type", HEADING_TYPES),
			verse: outer.verse || tag === "pre" || hasToken(el, "class", VERSE_CLASSES)
				|| hasToken(el, "data-tmr-epub-type", VERSE_TYPES),
		};
	}

	/** Note marks, which depend on the text just before them. */
	private rejectedHere(el: Element, tag: string): boolean {
		if (tag === "sup") {
			if (el.querySelector("a[href]")) return true;
			if (el.closest("a[href]")) return false;
			if (!SUP_MARK.test(trimmedText(el))) return false;
			// Exponents: 10^6, mc^2.
			const prev = this.level ? "" : this.t[this.t.length - 1] ?? "";
			if (/\d/.test(prev)) return false;
			const word = this.trailingLetters();
			return word === 0 || word > 2;
		}
		if (tag === "a") {
			const href = el.getAttribute("href");
			if (href === null || URL_SCHEME.test(href)) return false;
			const text = trimmedText(el);
			if (!LINK_MARK.test(text)) return false;
			if (el.querySelector("sup") || text.startsWith("[") || text.startsWith("(")) return true;
			const prev = this.level ? "" : this.t[this.t.length - 1] ?? "";
			return prev !== "" && GLUED_AFTER.test(prev);
		}
		return false;
	}

	private trailingLetters(): number {
		if (this.level) return 0;
		let count = 0;
		for (let i = this.t.length - 1; i >= 0 && IS_LETTER.test(this.t[i]); i--) count++;
		return count;
	}

	private noteLead(link: Element | null): void {
		if (link && !this.lead && this.t.length === 0) this.lead = link;
	}

	private image(el: Element): void {
		if (this.t.length > 0 || el.parentNode !== this.host.el) return;
		const alt = (el.getAttribute("alt") ?? "").trim();
		if (!ALT_CAPITAL.test(alt)) return;
		for (let i = 0; i < alt.length; i++) this.emit(alt[i], null, 0);
	}

	private addText(node: Text, pre: boolean): void {
		const data = node.data;
		for (let i = 0; i < data.length; i++) {
			const ch = data[i];
			if (DROPPED.has(ch)) continue;
			if (pre && (ch === "\n" || ch === "\r")) {
				this.preLine(ch === "\n" ? node : null, i);
			} else if (SPACES.has(ch)) {
				this.space(ch === " " ? node : null, i);
			} else {
				this.emit(ch, node, i);
			}
		}
	}

	private space(node: Text | null, off: number): void {
		this.dropGap = false;
		if (this.level === 0) {
			this.level = 1;
			this.candNode = node;
			this.candOff = off;
		} else if (this.level === 1 && !this.candNode && node) {
			this.candNode = node;
			this.candOff = off;
		}
	}

	private preLine(node: Text | null, off: number): void {
		if (this.level < 2 || (!this.candNode && node)) {
			this.level = 2;
			this.candNode = node;
			this.candOff = off;
		}
	}

	private lineBreak(fromBr: boolean): void {
		if (this.level < 2) {
			this.level = 2;
			this.candNode = null;
		}
		if (fromBr) this.brJoin = true;
	}

	private gap(): void {
		if (this.level === 0) {
			this.level = 1;
			this.candNode = null;
		}
	}

	private emit(ch: string, node: Text | null, off: number): void {
		const len = this.t.length;
		if (len > 0 && this.level > 0) {
			const last = this.t[len - 1];
			const joins = this.level === 2 && this.brJoin && !this.host.verse
				&& (last === "-" || last === "\u2010") && len > 1 && IS_LETTER.test(this.t[len - 2])
				&& isLowerLetter(ch);
			// The space before a mark that was left out does not belong before punctuation.
			const gapless = this.level === 1 && this.dropGap && CLOSING.test(ch);
			if (gapless) {
				this.level = 0;
			} else if (joins) {
				// "exam-<br>ple": the hyphen only marked the line end.
				this.t.pop();
				this.n.pop();
				this.o.pop();
			} else {
				this.push(this.level === 2 ? "\n" : " ", this.candNode, this.candOff);
			}
		}
		this.level = 0;
		this.candNode = null;
		this.brJoin = false;
		this.dropGap = false;
		this.push(ch, node, off);
	}

	private push(ch: string, node: Text | null, off: number): void {
		this.t.push(ch);
		this.n.push(node);
		this.o.push(node ? off : 0);
	}

	private remove(start: number, end: number): void {
		this.t.splice(start, end - start);
		this.n.splice(start, end - start);
		this.o.splice(start, end - start);
	}

	private flush(): void {
		this.flushText();
		const list = this.deferred;
		if (!list.length) return;
		this.deferred = [];
		for (const d of list) {
			const outer = this.host;
			this.host = this.hostFor(d.el, lower(d.el), outer);
			this.visitChildren(d.el, d.pre);
			this.flush();
			this.host = outer;
		}
	}

	private flushText(): void {
		const host = this.host;
		const lead = this.lead;
		this.level = 0;
		this.candNode = null;
		this.brJoin = false;
		this.dropGap = false;
		this.lead = null;
		if (this.t.length === 0) return;

		if (lower(host.el) !== "pre") this.dropCitations();
		let s = 0;
		while (s < this.t.length && (this.t[s] === " " || this.t[s] === "\n")) s++;
		this.remove(0, s);
		let e = this.t.length;
		while (e > 0 && (this.t[e - 1] === " " || this.t[e - 1] === "\n")) e--;
		this.remove(e, this.t.length);

		const text = this.t.join("");
		const runs = this.compress();
		this.t = [];
		this.n = [];
		this.o = [];
		if (!HAS_WORD.test(text)) return;

		const index = this.blocks.length;
		this.blocks.push({
			spine: this.spine,
			key: "b" + String(index),
			text,
			lang: host.lang,
			heading: host.heading,
			verse: host.verse,
			// A heading that links back to a contents list is a chapter title, not a note.
			skipped: host.footnote || this.inNote(host.el) || (!host.heading && this.backlinked(lead, host.el)) ? "footnote" : null,
			runs,
			el: host.el,
		});
		const foreign = !host.heading && this.isForeignMarker(lead);
		const strict = foreign && this.isNoteTarget(lead, host.el);
		this.foreignLead.push(strict);
		this.looseLead.push(foreign && !strict && this.isLooseNoteTarget(lead, host.el));
	}

	/** `[12]` that the reader did not turn into a citation link. */
	private dropCitations(): void {
		const text = this.t.join("");
		CITATION.lastIndex = 0;
		const hits: Array<[number, number]> = [];
		let m: RegExpExecArray | null;
		while ((m = CITATION.exec(text))) {
			const end = m.index + m[0].length;
			const prev = m.index > 0 ? text.charAt(m.index - 1) : "";
			const next = text.charAt(end);
			// "claim[3]", "1850.[3]" or "shown [3]." is a citation; "Matrix [1, 2] is" is content.
			const glued = prev !== "" && prev !== " " && prev !== "\n";
			if (glued || next === "" || /[.,;:!?)\]]/.test(next)) hits.push([m.index, end]);
		}
		for (let i = hits.length - 1; i >= 0; i--) {
			const [start, end] = hits[i];
			this.remove(start, end);
			const next = this.t[start];
			if (start > 0 && this.t[start - 1] === " " && (next === undefined || next === " " || /[.,;:!?)\]]/.test(next))) {
				this.remove(start - 1, start);
			}
		}
	}

	private compress(): TextRun[] {
		const runs: TextRun[] = [];
		let cur: TextRun | null = null;
		for (let i = 0; i < this.t.length; i++) {
			const node = this.n[i];
			const off = this.o[i];
			const fits = cur !== null && (node === null
				? cur.node === null
				: cur.node === node && cur.nodeStart + (cur.end - cur.start) === off);
			if (fits && cur) {
				cur.end = i + 1;
			} else {
				cur = { node, nodeStart: node ? off : 0, start: i, end: i + 1 };
				runs.push(cur);
			}
		}
		return runs;
	}

	private idMap(): Map<string, Element> {
		if (!this.ids) {
			this.ids = new Map();
			const all = this.root.querySelectorAll("[id]");
			for (let i = 0; i < all.length; i++) {
				const id = all[i].getAttribute("id");
				if (id && !this.ids.has(id)) this.ids.set(id, all[i]);
			}
		}
		return this.ids;
	}

	private inNote(el: Element): boolean {
		return this.noteHomes.some((home) => contains(home, el));
	}

	/** A note body in the same file: it starts with a mark that links to a reference
	 *  that links back to this block. */
	private backlinked(lead: Element | null, el: HTMLElement): boolean {
		if (!lead) return false;
		if (hasToken(lead, "role", BACKLINK_ROLES) || hasToken(lead, "data-tmr-epub-type", BACKLINK_TYPES)) return true;
		if (!LEAD_MARK.test(trimmedText(lead))) return false;
		const href = lead.getAttribute("href") ?? "";
		if (!href.startsWith("#")) return false;
		const target = this.idMap().get(href.slice(1));
		if (!target) return false;
		// The link pair is symmetric; a note comes after its reference. A body paragraph that
		// opens with a reference mark links forward to the note instead.
		if (comparePaths(pointPath(target, 0), pointPath(el, 0)) > 0) return false;
		const ref = lower(target) === "a" && target.hasAttribute("href")
			? target
			: target.querySelector("a[href]") ?? target.closest("a[href]");
		if (!ref || contains(el, ref)) return false;
		const back = ref.getAttribute("href") ?? "";
		if (!back.startsWith("#")) return false;
		const home = this.idMap().get(back.slice(1));
		if (!home || !(contains(el, home) || contains(home, el))) return false;
		if (home !== el && home !== this.root && contains(home, el) && !home.querySelector(HEADING_SELECTOR)) {
			this.noteHomes.push(home);
		}
		return true;
	}

	private isForeignMarker(lead: Element | null): boolean {
		if (!lead) return false;
		const href = lead.getAttribute("href") ?? "";
		if (!href || href.startsWith("#") || URL_SCHEME.test(href)) return false;
		return FOREIGN_MARK.test(trimmedText(lead));
	}

	/** The block can be the target of a note reference: it, its lead link, or a wrapper it opens has an id. */
	private isNoteTarget(lead: Element | null, el: Element): boolean {
		if (!lead) return false;
		if (lead.hasAttribute("id") || el.hasAttribute("id")) return true;
		const parent = el.parentElement;
		return !!parent && parent !== this.root && parent.hasAttribute("id") && parent.querySelector("a[href]") === lead;
	}

	/** Older and Calibre books: the id sits on an inline wrapper of the lead (<sup id>, <span id>),
	 *  or on an empty anchor just before it (<a id="n1"></a><a href="ch1.xhtml#r1">1.</a>).
	 *  Verse ids look the same, so this counts only in a file with a notes title. */
	private isLooseNoteTarget(lead: Element | null, el: Element): boolean {
		if (!lead || !contains(el, lead)) return false;
		for (let node: Element | null = lead; node && node !== el; node = node.parentElement) {
			if (node !== lead && node.hasAttribute("id")) return true;
			for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
				if (sib.hasAttribute("id") && trimmedText(sib) === "") return true;
			}
		}
		return false;
	}

	/** A heading with its own note reference into this file: a title page, not a notes title. */
	private hasOwnNote(el: Element): boolean {
		if (el.querySelector('[role~="doc-noteref"], [data-tmr-epub-type~="noteref"]')) return true;
		const links = el.querySelectorAll('a[href^="#"]');
		for (let i = 0; i < links.length; i++) {
			if (this.idMap().has((links[i].getAttribute("href") ?? "").slice(1))) return true;
		}
		return false;
	}

	/** A notes file: nearly every block opens with a mark that links into another file. */
	private markNotesItem(): void {
		let total = 0;
		let marked = 0;
		let notes = 0;
		// Titled as notes by its first heading: a chapter that ends with its own "Notes" is still a chapter.
		const first = this.blocks.find((b) => b.heading);
		const titled = !!first && NOTES_TITLE.test(trimmedText(first.el));
		this.blocks.forEach((b, i) => {
			if (b.heading) return;
			total++;
			if (this.foreignLead[i] || (titled && this.looseLead[i])) marked++;
			if (b.skipped) notes++;
		});
		if (total === 0) return;
		// A notes file, or a file with nothing but notes: its title alone ("Notes") is not worth reading.
		// A short file counts only under a notes title, and only when every note is marked.
		if ((total >= NOTES_ITEM_MIN || (titled && marked === total)) && marked / total >= NOTES_ITEM_SHARE) {
			for (const b of this.blocks) b.skipped = "footnote";
		} else if (notes === total) {
			for (const b of this.blocks) {
				if (!(b.heading && this.hasOwnNote(b.el))) b.skipped = "footnote";
			}
		}
	}
}
/** The speakable blocks of one `.tmr-spine-item`, in document order. */
export function extractBlocks(root: Element, spine: number, bookLang: string | null): BlockDom[] {
	// The slide animation clones the content; its copies are never read.
	if (root.closest(".tmr-slide-copy")) return [];
	return new Extractor(root, spine, bookLang).run();
}

interface CacheEntry {
	spine: number;
	bookLang: string | null;
	childCount: number;
	blocks: BlockDom[];
}

const blockCache = new WeakMap<HTMLElement, CacheEntry>();

function runFits(run: TextRun | null): boolean {
	return !!run && !!run.node && run.node.data.length >= run.nodeStart + (run.end - run.start);
}

/** Every run still fits its node: a split or replaced text node anywhere makes the entry stale. */
function stillValid(root: HTMLElement, entry: CacheEntry): boolean {
	if (root.childNodes.length !== entry.childCount) return false;
	for (const block of entry.blocks) {
		if (!contains(root, block.el)) return false;
		for (const run of block.runs) {
			if (run.node && (!run.node.parentNode || !runFits(run))) return false;
		}
	}
	return true;
}

/** `extractBlocks`, cached per root and re-extracted when the DOM has moved on. */
export function blocksFor(root: HTMLElement, spine: number, bookLang: string | null): BlockDom[] {
	const entry = blockCache.get(root);
	if (entry && entry.spine === spine && entry.bookLang === bookLang && stillValid(root, entry)) return entry.blocks;
	const blocks = extractBlocks(root, spine, bookLang);
	blockCache.set(root, { spine, bookLang, childCount: root.childNodes.length, blocks });
	return blocks;
}

export function forgetBlocks(root: HTMLElement): void {
	blockCache.delete(root);
}

/* ── Text offsets to DOM ──────────────────────────────────────────────────── */

let graphemes: Intl.Segmenter | null | undefined;

function graphemeSegmenter(): Intl.Segmenter | null {
	if (graphemes === undefined) {
		try {
			graphemes = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
		} catch {
			graphemes = null;
		}
	}
	return graphemes;
}

const GRAPHEME_WINDOW = 32;

/** Moves `at` out of the middle of a grapheme: back to its start, or on to its end. */
function snapToGrapheme(text: string, at: number, forward: boolean): number {
	if (at <= 0 || at >= text.length) return at;
	const seg = graphemeSegmenter();
	if (!seg) {
		const high = text.charCodeAt(at - 1);
		const inPair = high >= 0xd800 && high <= 0xdbff;
		return inPair ? (forward ? at + 1 : at - 1) : at;
	}
	const from = Math.max(0, at - GRAPHEME_WINDOW);
	for (const part of seg.segment(text.slice(from, at + GRAPHEME_WINDOW))) {
		const a = from + part.index;
		const b = a + part.segment.length;
		if (a >= at) break;
		if (at < b) return forward ? b : a;
	}
	return at;
}

function attached(block: BlockDom, node: Text, offset: number): boolean {
	return contains(block.el, node) && node.data.length >= offset;
}

/** The DOM range of `block.text[start, end)`, trimmed to the real characters inside it. */
export function rangeOf(block: BlockDom, start: number, end: number): Range | null {
	const len = block.text.length;
	let s = snapToGrapheme(block.text, Math.max(0, Math.min(start, len)), false);
	let e = snapToGrapheme(block.text, Math.max(0, Math.min(end, len)), true);
	if (e <= s) return null;

	const runs = block.runs;
	// Runs are in text order and touch: a binary search finds the first run that ends after s.
	let lo = 0;
	let hi = runs.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (runs[mid].end <= s) lo = mid + 1;
		else hi = mid;
	}
	let first = -1;
	for (let i = lo; i < runs.length; i++) {
		const run = runs[i];
		if (run.end <= s || !run.node) continue;
		s = Math.max(s, run.start);
		if (s >= e) return null;
		first = i;
		break;
	}
	if (first < 0) return null;
	const startRun = runs[first];
	const startNode = startRun.node;
	if (!startNode) return null;
	const startOff = startRun.nodeStart + (s - startRun.start);
	// Runs are in text order: the end run is the last run with a node that starts before e. Walk on from
	// the start run, which is one of them, so a short range does not pass every run to the block's end.
	let last = first;
	for (let i = first + 1; i < runs.length && runs[i].start < e; i++) {
		if (runs[i].node) last = i;
	}
	const endRun = runs[last];
	const endNode = endRun.node;
	if (!endNode) return null;
	e = Math.min(e, endRun.end);
	const endOff = endRun.nodeStart + (e - endRun.start);
	if (e <= s) return null;
	if (!attached(block, startNode, startOff) || !attached(block, endNode, endOff)) return null;
	try {
		const range = block.el.ownerDocument.createRange();
		range.setStart(startNode, startOff);
		range.setEnd(endNode, endOff);
		return range;
	} catch {
		return null;
	}
}

/* ── DOM to text offsets ──────────────────────────────────────────────────── */

function childIndex(child: Node): number {
	let i = 0;
	for (let n = child.previousSibling; n; n = n.previousSibling) i++;
	return i;
}

/** A boundary point as child indices from the top of its tree, then the offset.
 *  Built by hand: compareDocumentPosition is wrong for some text nodes under linkedom. */
function pointPath(node: Node, offset: number): number[] {
	const path = [offset];
	for (let n: Node = node; n.parentNode; n = n.parentNode) path.push(childIndex(n));
	return path.reverse();
}

/** Boundary-point order: < 0 when a comes first. A shorter equal prefix is the earlier point. */
function comparePaths(a: readonly number[], b: readonly number[]): number {
	const len = Math.min(a.length, b.length);
	for (let i = 0; i < len; i++) {
		if (a[i] !== b[i]) return a[i] - b[i];
	}
	return a.length - b.length;
}

interface FlatRun {
	block: number;
	run: TextRun;
	node: Text;
	first: boolean;
}

const flatCache = new WeakMap<readonly BlockDom[], FlatRun[]>();

function flatRuns(blocks: readonly BlockDom[]): FlatRun[] {
	const cached = flatCache.get(blocks);
	if (cached) return cached;
	const flat: FlatRun[] = [];
	blocks.forEach((block, b) => {
		let first = true;
		for (const run of block.runs) {
			if (!run.node) continue;
			flat.push({ block: b, run, node: run.node, first });
			first = false;
		}
	});
	// An inline footnote's block comes after its host block but sits inside it: search in DOM order.
	const paths = new Map(flat.map((f) => [f, pointPath(f.node, f.run.nodeStart)]));
	flat.sort((a, b) => comparePaths(paths.get(a) ?? [], paths.get(b) ?? []));
	flatCache.set(blocks, flat);
	return flat;
}

/** The block character at a DOM point. A point in skipped or decorative content gives
 *  the next real character after it. Null outside every block. */
export function positionOf(blocks: readonly BlockDom[], node: Node, offset: number): { blockKey: string; char: number } | null {
	if (!blocks.length) return null;
	// Inside the spine item, also between blocks or in skipped content: the next real character.
	const spineRoot = blocks[0].el.closest(".tmr-spine-item");
	if (spineRoot ? !contains(spineRoot, node) : !blocks.some((b) => contains(b.el, node))) return null;
	const flat = flatRuns(blocks);
	const point = pointPath(node, offset);
	// Last run that starts at or before the point.
	let lo = 0;
	let hi = flat.length - 1;
	let at = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const f = flat[mid];
		if (comparePaths(pointPath(f.node, f.run.nodeStart), point) <= 0) {
			at = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	if (at >= 0) {
		const f = flat[at];
		const len = f.run.end - f.run.start;
		if (f.node === node && offset < f.run.nodeStart + len) {
			return { blockKey: blocks[f.block].key, char: f.run.start + (offset - f.run.nodeStart) };
		}
	}
	const next = flat[at + 1];
	if (!next) return null;
	const block = blocks[next.block];
	// Before the first real character of the block it is in: the block start (synthetic capital included).
	const char = next.first && contains(block.el, node) ? 0 : next.run.start;
	return { blockKey: block.key, char };
}

/** The first rectangle of a range that has an area. */
export function firstRect(range: Range): DOMRect | null {
	const rects = range.getClientRects();
	for (let i = 0; i < rects.length; i++) {
		const r = rects[i];
		if (r.width > 0 && r.height > 0) return r;
	}
	return null;
}
