import JSZip from "jszip";
import markdownIt from "markdown-it";
import type { Env, MarkdownIt, StateBlock, StateCore, StateInline, Token } from "markdown-it";
import footnote from "markdown-it-footnote";
import mark from "markdown-it-mark";

/** What the converter reads from the vault. main.ts passes Obsidian calls; tests pass fakes.
 *  It reads embedded notes only: a picture is never read (A16). */
export interface NoteSource {
	/** Vault path of a link target seen from the note, or null when it does not resolve. */
	resolve(link: string): string | null;
	readText(path: string): Promise<string>;
}

/** A note as an EPUB archive. The archive lists each picture but holds none of them. */
export interface NoteEpub {
	zip: JSZip;
	/** The vault path of each picture, by its href in the archive (`images/img-N.ext`). */
	pictures: Map<string, string>;
}

const UNSPOKEN = "tmr-unspoken";
// Obsidian reads properties only from a `---` block at the very start, closed by `---` or `...`.
const FRONTMATTER = /^---[ \t]*\n(?:[\s\S]*?\n)?(?:---|\.\.\.)[ \t]*(?:\n|$)/;
const WEB = /^\s*https?:\/\//i;
const HOST = /^\s*https?:\/\/(?:[^@/?#\s]*@)?([^/?#:\s]+)/i;
/** A web address in text; trailing punctuation is cut off by addressAt. */
const ADDRESS = /https?:\/\/[^\s<>"'`]+/gi;
/** Markers Markdown did not pair, and a footnote reference with no definition: shown, not spoken. */
const UNPAIRED = /~~|==|\[\[|\]\]|%%|\[\^[^\]\s]+\]/g;
/** A block marker that starts a line of text but did not make a block: a heading, bullet or quote
 *  marker, each with a task box or not, or a task box alone. Shown, not spoken. A number such as
 *  "2019." is never a marker here: it is a year, a date or an amount, and it is spoken. */
const LINE_MARKER = /^(?:(?:#{1,6}|[-*+>])[ \t]+(?:\[[ xX]\](?:[ \t]+|$))?|\[[ xX]\](?:[ \t]+|$))/;
/** A number and a task box at the start of a line of text: the number (group 1) is spoken, the box (group 2) is not. */
const NUMBER_BOX = /^(\d{1,9}[.)][ \t]+)(\[[ xX]\](?:[ \t]+|$))/;
/** Link text that is an address between `++`, as Readwise writes it: space before, address, space after. */
const PLUS_ADDRESS = /^(\s*)\+\+(https?:\/\/[^\s<>"'`]+?)\+\+(\s*)$/i;
/** In the text of raw HTML: an address (group 1) or an unpaired marker. */
const HTML_TEXT_RULES = new RegExp(`(${ADDRESS.source})|${UNPAIRED.source}`, "gi");
const WIKILINK = /(!?)\[\[([^[\]\n]+)\]\]/y;
// Obsidian's rule: no space after the opening `$`, none before the closing one, and no digit after it.
const INLINE_MATH = /\$([^\s$`](?:[^$\n`]*[^\s$\\`])?)\$(?!\d)/y;
// Built at runtime: the type library targets ES6, which has no property escapes.
const TAG = new RegExp("(^|\\s)#([\\p{L}\\p{N}_/-]+)", "gu");
const BLOCK_ID = /(^|[ \t])\^[A-Za-z0-9-]+[ \t]*$/;
const CALLOUT = /^\[!([A-Za-z0-9_-]+)\][+-]?(?:[ \t]+|$)/;
const TASK = /^\[(.)\](?:[ \t]+|$)/;
// One to three words and a colon, as in "URL:" or "Source link:".
const LABEL = /^\s*[^\s:]+(?:\s+[^\s:]+){0,2}:\s*$/;
const FORMATTING = new Set(["strong_open", "strong_close", "em_open", "em_close", "s_open", "s_close", "mark_open", "mark_close"]);
/** The picture types Obsidian shows. */
const IMAGE_TYPES = new Map([["avif", "image/avif"], ["bmp", "image/bmp"], ["gif", "image/gif"], ["jpeg", "image/jpeg"],
	["jpg", "image/jpeg"], ["png", "image/png"], ["svg", "image/svg+xml"], ["webp", "image/webp"]]);
// A width, or a width and a height, after the last bar: `|200`, `|100x60`.
const SIZE = /(?:^|\|)\s*\d+(?:x\d+)?\s*$/;
// Any scheme ("https:", "data:") or a protocol-relative address: not a file in the vault.
const SCHEME = /^\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
/** A document ends before a level-1 or level-2 heading once it holds this much source text... */
const DOC_MIN = 12000;
/** ...and the piece that would start the next one holds at least this much. */
const PIECE_MIN = 3000;
/** The source characters repeated embeds may inline in all, at least: twice the note's own length when that is more. */
const EMBED_BUDGET = 500000;

/** Raw HTML tags kept, without their attributes. */
const HTML_KEPT = new Set(["p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "strong", "b",
	"em", "i", "u", "s", "del", "mark", "sub", "sup", "code", "pre", "kbd", "small", "cite", "q", "abbr", "table", "thead",
	"tbody", "tfoot", "tr", "th", "td", "caption", "dl", "dt", "dd"]);
/** Raw HTML elements removed with everything inside them. */
const HTML_DROPPED = new Set(["script", "style", "iframe", "template", "textarea", "noscript", "object", "embed", "svg",
	"math", "select", "head", "title"]);
const HTML_VOID = new Set(["br", "hr"]);
/** Removed elements that have no content and no closing tag: only the tag goes. */
const HTML_DROPPED_VOID = new Set(["embed"]);
/** Kept tags after which raw HTML text starts a new line. */
const HTML_LINE = new Set(["p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "pre", "table", "thead",
	"tbody", "tfoot", "tr", "th", "td", "caption", "dl", "dt", "dd"]);
/** Removed tags that separate their text from the text around them ("<summary>S</summary>T"). */
const HTML_SEPARATING = new Set(["div", "section", "article", "aside", "header", "footer", "main", "nav", "details",
	"summary", "center", "figure", "figcaption", "address", "fieldset", "legend", "form"]);
const HTML_BLOCK_TAG = /<(?:p|hr|h[1-6]|ul|ol|li|blockquote|pre|table|thead|tbody|tfoot|tr|th|td|caption|dl|dt|dd)\b/;
// An attribute name never holds "<": a "<" starts the next tag, so a run of "<word" without ">" fails at once.
const HTML_TAG = /<(\/?)([A-Za-z][A-Za-z0-9-]*)((?:\s+[^\s"'>/=<]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/y;
const HTML_HREF = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

interface NoteDoc {
	href: string;
	tokens: Token[];
}

interface TocEntry {
	label: string;
	href: string;
	level: number;
	children: TocEntry[];
}

/** Where footnotes link to, known only once the note is split into documents. */
interface RenderContext {
	/** The document of each footnote definition, by its number. */
	defDocs: Map<number, string>;
	/** The document of each footnote reference, by its id. */
	refDocs: Map<string, string>;
}

/** A picture listed in the archive's manifest; its bytes stay in the vault. */
interface Asset {
	href: string;
	mediaType: string;
}

interface WikiRef {
	link: string;
	sub: string;
	alias: string | null;
}

/** A note embedded alone in its paragraph, at `at` (the paragraph_open). */
interface NoteEmbed {
	at: number;
	token: Token;
	path: string;
	ref: WikiRef;
}

/** A footnote block taken out of a token stream. */
interface Footnotes {
	body: Token[];
	/** Each definition, footnote_open to footnote_close, by its number. */
	defs: Map<number, Token[]>;
	open?: Token;
	close?: Token;
}

/** Raw HTML filter state, carried across the HTML tokens of one paragraph. */
interface HtmlState {
	/** The element being removed with its content, or "". */
	drop: string;
	depth: number;
	/** For each open `<a>`: whether it was kept. */
	anchors: boolean[];
	/** How many `<pre>` and `<code>` are open: their text is never rewritten. */
	code: number;
	/** Whether the next text starts a line. */
	line: boolean;
}

/** Translates a Markdown note into an in-memory EPUB archive, so the reader's EPUB
 *  path parses, renders, sanitises and anchors it unchanged. Reads, never writes. */
export async function markdownToEpubZip(text: string, title: string, source: NoteSource): Promise<NoteEpub> {
	const ctx: RenderContext = { defDocs: new Map(), refDocs: new Map() };
	const md = createParser(ctx);
	const env: Env = {};
	const src = preprocess(text);
	const tokens = md.parse(src, env);
	// The only reads: embedded notes. Then the pictures of the note and of what was inlined are listed.
	await embedNotes(md, tokens, source, src.length);
	const assets = listImages(tokens, source);
	placeMedia(tokens, source, assets);
	numberHeadings(tokens);
	const docs = splitDocuments(tokens, src);
	placeFootnotes(docs, ctx);
	const chapters = docs.map((d) => ({ href: d.href, html: renderDoc(md, d, title, env) }));
	const zip = packZip(title, chapters, Array.from(assets.values()), contents(docs, title));
	return { zip, pictures: new Map(Array.from(assets, ([path, a]) => [a.href, path])) };
}

/** Byte order mark, Windows and old Mac line ends, then the properties block. */
function preprocess(text: string): string {
	const src = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
	const fm = FRONTMATTER.exec(src);
	return fm ? src.slice(fm[0].length) : src;
}

function createParser(ctx: RenderContext): MarkdownIt {
	// A single line break is a break, as in Obsidian with "Strict line breaks" off.
	const md = markdownIt({ html: true, xhtmlOut: true, breaks: true, linkify: true }).use(footnote).use(mark);
	// Only addresses with a scheme become links: "readme.md" or "Node.js" stay words.
	md.linkify.set({ fuzzyLink: false, fuzzyEmail: false });
	// Every href is parsed as a link: only web links stay links, the others become their text.
	md.validateLink = () => true;
	// Only fences are code: indented text is read as Markdown (indentedText), and an indented
	// list line ends the paragraph or setext heading text above it (untilListLine).
	md.block.ruler.at("code", indentedText());
	for (const rule of md.block.ruler.__rules__) {
		if (rule.name === "paragraph" || rule.name === "lheading") md.block.ruler.at(rule.name, untilListLine(rule.fn), { alt: rule.alt });
	}
	md.block.ruler.before("fence", "md_comment", commentBlock);
	md.block.ruler.before("fence", "md_math_block", mathBlock, { alt: ["paragraph", "reference", "blockquote", "list"] });
	md.inline.ruler.before("link", "md_wikilink", wikilink);
	md.inline.ruler.before("link", "md_comment", commentInline);
	md.inline.ruler.before("link", "md_math", mathInline);
	md.core.ruler.before("text_join", "md_escaped", escapedMarkers);
	md.core.ruler.after("text_join", "md_obsidian", obsidianRules);

	const rules = md.renderer.rules;
	const esc = md.utils.escapeHtml;
	rules.md_wikilink = (t, i) => esc(t[i].content);
	rules.md_escaped = (t, i) => esc(t[i].content);
	rules.md_unspoken = (t, i) => `<span class="${UNSPOKEN}">${esc(t[i].content)}</span>`;
	rules.md_unspoken_open = () => `<span class="${UNSPOKEN}">`;
	rules.md_unspoken_close = () => "</span>";
	rules.md_math = (t, i) => `<code class="${UNSPOKEN}">${esc(t[i].content)}</code>`;
	rules.md_math_block = (t, i) => `<pre class="${UNSPOKEN}">${esc(t[i].content)}</pre>\n`;
	// placeMedia has turned every embed into a picture, a name or nothing.
	rules.md_embed = () => "";
	rules.image = (t, i) => `<img src="${esc(String(t[i].attrGet("src") ?? ""))}" alt="${esc(t[i].content)}" />`;
	rules.footnote_ref = (t, i) => {
		const { n, ref } = footnoteIds(t[i]);
		return `<sup><a href="${ctx.defDocs.get(n) ?? ""}#md-fn${n}" id="${ref}" role="doc-noteref">${n}</a></sup>`;
	};
	rules.footnote_block_open = () => '<section role="doc-endnotes"><hr /><ol>\n';
	rules.footnote_block_close = () => "</ol></section>\n";
	rules.footnote_open = (t, i) => `<li id="md-fn${footnoteIds(t[i]).n}">`;
	rules.footnote_anchor = (t, i) => {
		const { ref } = footnoteIds(t[i]);
		// \uFE0E keeps iOS from drawing the arrow as an emoji.
		return ` <a href="${ctx.refDocs.get(ref) ?? ""}#${ref}" role="doc-backlink">\u21a9\uFE0E</a>`;
	};
	return md;
}

/** The parts of `[[link#sub|alias]]`. In a table the bar is written `\|`. */
function parseWikilink(inner: string): WikiRef {
	const bar = /\\?\|/.exec(inner);
	const target = bar ? inner.slice(0, bar.index) : inner;
	const alias = bar ? inner.slice(bar.index + bar[0].length).trim() : null;
	const hash = target.indexOf("#");
	return {
		link: (hash < 0 ? target : target.slice(0, hash)).trim(),
		sub: hash < 0 ? "" : target.slice(hash + 1).trim(),
		alias: alias || null,
	};
}

/** A link to a note shows as text: the alias, else the name, with the heading it points to. */
function wikilinkText(inner: string): string {
	const { link, sub, alias } = parseWikilink(inner);
	if (alias) return alias;
	const name = (link.split("/").pop() ?? "").replace(/\.md$/i, "");
	// A block id is an address, not words.
	if (sub.startsWith("^")) return name;
	return [name, ...sub.split("#").map((s) => s.trim())].filter(Boolean).join(": ");
}

function lineText(state: StateBlock, line: number): string {
	return state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]);
}

/** Whether `line` is outside the container being parsed (a list item that has ended). */
function leftContainer(state: StateBlock, line: number): boolean {
	return state.sCount[line] < state.blkIndent && !state.isEmpty(line);
}

type BlockRule = (state: StateBlock, startLine: number, endLine: number, silent: boolean) => boolean;

/** Deeper than this, indented text is a plain paragraph: a bound for pathological indentation. */
const INDENT_DEPTH = 40;

/** In place of CommonMark's indented code: the lines it would take are parsed as Markdown
 *  with their common indentation removed, inside the block they are in. */
function indentedText(): BlockRule {
	let depth = 0;
	return (state, startLine, endLine, silent) => {
		if (state.afterReference && !silent) return false;
		if (state.sCount[startLine] - state.blkIndent < 4 || depth >= INDENT_DEPTH) return false;
		let last = startLine + 1;
		for (let line = last; line < endLine; line++) {
			if (state.isEmpty(line)) continue;
			if (state.sCount[line] - state.blkIndent < 4) break;
			last = line + 1;
		}
		if (silent) return true;
		let common = Infinity;
		for (let line = startLine; line < last; line++) if (!state.isEmpty(line)) common = Math.min(common, state.sCount[line]);
		const blkIndent = state.blkIndent;
		state.blkIndent = common;
		depth++;
		try {
			state.md.block.tokenize(state, startLine, last);
		} finally {
			depth--;
			state.blkIndent = blkIndent;
		}
		state.line = last;
		return true;
	};
}

// A list marker and a space: `-`, `*`, `+`, or one to nine digits with `.` or `)`.
const LIST_LINE = /^(?:[-*+]|\d{1,9}[.)])[ \t]/;

/** `rule` (paragraph or setext heading) with its text ending before a line indented four or more
 *  columns that starts with a list marker, where CommonMark would continue the text lazily. */
function untilListLine(rule: BlockRule): BlockRule {
	return (state, startLine, endLine, silent) => {
		if (silent) return rule(state, startLine, endLine, silent);
		// The lines the text can take, as markdown-it's paragraph loop sees them: up to a blank line or a
		// line that ends a paragraph. Stopping there keeps this linear in long lists.
		const terminators = state.md.block.ruler.getRules("paragraph");
		const parentType = state.parentType;
		state.parentType = "paragraph";
		let cut = endLine;
		for (let line = startLine + 1; line < endLine && !state.isEmpty(line); line++) {
			if (state.sCount[line] - state.blkIndent >= 4) {
				if (!LIST_LINE.test(lineText(state, line))) continue;
				cut = line;
				break;
			}
			if (state.sCount[line] >= 0 && terminators.some((r) => r(state, line, endLine, true))) break;
		}
		state.parentType = parentType;
		return rule(state, startLine, cut, silent);
	};
}

/** `%%` at the start of a block opens a comment that ends at a line ending in `%%`,
 *  or at the end of the note. A comment followed by text on its line is inline. */
function commentBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
	if (state.sCount[startLine] - state.blkIndent >= 4) return false;
	const first = lineText(state, startLine);
	if (!first.startsWith("%%")) return false;
	let line = startLine;
	let rest = first.slice(2);
	for (;;) {
		const close = rest.indexOf("%%");
		if (close >= 0) {
			if (rest.slice(close + 2).trim()) return false;
			break;
		}
		if (line + 1 >= endLine || leftContainer(state, line + 1)) break;
		rest = lineText(state, ++line);
	}
	if (!silent) state.line = line + 1;
	return true;
}

/** A `$$` maths block, shown as its source and never spoken. Unclosed, it is text. */
function mathBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
	if (state.sCount[startLine] - state.blkIndent >= 4) return false;
	const first = lineText(state, startLine).trimEnd();
	if (!first.startsWith("$$")) return false;
	const body: string[] = [];
	let line = startLine;
	let rest = first.slice(2);
	while (!(rest.endsWith("$$") && (line > startLine || rest.length >= 2))) {
		body.push(rest);
		if (++line >= endLine || leftContainer(state, line)) return false;
		rest = lineText(state, line).trimEnd();
	}
	body.push(rest.slice(0, -2));
	if (silent) return true;
	const t = state.push("md_math_block", "pre", 0);
	t.content = body.join("\n").trim();
	t.map = [startLine, line + 1];
	t.block = true;
	state.line = line + 1;
	return true;
}

/** `[[link]]` becomes its text; `![[link]]` becomes an embed token. */
function wikilink(state: StateInline, silent: boolean): boolean {
	const ch = state.src.charCodeAt(state.pos);
	if (ch !== 0x5b && ch !== 0x21) return false;
	WIKILINK.lastIndex = state.pos;
	const m = WIKILINK.exec(state.src);
	if (!m || state.pos + m[0].length > state.posMax) return false;
	if (!silent) {
		const t = state.push(m[1] ? "md_embed" : "md_wikilink", "", 0);
		t.content = m[1] ? m[2] : wikilinkText(m[2]);
	}
	state.pos += m[0].length;
	return true;
}

/** `%%comment%%` inside a paragraph; unclosed, it runs to the end of the paragraph. */
function commentInline(state: StateInline, _silent: boolean): boolean {
	const pos = state.pos;
	if (state.src.charCodeAt(pos) !== 0x25 || state.src.charCodeAt(pos + 1) !== 0x25) return false;
	const close = state.src.indexOf("%%", pos + 2);
	state.pos = close < 0 || close + 2 > state.posMax ? state.posMax : close + 2;
	return true;
}

/** `$x$` and `$$x$$` inside a paragraph. A `$` that does not follow Obsidian's rule is a dollar. */
function mathInline(state: StateInline, silent: boolean): boolean {
	const src = state.src;
	const pos = state.pos;
	if (src.charCodeAt(pos) !== 0x24) return false;
	let content: string;
	let end: number;
	if (src.startsWith("$$", pos)) {
		const close = src.indexOf("$$", pos + 2);
		if (close < 0 || close + 2 > state.posMax) return false;
		content = src.slice(pos + 2, close).trim();
		end = close + 2;
		if (!content || content.includes("`")) return false;
	} else {
		INLINE_MATH.lastIndex = pos;
		const m = INLINE_MATH.exec(src);
		if (!m || pos + m[0].length > state.posMax) return false;
		content = m[1];
		end = pos + m[0].length;
	}
	if (!silent) state.push("md_math", "code", 0).content = content;
	state.pos = end;
	return true;
}

/** Characters whose escape (`\#`) must not start a tag, task box, callout, block id, line marker
 *  or unpaired marker. */
const ESCAPED = new Set(["#", "[", "]", "^", "-", "*", "+", ">", "=", "~", "%"]);

/** An escaped character is that character (ruling 14): it gets a token of its own, so text_join does
 *  not merge it into the text the Obsidian rules read. */
function escapedMarkers(state: StateCore): void {
	for (const t of state.tokens) {
		for (const c of t.children ?? []) if (c.type === "text_special" && c.info === "escape" && ESCAPED.has(c.content)) c.type = "md_escaped";
	}
}

/** The Obsidian additions, on the finished token stream. Code tokens are never touched. */
function obsidianRules(state: StateCore): void {
	const tokens = state.tokens;
	for (let i = 0; i < tokens.length; i++) {
		if (tokens[i].type === "blockquote_open") callout(state, i);
	}
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		if (t.type === "list_item_open") {
			task(tokens, i);
			showItemParagraph(tokens, i);
		} else if (t.type === "html_block") {
			t.content = htmlBlock(t.content);
		} else if (t.type === "th_open" || t.type === "td_open") {
			// The alignment markdown-it writes as a style: no attribute comes from the note.
			t.attrs = t.attrs?.filter(([name]) => name !== "style") ?? null;
		} else if (t.type === "inline" && t.children) {
			const opener = tokens[i - 1]?.type ?? "";
			const ids = inlineRules(state, t.children, opener);
			const block = !ids.length ? undefined : opener === "heading_open" ? tokens[i - 1] : namedBlock(tokens, i, t.children.every(isBlank));
			if (block) nameBlock(block, ids);
		}
	}
	for (let i = 0; i < tokens.length; i++) {
		const kids = tokens[i + 1]?.children;
		// In a footnote the back link sits before the close: that paragraph stays to hold it.
		if (tokens[i].type === "paragraph_open" && kids && kids.every(isBlank) && tokens[i + 2].type === "paragraph_close") {
			tokens[i].hidden = tokens[i + 2].hidden = true;
		}
	}
}

/** Returns the block ids removed from the block's lines. */
function inlineRules(state: StateCore, kids: Token[], opener: string): string[] {
	const heading = opener === "heading_open";
	inlineHtml(state, kids);
	links(state, kids);
	addresses(state, kids);
	const ids = headingIds(kids, heading);
	sourceReferences(state, kids);
	// Headings and table cells are not lines of text.
	if (opener === "paragraph_open") lineMarkers(state, kids);
	tags(state, kids);
	if (!heading) {
		trimEnd(kids);
		labelAndAddress(state, kids);
	}
	unpaired(state, kids);
	return ids;
}

/** The ids of a block's lines; a heading keeps an id that is all its text, as its text. */
function headingIds(kids: Token[], heading: boolean): string[] {
	if (!heading) return lineIds(kids);
	const saved = kids.slice();
	const contents = kids.map((k) => k.content);
	const ids = lineIds(kids);
	if (!kids.every(isBlank)) return ids;
	replaceAll(kids, saved);
	saved.forEach((k, n) => { k.content = contents[n]; });
	return [];
}

/** Kept for `![[note#^id]]`, which finds the block by them. */
function nameBlock(block: Token, ids: string[]): void {
	const known: unknown = block.meta?.blockIds;
	const before = Array.isArray(known) ? known.filter((k): k is string => typeof k === "string") : [];
	block.meta = { ...block.meta, blockIds: [...before, ...ids.map((id) => id.toLowerCase())] };
}

/** The block a ` ^id` names: its paragraph, or the list item it starts. An id alone in its
 *  paragraph names the block before it, as Obsidian writes ids for quotes, tables and lists. */
function namedBlock(tokens: Token[], i: number, alone: boolean): Token | undefined {
	const open = tokens[i - 1];
	if (open?.type !== "paragraph_open") return undefined;
	const before = tokens[i - 2];
	if (before?.type === "list_item_open") return before;
	if (!alone || !before || before.level !== open.level) return open;
	if (before.nesting === 0) return before;
	for (let k = i - 3; k >= 0; k--) if (tokens[k].level === before.level && tokens[k].nesting === 1) return tokens[k];
	return open;
}

function isBreak(t: Token): boolean {
	return t.type === "softbreak" || t.type === "hardbreak";
}

function isBlank(t: Token): boolean {
	return isBreak(t) || ((t.type === "text" || t.type === "html_inline") && !t.content.trim());
}

function unspokenToken(state: StateCore, content: string): Token {
	const t = new state.Token("md_unspoken", "", 0);
	t.content = content;
	return t;
}

function textToken(state: StateCore, content: string): Token {
	const t = new state.Token("text", "", 0);
	t.content = content;
	return t;
}

/** `> [!type] Title`: the title goes into a bold first paragraph; without one, the type is the title. */
function callout(state: StateCore, i: number): void {
	const tokens = state.tokens;
	const kids = tokens[i + 2]?.children;
	const first = kids?.[0];
	const m = tokens[i + 1].type === "paragraph_open" && first?.type === "text" ? CALLOUT.exec(first.content) : null;
	if (!kids || !first || !m) return;
	const type = m[1].toLowerCase();
	// Not a "callout-" class: the preview takes those for notes.
	tokens[i].attrSet("class", "md-callout");
	tokens[i].attrSet("data-callout", type);
	first.content = first.content.slice(m[0].length);
	const br = kids.findIndex(isBreak);
	const title = kids.splice(0, br < 0 ? kids.length : br + 1).filter((k) => !isBreak(k));
	// An id on the title line names the whole callout.
	const ids = lineIds(title);
	if (ids.length) nameBlock(tokens[i], ids);
	if (title.every(isBlank)) title.splice(0, title.length, textToken(state, type[0].toUpperCase() + type.slice(1)));
	const level = tokens[i].level + 1;
	const open = new state.Token("paragraph_open", "p", 1);
	const inline = new state.Token("inline", "", 0);
	const close = new state.Token("paragraph_close", "p", -1);
	open.block = close.block = true;
	open.level = close.level = level;
	inline.level = level + 1;
	inline.children = [new state.Token("strong_open", "strong", 1), ...title, new state.Token("strong_close", "strong", -1)];
	tokens.splice(i + 1, 0, open, inline, close);
}

/** `- [ ]` is to do; any other single character in the brackets is done. No checkbox: reading never writes. */
function task(tokens: Token[], i: number): void {
	const first = tokens[i + 1]?.type === "paragraph_open" ? tokens[i + 2]?.children?.[0] : undefined;
	const m = first?.type === "text" ? TASK.exec(first.content) : null;
	if (!first || !m) return;
	first.content = first.content.slice(m[0].length);
	tokens[i].attrJoin("class", "md-task");
	tokens[i].attrSet("data-task", m[1] === " " ? "todo" : "done");
}

/** A tight list hides its paragraphs. In an item that holds a nested list the item's own
 *  text needs its paragraph back, or the reader cannot give it a paragraph id. */
function showItemParagraph(tokens: Token[], i: number): void {
	const level = tokens[i].level;
	let end = i + 1;
	let nested = false;
	for (; end < tokens.length && !(tokens[end].type === "list_item_close" && tokens[end].level === level); end++) {
		const t = tokens[end];
		if (t.level === level + 1 && (t.type === "bullet_list_open" || t.type === "ordered_list_open")) nested = true;
	}
	if (!nested) return;
	let shown = false;
	for (let k = i + 1; k < end; k++) {
		const t = tokens[k];
		if (t.level !== level + 1 || !t.hidden || (t.type !== "paragraph_open" && t.type !== "paragraph_close")) continue;
		t.hidden = false;
		shown = true;
	}
	// Its text is item text, without a paragraph's gap under it (styles.css).
	if (shown) tokens[i].attrJoin("class", "md-item-text");
}

function htmlBlock(html: string): string {
	const state: HtmlState = { drop: "", depth: 0, anchors: [], code: 0, line: true };
	const out = filterHtml(html, state) + closeAnchors(state);
	if (!out.trim()) return "";
	return HTML_BLOCK_TAG.test(out) ? out : `<p>${out.trim()}</p>\n`;
}

/** The HTML tokens of a paragraph share one state, so the text inside a removed element goes too. */
function inlineHtml(state: StateCore, kids: Token[]): void {
	if (!kids.some((k) => k.type === "html_inline")) return;
	const html: HtmlState = { drop: "", depth: 0, anchors: [], code: 0, line: true };
	const out: Token[] = [];
	for (const k of kids) {
		if (k.type === "html_inline") {
			k.content = filterHtml(k.content, html);
			out.push(k);
		} else if (!html.drop) {
			out.push(k);
		}
	}
	const rest = closeAnchors(html);
	if (rest) {
		const t = new state.Token("html_inline", "", 0);
		t.content = rest;
		out.push(t);
	}
	// Built once: a splice per removed token would make a long paragraph quadratic.
	replaceAll(kids, out);
}

/** A kept `<a>` left open would turn the rest of the page into a link. */
function closeAnchors(state: HtmlState): string {
	return "</a>".repeat(state.anchors.filter(Boolean).length);
}

/** Keeps the structure of raw HTML and nothing that can run or hide: see the lists above.
 *  A `<` that starts no tag becomes `&lt;`; entities stay as written. */
function filterHtml(html: string, state: HtmlState): string {
	let out = "";
	let pos = 0;
	while (pos < html.length) {
		const lt = html.indexOf("<", pos);
		if (!state.drop) out += htmlText(html.slice(pos, lt < 0 ? html.length : lt), state);
		if (lt < 0) break;
		const skipped = skipMarkup(html, lt);
		if (skipped >= 0) {
			pos = skipped;
			continue;
		}
		HTML_TAG.lastIndex = lt;
		const m = HTML_TAG.exec(html);
		if (!m) {
			if (!state.drop) {
				out += "&lt;";
				state.line = false;
			}
			pos = lt + 1;
			continue;
		}
		pos = lt + m[0].length;
		const name = m[2].toLowerCase();
		const tag = htmlTag(name, m[1] === "/", m[4] === "/", m[3], state);
		if (tag === "\n" || (tag && HTML_LINE.has(name))) state.line = true;
		out += tag;
	}
	return out;
}

/** The end of a comment, CDATA section, `<!DOCTYPE>` or `<?...?>` at `at`, or -1. Unclosed, it runs to the end. */
function skipMarkup(html: string, at: number): number {
	const ends: [string, string][] = [["<!--", "-->"], ["<![CDATA[", "]]>"], ["<?", "?>"], ["<!", ">"]];
	for (const [open, close] of ends) {
		if (!html.startsWith(open, at)) continue;
		const end = html.indexOf(close, at + open.length);
		return end < 0 ? html.length : end + close.length;
	}
	return -1;
}

function htmlTag(name: string, closing: boolean, selfClosing: boolean, attrs: string, state: HtmlState): string {
	if (state.drop) {
		if (name === state.drop && closing && --state.depth === 0) state.drop = "";
		else if (name === state.drop && !closing && !selfClosing) state.depth++;
		return "";
	}
	if (HTML_DROPPED.has(name)) {
		if (!closing && !selfClosing && !HTML_DROPPED_VOID.has(name)) {
			state.drop = name;
			state.depth = 1;
		}
		return "";
	}
	if (name === "a") {
		if (closing) return state.anchors.pop() ? "</a>" : "";
		if (selfClosing) return "";
		const h = HTML_HREF.exec(attrs);
		const href = (h ? h[1] ?? h[2] ?? h[3] : "").trim();
		const kept = WEB.test(href);
		state.anchors.push(kept);
		return kept ? `<a href="${href.replace(/"/g, "&quot;").replace(/</g, "&lt;")}">` : "";
	}
	if (!HTML_KEPT.has(name)) return HTML_SEPARATING.has(name) ? "\n" : "";
	if (HTML_VOID.has(name)) return closing ? "" : `<${name} />`;
	if (name === "pre" || name === "code") state.code = Math.max(0, state.code + (closing ? -1 : 1));
	return closing ? `</${name}>` : `<${name}>`;
}

/** Text of raw HTML outside code: an address shows its host, as a link unless it is inside one. */
function htmlText(text: string, state: HtmlState): string {
	if (state.code) return text;
	const inLink = state.anchors.some(Boolean);
	const plus = inLink ? PLUS_ADDRESS.exec(text) : null;
	const host = plus ? hostOf(plus[2]) : null;
	if (plus && host) {
		state.line = /\n[ \t]*$/.test(text);
		return `${plus[1]}<span class="${UNSPOKEN}">++</span>${host}<span class="${UNSPOKEN}">++</span>${plus[3]}`;
	}
	const rules = (t: string): string => t.replace(HTML_TEXT_RULES, (found: string, web?: string) => {
		if (!web) return `<span class="${UNSPOKEN}">${found}</span>`;
		const { address, rest } = addressAt(found);
		const host = hostOf(address);
		if (!host) return found;
		return (inLink ? host : `<a href="${address}">${host}</a>`) + rest;
	});
	const lines = text.split("\n").map((line, n) => {
		const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
		const start = n > 0 || state.line;
		const m = start ? LINE_MARKER.exec(line.slice(indent.length)) : null;
		const box = start && !m ? NUMBER_BOX.exec(line.slice(indent.length)) : null;
		if (box) return `${indent}${box[1]}<span class="${UNSPOKEN}">${box[2]}</span>${rules(line.slice(indent.length + box[0].length))}`;
		if (!m) return rules(line);
		return `${indent}<span class="${UNSPOKEN}">${m[0]}</span>${rules(line.slice(indent.length + m[0].length))}`;
	});
	if (text.trim()) state.line = /\n[ \t]*$/.test(text);
	else if (text.includes("\n")) state.line = true;
	return lines.join("\n");
}

/** The address in a match, without the punctuation that ends a sentence or an unopened bracket. */
function addressAt(found: string): { address: string; rest: string } {
	let address = found;
	for (;;) {
		const last = address[address.length - 1];
		const opening = { ")": "(", "]": "[", "}": "{" }[last] ?? "";
		const unopened = opening !== "" && address.split(last).length > address.split(opening).length;
		if (!unopened && !".,;:!?'*_~+".includes(last)) break;
		address = address.slice(0, -1);
	}
	return { address, rest: found.slice(address.length) };
}

/** The host a reader is shown for an address: lower case, without a leading "www.". */
function hostOf(address: string): string | null {
	const host = HOST.exec(address)?.[1].toLowerCase();
	return host ? host.replace(/^www\./, "") || host : null;
}

function closeOf(kids: Token[], open: number): number {
	for (let k = open + 1; k < kids.length; k++) if (kids[k].type === "link_close") return k;
	return -1;
}

/** Web links stay links; a link whose text is its own address shows only its host.
 *  Every other link (notes, files, obsidian://, mail) becomes its text, without ".md". */
function links(state: StateCore, kids: Token[]): void {
	// Built once: a splice per link would make a long paragraph quadratic.
	const out: Token[] = [];
	for (let k = 0; k < kids.length; k++) {
		const open = kids[k];
		if (open.type !== "link_open") {
			out.push(open);
			continue;
		}
		const close = closeOf(kids, k);
		// An unclosed link_open is dropped.
		if (close < 0) continue;
		const href = String(open.attrGet("href") ?? "");
		const inner = kids.slice(k + 1, close);
		const text = inner.map((c) => c.type === "text" || c.type === "md_escaped" ? c.content : "").join("");
		// Case counts: "Www.X.org" is a word as written, not an address (A12).
		const bare = (s: string): string => s.trim().replace(/\/$/, "");
		const address = open.markup === "linkify" || open.markup === "autolink" || text === href
			|| state.md.normalizeLink(text) === href
			// "www.example.com" for https://www.example.com: the address without its scheme.
			|| (WEB.test(href) && ["https://", "http://"].some((p) => bare(state.md.normalizeLink(p + text.trim())) === bare(href)));
		if (WEB.test(href)) {
			if (address) {
				open.meta = { ...open.meta, address: true };
				out.push(open, textToken(state, hostOf(text) ?? hostOf(href) ?? text), kids[close]);
			} else {
				for (let j = k; j <= close; j++) out.push(kids[j]);
			}
			k = close;
			continue;
		}
		const last = inner.filter((c) => c.type === "text").pop();
		// An address with a scheme (mailto:, obsidian://, file://) is shown as written, without "mailto:".
		// Any other link text loses ".md": `[Plan.md](Plan.md)` and `[Email.md](mailto:a@b.co)` show "Plan" and "Email".
		if (address && /^[a-z][a-z0-9+.-]*:/i.test(href)) {
			if (last) last.content = last.content.replace(/^mailto:/i, "");
		} else if (last) last.content = last.content.replace(/\.md$/i, "");
		// The link's text without the link; it is read again from here, as before.
		for (const c of inner) out.push(c);
		k = close;
	}
	replaceAll(kids, out);
}

/** An address still in text is shown and spoken as its host: inside a link as text, elsewhere
 *  as a link to the address. Code is never text, so never rewritten. */
function addresses(state: StateCore, kids: Token[]): void {
	const out: Token[] = [];
	let inLink = 0;
	for (const t of kids) {
		out.push(t);
		if (t.type === "link_open" || t.type === "link_close") inLink += t.nesting;
		else if (t.type === "html_inline") inLink += (t.content.match(/<a\s/g) ?? []).length - (t.content.match(/<\/a>/g) ?? []).length;
		if ((t.type !== "text" && t.type !== "md_wikilink") || !/https?:\/\//i.test(t.content)) continue;
		const plus = inLink > 0 && t.type === "text" ? PLUS_ADDRESS.exec(t.content) : null;
		const host = plus ? hostOf(plus[2]) : null;
		if (plus && host) {
			// Readwise's `[++address++](address)`: the ++ are shown, not spoken.
			t.content = plus[1];
			out.push(unspokenToken(state, "++"), textToken(state, host), unspokenToken(state, "++"), textToken(state, plus[3]));
			continue;
		}
		if (inLink > 0 || t.type === "md_wikilink") {
			t.content = t.content.replace(ADDRESS, (found) => {
				const { address, rest } = addressAt(found);
				return (hostOf(address) ?? address) + rest;
			});
			continue;
		}
		const text = t.content;
		let last = 0;
		for (const m of text.matchAll(ADDRESS)) {
			const { address } = addressAt(m[0]);
			const host = hostOf(address);
			const at = m.index ?? 0;
			if (!host) continue;
			const open = new state.Token("link_open", "a", 1);
			open.attrSet("href", state.md.normalizeLink(address));
			open.meta = { address: true };
			if (last === 0) t.content = text.slice(0, at);
			else out.push(textToken(state, text.slice(last, at)));
			out.push(open, textToken(state, host), new state.Token("link_close", "a", -1));
			last = at + address.length;
		}
		if (last) out.push(textToken(state, text.slice(last)));
	}
	replaceAll(kids, out);
}

/** `#tag` is spoken without its "#". Not a tag: a "#" after a letter ("C#", "issue#5"),
 *  in a link, or followed only by digits. A heading has tags too (ruling 11). */
function tags(state: StateCore, kids: Token[]): void {
	// Built once: a splice per tag would make a long paragraph quadratic.
	const out: Token[] = [];
	for (let k = 0; k < kids.length; k++) {
		const t = kids[k];
		if (t.type === "link_open") {
			const close = Math.max(k, closeOf(kids, k));
			for (let j = k; j <= close; j++) out.push(kids[j]);
			k = close;
			continue;
		}
		if (t.type !== "text" || !t.content.includes("#")) {
			out.push(t);
			continue;
		}
		// The token before, as the output has it.
		const lineStart = tagCanStart(out, out.length);
		const parts: Token[] = [];
		let last = 0;
		for (const m of t.content.matchAll(TAG)) {
			const at = (m.index ?? 0) + m[1].length;
			if ((at === 0 && !lineStart) || !/\D/.test(m[2])) continue;
			parts.push(textToken(state, t.content.slice(last, at)));
			const hash = new state.Token("md_unspoken", "", 0);
			hash.content = "#";
			parts.push(hash, textToken(state, m[2]));
			last = at + 1 + m[2].length;
		}
		if (!parts.length) {
			out.push(t);
			continue;
		}
		parts.push(textToken(state, t.content.slice(last)));
		for (const p of parts) out.push(p);
	}
	replaceAll(kids, out);
}

const OPENING = new Set(["strong_open", "em_open", "s_open", "mark_open"]);

/** Whether a tag can start at the start of `kids[k]`: after the line start or white space, also with
 *  bold, italic, a strike or a highlight opening between (a callout title is bold). */
function tagCanStart(kids: Token[], k: number): boolean {
	let j = k - 1;
	// Empty text is left where markdown-it took the markers out.
	while (j >= 0 && (OPENING.has(kids[j].type) || (kids[j].type === "text" && !kids[j].content))) j--;
	const t = kids[j];
	return !t || isBreak(t) || ((t.type === "text" || t.type === "md_unspoken") && /\s$/.test(t.content));
}

/** The last token before `end` that is not blank text. */
function lastBefore(kids: Token[], end: number): number {
	let j = end - 1;
	while (j >= 0 && kids[j].type === "text" && !kids[j].content.trim()) j--;
	return j;
}

/** ` ^id` at the end of a line is an address: removed, and a line that held only the id goes
 *  with its line break. Returns the ids, in reading order. Code is never text, so never an id. */
function lineIds(kids: Token[]): string[] {
	const ids: string[] = [];
	let end = kids.length;
	for (let start = end; start >= 0; start--) {
		if (start > 0 && !isBreak(kids[start - 1])) continue;
		const j = lastBefore(kids, end);
		const t = j >= start ? kids[j] : undefined;
		const m = t?.type === "text" ? BLOCK_ID.exec(t.content) : null;
		// An id needs a space before it, or the start of the line.
		if (t && m && !(m.index === 0 && !m[1] && j > start)) {
			t.content = t.content.slice(0, m.index);
			ids.unshift(m[0].trim().slice(1));
			// A line left empty goes with the break after it; the last line with the break before it.
			if (kids.slice(start, end).every(isBlank) && end - start < kids.length) {
				if (end < kids.length) kids.splice(start, end - start + 1);
				else kids.splice(start - 1, end - start + 1);
			}
		}
		end = start - 1;
	}
	return ids;
}

/** A block marker at the start of a line of a paragraph, also inside bold or italic, becomes an unspoken token;
 *  after a number only the task box does. */
function lineMarkers(state: StateCore, kids: Token[]): void {
	const out: Token[] = [];
	let lineStart = true;
	for (const t of kids) {
		if (lineStart && t.type === "text" && t.content) {
			const m = LINE_MARKER.exec(t.content);
			const box = m ? null : NUMBER_BOX.exec(t.content);
			const found = m ?? box;
			if (found) {
				const marker = new state.Token("md_unspoken", "", 0);
				marker.content = box ? box[2] : found[0];
				if (box) out.push(textToken(state, box[1]));
				t.content = t.content.slice(found[0].length);
				out.push(marker);
			}
		}
		out.push(t);
		if (isBreak(t) || (t.type === "html_inline" && /^<br\b/i.test(t.content))) lineStart = true;
		else if (t.type !== "strong_open" && t.type !== "em_open" && !(t.type === "text" && !t.content)) lineStart = false;
	}
	replaceAll(kids, out);
}

/** Each unpaired marker in text becomes an unspoken token. */
function unpaired(state: StateCore, kids: Token[]): void {
	const out: Token[] = [];
	for (const t of kids) {
		if (t.type !== "text" || !t.content.match(UNPAIRED)) {
			out.push(t);
			continue;
		}
		let last = 0;
		for (const m of t.content.matchAll(UNPAIRED)) {
			const at = m.index ?? 0;
			const marker = new state.Token("md_unspoken", "", 0);
			marker.content = m[0];
			out.push(textToken(state, t.content.slice(last, at)), marker);
			last = at + m[0].length;
		}
		out.push(textToken(state, t.content.slice(last)));
	}
	replaceAll(kids, out);
}

/** Puts `out` in place of the tokens of `kids`, without a spread that a long paragraph would overflow. */
function replaceAll(kids: Token[], out: Token[]): void {
	kids.length = 0;
	for (const t of out) kids.push(t);
}

interface Edit {
	at: number;
	count: number;
	items: Token[];
}

/** Replaces `count` tokens at each `at` with `items`, in one pass; the edits are in order and do not overlap.
 *  Not splice(at, count, ...items): a long note would pass more arguments than a call takes, and a splice
 *  for each edit moves the rest of the note each time. */
function applyEdits(tokens: Token[], edits: Edit[]): void {
	if (!edits.length) return;
	const out: Token[] = [];
	let i = 0;
	for (const e of edits) {
		for (; i < e.at; i++) out.push(tokens[i]);
		for (const t of e.items) out.push(t);
		i = e.at + e.count;
	}
	for (; i < tokens.length; i++) out.push(tokens[i]);
	replaceAll(tokens, out);
}

/** Line breaks and blank text left at the end of a block. */
function trimEnd(kids: Token[]): void {
	while (kids.length && isBlank(kids[kids.length - 1]) && kids[kids.length - 1].type !== "html_inline") kids.pop();
}

/** Parentheses holding one web link and nothing else (white space allowed), anywhere, are a source
 *  reference: shown, still a link, not spoken. The shape decides, never the words. */
function sourceReferences(state: StateCore, kids: Token[]): void {
	const out: Token[] = [];
	for (let o = 0; o < kids.length; o++) {
		// links() has already turned every link that is not a web link into text.
		const before = out[out.length - 1];
		const c = kids[o].type === "link_open" ? closeOf(kids, o) : -1;
		const after = c < 0 ? undefined : kids[c + 1];
		const open = before?.type === "text" ? /\(\s*$/.exec(before.content) : null;
		const close = after?.type === "text" ? /^\s*\)/.exec(after.content) : null;
		if (!after || !open || !close) {
			out.push(kids[o]);
			continue;
		}
		before.content = before.content.slice(0, open.index);
		after.content = after.content.slice(close[0].length);
		out.push(new state.Token("md_unspoken_open", "span", 1), textToken(state, open[0]));
		for (let k = o; k <= c; k++) out.push(kids[k]);
		out.push(textToken(state, close[0]), new state.Token("md_unspoken_close", "span", -1));
		o = c;
	}
	replaceAll(kids, out);
}

/** A block that is only a short label and an address ("URL: https://...") is metadata: not spoken. */
function labelAndAddress(state: StateCore, kids: Token[]): void {
	let label = "";
	let addresses = 0;
	for (let k = 0; k < kids.length; k++) {
		const t = kids[k];
		if (t.type === "link_open") {
			if (t.meta?.address !== true || addresses++ || kids.slice(closeOf(kids, k) + 1).some((c) => !isBlank(c) && !FORMATTING.has(c.type))) return;
			k = closeOf(kids, k);
		} else if (t.type === "text" || t.type === "md_escaped") {
			label += t.content;
		} else if (!FORMATTING.has(t.type)) {
			return;
		}
	}
	if (addresses !== 1 || !LABEL.test(label)) return;
	kids.unshift(new state.Token("md_unspoken_open", "span", 1));
	kids.push(new state.Token("md_unspoken_close", "span", -1));
}

/** The number a footnote shows and the id of the reference it belongs to. */
function footnoteIds(t: Token): { n: number; ref: string } {
	const id = t.meta?.id;
	const sub = t.meta?.subId;
	const n = (typeof id === "number" ? id : 0) + 1;
	return { n, ref: `md-fnref${n}${typeof sub === "number" && sub > 0 ? `-${sub}` : ""}` };
}

/** Footnote links point into the document of each definition, and back to each reference's document. */
function placeFootnotes(docs: NoteDoc[], ctx: RenderContext): void {
	for (const d of docs) {
		for (const t of d.tokens) {
			if (t.type === "footnote_open") ctx.defDocs.set(footnoteIds(t).n, d.href);
			for (const c of t.children ?? []) if (c.type === "footnote_ref") ctx.refDocs.set(footnoteIds(c).ref, d.href);
		}
	}
}

/** Takes the footnote block at the top of `tokens` apart. */
function footnoteDefs(tokens: Token[]): Footnotes {
	const b = tokens.findIndex((t) => t.type === "footnote_block_open" && t.level === 0);
	// By level: an inlined note's own footnote block can sit inside a definition.
	const e = b < 0 ? -1 : tokens.findIndex((t, i) => i > b && t.type === "footnote_block_close" && t.level === tokens[b].level);
	if (e < 0) return { body: tokens, defs: new Map() };
	const defs = new Map<number, Token[]>();
	for (let s = b + 1; s < e; s++) {
		if (tokens[s].type !== "footnote_open") continue;
		let f = s;
		while (f < e && !(tokens[f].type === "footnote_close" && tokens[f].level === tokens[s].level)) f++;
		defs.set(footnoteIds(tokens[s]).n, tokens.slice(s, f + 1));
		s = f;
	}
	return { body: [...tokens.slice(0, b), ...tokens.slice(e + 1)], defs, open: tokens[b], close: tokens[e] };
}

/** The footnotes `tokens` refers to, also through other definitions, that are not taken yet; in number order. */
function footnotesFor(tokens: Token[], defs: Map<number, Token[]>, taken: Set<number>): number[] {
	const ids: number[] = [];
	// A work list, not recursion: a chain of definitions that each cite the next can be as long as the note.
	const todo: Token[][] = [tokens];
	for (let list = todo.pop(); list; list = todo.pop()) {
		for (const t of list) {
			for (const c of t.children ?? []) {
				const n = c.type === "footnote_ref" ? footnoteIds(c).n : 0;
				const def = defs.get(n);
				if (!def || taken.has(n)) continue;
				taken.add(n);
				ids.push(n);
				todo.push(def);
			}
		}
	}
	return ids.sort((a, b) => a - b);
}

/** A footnote block holding the definitions `ids`. The same open and close tokens serve every document. */
function footnoteBlock(ids: number[], notes: Footnotes): Token[] {
	if (!ids.length || !notes.open || !notes.close) return [];
	return [notes.open, ...ids.flatMap((n) => notes.defs.get(n) ?? []), notes.close];
}

/** Sequential ids, never from the text: duplicate headings stay distinct, and the
 *  `md-` prefix keeps the sanitiser from dropping them. */
function numberHeadings(tokens: Token[]): void {
	let n = 0;
	for (const t of tokens) if (t.type === "heading_open") t.attrSet("id", `md-h${n++}`);
}

/** A level-1 or level-2 heading at the top of the note (not in a quote, list, callout or embed) with words in it. */
function isCut(tokens: Token[], i: number): boolean {
	const t = tokens[i];
	return t.type === "heading_open" && t.level === 0 && (t.tag === "h1" || t.tag === "h2")
		&& plainText(tokens[i + 1]?.children ?? []) !== "";
}

/** Pieces start at each cut. A piece opens a new document only when the current one holds
 *  DOC_MIN characters of source and the piece PIECE_MIN, so a boundary depends only on the text
 *  before it and the piece after it: text added at the end never moves an earlier one.
 *  Footnote definitions go to the document of their first reference; one that nothing shown refers to is left out. */
function splitDocuments(tokens: Token[], src: string): NoteDoc[] {
	const notes = footnoteDefs(tokens);
	const body = notes.body;
	const lines = [0];
	for (let i = src.indexOf("\n"); i >= 0; i = src.indexOf("\n", i + 1)) lines.push(i + 1);
	const pieces = [{ at: 0, from: 0 }];
	body.forEach((t, i) => {
		if (i > 0 && isCut(body, i)) pieces.push({ at: i, from: lines[t.map?.[0] ?? 0] ?? 0 });
	});
	const starts = [0];
	let held = 0;
	pieces.forEach((p, k) => {
		const size = (k + 1 < pieces.length ? pieces[k + 1].from : src.length) - p.from;
		if (k > 0 && held >= DOC_MIN && size >= PIECE_MIN) {
			starts.push(p.at);
			held = 0;
		}
		held += size;
	});
	const docs = starts.map((s, n) => ({ href: `doc-${n}.xhtml`, tokens: body.slice(s, n + 1 < starts.length ? starts[n + 1] : body.length) }));
	const taken = new Set<number>();
	const ids = docs.map((d) => footnotesFor(d.tokens, notes.defs, taken));
	docs.forEach((d, n) => {
		for (const t of footnoteBlock(ids[n], notes)) d.tokens.push(t);
	});
	return docs;
}

/** A block token at `level`, or with `level` -1 a token inside an inline one. */
function newToken(type: string, tag: string, nesting: -1 | 0 | 1, level: number): Token {
	const t = new markdownIt.Token(type, tag, nesting);
	t.block = level >= 0;
	t.level = Math.max(level, 0);
	return t;
}

/** A paragraph that shows nothing. In a footnote the back link sits before the close: that paragraph stays to hold it. */
function hideParagraph(tokens: Token[], at: number): void {
	tokens[at + 1].children = [];
	if (tokens[at + 2].type === "paragraph_close") tokens[at].hidden = tokens[at + 2].hidden = true;
}

/** The paragraph_close of the paragraph that opens at `at`. Footnote back links can sit before it. */
function paragraphClose(tokens: Token[], at: number): number {
	let close = at + 2;
	while (close < tokens.length && !(tokens[close].type === "paragraph_close" && tokens[close].level === tokens[at].level)) close++;
	return close;
}

function extension(path: string): string {
	return /\.([^./]+)$/.exec(path)?.[1].toLowerCase() ?? "";
}

function baseName(path: string): string {
	return path.split("/").pop() ?? "";
}

/** Percent escapes decoded; text that is not a valid escape stays as written. */
function safeDecode(s: string): string {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
}

/** A read that fails gives null, so the note still converts. */
async function attempt<T>(read: () => Promise<T>): Promise<T | null> {
	try {
		return await read();
	} catch {
		return null;
	}
}

/** The vault path of what a picture or an embed points to, or null. */
function mediaTarget(t: Token, source: NoteSource): string | null {
	if (t.type === "md_embed") return source.resolve(parseWikilink(t.content).link);
	const src = String(t.attrGet("src") ?? "");
	return src && !SCHEME.test(src) ? source.resolve(safeDecode(src)) : null;
}

function isMedia(t: Token): boolean {
	return t.type === "image" || t.type === "md_embed";
}

/** A note embed that is the only content of its paragraph (in a list item, quote or callout too). */
function noteEmbedAt(tokens: Token[], at: number, source: NoteSource): NoteEmbed | null {
	if (tokens[at].type !== "paragraph_open") return null;
	const real = (tokens[at + 1]?.children ?? []).filter((k) => !isBlank(k));
	const token = real[0];
	if (real.length !== 1 || token.type !== "md_embed") return null;
	const ref = parseWikilink(token.content);
	const path = source.resolve(ref.link);
	return path && extension(path) === "md" ? { at, token, path, ref } : null;
}

/** A note embed alone on its line of a longer paragraph gets a paragraph of its own: the lines
 *  before it stay a paragraph and the lines after it start one, so embedNotes can inline it. */
function splitEmbedLines(tokens: Token[], source: NoteSource): void {
	const isNote = (t: Token): boolean => t.type === "md_embed" && extension(source.resolve(parseWikilink(t.content).link) ?? "") === "md";
	// From the end, as when each split was made at once: the edits are applied together at the end.
	const edits: Edit[] = [];
	for (let at = tokens.length - 3; at >= 0; at--) {
		const open = tokens[at];
		const kids = tokens[at + 1].children;
		if (open.type !== "paragraph_open" || !kids?.some(isNote)) continue;
		const groups: Token[][] = [];
		let from = 0;
		let start = 0;
		for (let k = 0; k <= kids.length; k++) {
			if (k < kids.length && !isBreak(kids[k])) continue;
			const real = kids.slice(start, k).filter((t) => !isBlank(t));
			if (real.length === 1 && isNote(real[0])) {
				groups.push(kids.slice(from, Math.max(from, start - 1)), real);
				from = k + 1;
			}
			start = k + 1;
		}
		groups.push(kids.slice(from));
		const kept = groups.filter((g) => !g.every(isBlank));
		if (kept.length < 2) continue;
		// The paragraph's own close, and a footnote back link before it, stay after the last piece,
		// shown like the new pieces even in a tight list.
		tokens[paragraphClose(tokens, at)].hidden = false;
		edits.push({ at, count: 2, items: kept.flatMap((g, n) => {
			const inline = newToken("inline", "", 0, open.level + 1);
			inline.children = g;
			const piece = [newToken("paragraph_open", "p", 1, open.level), inline];
			return n < kept.length - 1 ? [...piece, newToken("paragraph_close", "p", -1, open.level)] : piece;
		}) });
	}
	applyEdits(tokens, edits.reverse());
}

/** Notes embedded alone in a paragraph are shown in place, one level deep; each note is read and
 *  parsed once. What is inlined shares one budget of source characters, in reading order: past it,
 *  an embed shows the note's name, so a note that embeds itself many times cannot exhaust memory.
 *  Every other note embed is left to placeMedia, which shows its name. */
async function embedNotes(md: MarkdownIt, tokens: Token[], source: NoteSource, length: number): Promise<void> {
	splitEmbedLines(tokens, source);
	const embeds = tokens.map((_, i) => noteEmbedAt(tokens, i, source)).filter((e): e is NoteEmbed => e !== null);
	if (!embeds.length) return;
	const texts = new Map<string, string | null>();
	for (const path of new Set(embeds.map((e) => e.path))) texts.set(path, null);
	await Promise.all(Array.from(texts.keys(), async (path) => texts.set(path, await attempt(() => source.readText(path)))));
	const parsed = new Map<string, Footnotes>();
	const parse = (path: string, text: string): Footnotes => {
		const known = parsed.get(path);
		if (known) return known;
		const notes = footnoteDefs(md.parse(preprocess(text), {}));
		parsed.set(path, notes);
		return notes;
	};
	// Only repeats are charged: the first part inlined from each note is free, every later part of it counts.
	let budget = Math.max(2 * length, EMBED_BUDGET);
	const inlined = new Set<string>();
	// Footnote numbers of inlined notes follow the note's own, in reading order, so ids stay unique.
	let footnotes = tokens.filter((t) => t.type === "footnote_open").length;
	const shown = embeds.map((e) => {
		const text = texts.get(e.path);
		const notes = text == null ? null : parse(e.path, text);
		const repeat = inlined.has(e.path);
		const tokens = notes && (!repeat || budget > 0) ? notePart(notes, e.ref) : null;
		const size = tokens && repeat ? sourceSize(tokens) : 0;
		// Over the budget, the embed is shown like a missing part: by its name.
		const part = tokens && size <= budget ? { tokens: renumber(tokens, footnotes), footnotes: notes?.defs.size ?? 0 } : null;
		if (part) {
			budget -= size;
			inlined.add(e.path);
		}
		footnotes += part?.footnotes ?? 0;
		return { e, text, part };
	});
	// From the end, as when each embed was replaced at once: the replacements are applied together at the end.
	const edits: Edit[] = [];
	for (const { e, text, part } of shown.reverse()) {
		if (text == null) {
			hideParagraph(tokens, e.at);
		} else if (!part) {
			// A missing section or block: the note's name, like a link.
			e.token.type = "md_wikilink";
			e.token.content = e.ref.alias ?? baseName(e.path).replace(/\.md$/i, "");
		} else {
			const level = tokens[e.at].level;
			const quote = newToken("blockquote_open", "blockquote", 1, level);
			quote.attrSet("class", "md-embed");
			const name = e.ref.sub ? [] : boldLine(e.ref.alias ?? baseName(e.path).replace(/\.md$/i, ""), level + 1);
			// One level deeper than the quote: never a cut point and never in the Contents.
			for (const t of part.tokens) t.level += level + 1;
			// A footnote back link after the embed keeps a paragraph of its own, after the quote.
			const close = paragraphClose(tokens, e.at);
			const anchors = tokens.slice(e.at + 2, close);
			const after = anchors.length ? [newToken("paragraph_open", "p", 1, level), ...anchors, newToken("paragraph_close", "p", -1, level)] : [];
			edits.push({ at: e.at, count: close - e.at + 1, items: [quote, ...name, ...part.tokens, newToken("blockquote_close", "blockquote", -1, level), ...after] });
		}
	}
	applyEdits(tokens, edits.reverse());
}

/** The source characters tokens hold: an inline token holds the text of its lines. */
function sourceSize(tokens: Token[]): number {
	return tokens.reduce((n, t) => n + t.content.length, 0);
}

/** A copy that later steps can change without changing the parse it came from. */
function cloneToken(t: Token): Token {
	const c = new markdownIt.Token(t.type, t.tag, t.nesting);
	Object.assign(c, t);
	c.attrs = t.attrs?.map((a): typeof a => [a[0], a[1]]) ?? null;
	c.map = t.map ? [t.map[0], t.map[1]] : null;
	c.children = t.children?.map(cloneToken) ?? null;
	return c;
}

/** Copies of `tokens` with the footnote numbers moved past `offset`. */
function renumber(tokens: Token[], offset: number): Token[] {
	const copies = tokens.map(cloneToken);
	for (const t of copies.flatMap((x) => [x, ...(x.children ?? [])])) {
		const id = t.meta?.id;
		if (typeof id === "number" && t.type.startsWith("footnote_")) t.meta = { ...t.meta, id: id + offset };
	}
	return copies;
}

/** `<p><strong>name</strong></p>`, the title Obsidian shows above an embedded note. */
function boldLine(name: string, level: number): Token[] {
	const inline = newToken("inline", "", 0, level + 1);
	const text = newToken("text", "", 0, -1);
	text.content = name;
	inline.children = [newToken("strong_open", "strong", 1, -1), text, newToken("strong_close", "strong", -1, -1)];
	inline.content = name;
	return [newToken("paragraph_open", "p", 1, level), inline, newToken("paragraph_close", "p", -1, level)];
}

/** The tokens an embed shows: the whole note, a section or a block, with the footnotes they use.
 *  Null when the section or block is not there. The tokens are the parse's own: copy before changing. */
function notePart(notes: Footnotes, ref: WikiRef): Token[] | null {
	const sub = ref.sub;
	const found = !sub ? notes.body : sub.startsWith("^") ? blockPart(notes.body, sub.slice(1)) : sectionPart(notes.body, sub);
	// A block with nothing in it is shown as missing: by the note's name (ruling 1).
	const part = found && sub?.startsWith("^") && !found.some(holdsContent) ? null : found;
	return part ? [...part, ...footnoteBlock(footnotesFor(part, notes.defs, new Set()), notes)] : null;
}

function holdsContent(t: Token): boolean {
	if (t.type === "inline") return !(t.children ?? []).every(isBlank);
	return t.nesting === 0 && (t.type === "hr" || t.content.trim() !== "");
}

/** How headings are matched: by their words, ignoring case, spacing and the characters a link cannot hold. */
function headingKey(s: string): string {
	return s.replace(/[#^|:[\]%]/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

// Built at runtime: the type library targets ES6, which has no property escapes.
const NOT_WORD = new RegExp("[^\\p{L}\\p{N}]+", "gu");

/** Lower case, every run of characters that are not letters or digits one space. */
function looseKey(s: string): string {
	return s.toLowerCase().replace(NOT_WORD, " ").trim();
}

/** From the heading to just before the next heading of the same or a higher level. For `#A#B` the last part counts. */
function sectionPart(tokens: Token[], sub: string): Token[] | null {
	const want = headingKey(sub.split("#").pop() ?? "");
	const isHeading = (i: number): boolean => tokens[i].type === "heading_open" && tokens[i].level === 0;
	const shown = (i: number): string => plainText(tokens[i + 1]?.children ?? []);
	let at = tokens.findIndex((_, i) => isHeading(i) && headingKey(shown(i)) === want);
	// Else loosely: only letters and digits count, against the shown text and the source text.
	const loose = looseKey(want);
	if (at < 0 && loose) at = tokens.findIndex((_, i) => isHeading(i) && (looseKey(shown(i)) === loose || looseKey(tokens[i + 1]?.content ?? "") === loose));
	if (at < 0 || !want) return null;
	const level = Number(tokens[at].tag.slice(1));
	let end = at + 1;
	while (end < tokens.length && !(isHeading(end) && Number(tokens[end].tag.slice(1)) <= level)) end++;
	return tokens.slice(at, end);
}

/** The block that carried ` ^id`; a list item comes with its nested items, inside a list of its kind. */
function blockPart(tokens: Token[], id: string): Token[] | null {
	const want = id.toLowerCase();
	const at = tokens.findIndex((t) => {
		const ids: unknown = t.meta?.blockIds;
		return Array.isArray(ids) && ids.includes(want);
	});
	if (at < 0 || !id) return null;
	const open = tokens[at];
	let end = at;
	if (open.nesting === 1) while (!(tokens[end].nesting === -1 && tokens[end].level === open.level)) end++;
	const block = tokens.slice(at, end + 1);
	if (open.type !== "list_item_open") return block;
	let k = at - 1;
	while (k > 0 && !(tokens[k].nesting === 1 && tokens[k].level === open.level - 1)) k--;
	const list = tokens[k];
	const start = newToken(list.type, list.tag, 1, list.level);
	start.markup = list.markup;
	if (list.type === "ordered_list_open" && /^\d+$/.test(open.info)) start.attrSet("start", open.info);
	return [start, ...block, newToken(list.type.replace("_open", "_close"), list.tag, -1, list.level)];
}

/** Each picture in the vault once, by its vault path, in the order it first appears. None is read. */
function listImages(tokens: Token[], source: NoteSource): Map<string, Asset> {
	const assets = new Map<string, Asset>();
	for (const t of tokens) {
		for (const k of t.children ?? []) {
			const path = isMedia(k) ? mediaTarget(k, source) : null;
			const ext = path ? extension(path) : "";
			const mediaType = IMAGE_TYPES.get(ext);
			if (path && mediaType && !assets.has(path)) assets.set(path, { href: `images/img-${assets.size}.${ext}`, mediaType });
		}
	}
	return assets;
}

/** Pictures point at their manifest href; other embeds show their name, or nothing when missing.
 *  A paragraph left empty (a remote or missing picture) is removed. */
function placeMedia(tokens: Token[], source: NoteSource, assets: Map<string, Asset>): void {
	tokens.forEach((t, i) => {
		if (!t.children?.some(isMedia)) return;
		t.children = t.children.flatMap((k) => isMedia(k) ? mediaTokens(k, source, assets) : [k]);
		if (tokens[i - 1]?.type === "paragraph_open" && t.children.every(isBlank)) hideParagraph(tokens, i - 1);
	});
}

function mediaTokens(t: Token, source: NoteSource, assets: Map<string, Asset>): Token[] {
	const path = mediaTarget(t, source);
	if (!path) return [];
	const ref = t.type === "md_embed" ? parseWikilink(t.content) : null;
	const asset = assets.get(path);
	if (asset) {
		const img = newToken("image", "img", 0, -1);
		img.attrSet("src", asset.href);
		// The alias or alt, without a size; never spoken.
		img.content = (ref ? ref.alias ?? "" : t.content).replace(SIZE, "").trim();
		return [img];
	}
	if (!ref || IMAGE_TYPES.has(extension(path))) return [];
	const name = newToken("md_wikilink", "", 0, -1);
	name.content = extension(path) === "md" ? wikilinkText(t.content)
		: ref.alias ?? baseName(ref.link).replace(/\.[^.]*$/, "");
	return [name];
}

function renderDoc(md: MarkdownIt, doc: NoteDoc, title: string, env: Env): string {
	let html = md.renderer.render(doc.tokens, md.options, env);
	// Never an empty spine item: the reader needs something to lay out.
	if (!html.trim()) html = `<p class="${UNSPOKEN}">This note is empty.</p>`;
	return '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n'
		+ `<html xmlns="http://www.w3.org/1999/xhtml"><head><meta charset="utf-8"/><title>${escapeXml(title)}</title></head>`
		+ `<body>${html}</body></html>`;
}

/** Headings of levels 1 to 3, nested by level. */
function contents(docs: NoteDoc[], title: string): TocEntry[] {
	const flat: TocEntry[] = [];
	let startsWithEntry = false;
	for (const d of docs) {
		d.tokens.forEach((t, i) => {
			if (t.type !== "heading_open" || t.level !== 0) return;
			const level = Number(t.tag.slice(1));
			const kids = d.tokens[i + 1]?.children ?? [];
			// A source reference is not part of the label; a heading that is only one keeps it.
			const label = plainText(kids, true) || plainText(kids);
			if (level > 3 || !label) return;
			if (d === docs[0] && i === 0) startsWithEntry = true;
			flat.push({ label, href: `${d.href}#${String(t.attrGet("id"))}`, level, children: [] });
		});
	}
	const roots: TocEntry[] = [];
	const stack: TocEntry[] = [];
	for (const e of flat) {
		while (stack.length && stack[stack.length - 1].level >= e.level) stack.pop();
		(stack.length ? stack[stack.length - 1].children : roots).push(e);
		stack.push(e);
	}
	// Text before the first heading is reached through the note's title.
	if (!startsWithEntry) return [{ label: title, href: docs[0].href, level: 0, children: [] }, ...roots];
	// epub.ts hoists the children of a single root and would lose the root itself.
	if (roots.length === 1 && roots[0].children.length) {
		const [root] = roots;
		const kids = root.children;
		root.children = [];
		return [root, ...kids];
	}
	return roots;
}

/** The text of a heading or block; `skipSpans` leaves out what an unspoken span holds. */
function plainText(children: Token[], skipSpans = false): string {
	let depth = 0;
	return children.map((c) => {
		if (skipSpans && c.type === "md_unspoken_open") depth++;
		if (skipSpans && c.type === "md_unspoken_close") depth = Math.max(0, depth - 1);
		if (depth) return "";
		if (["text", "code_inline", "md_wikilink", "md_unspoken", "md_escaped"].includes(c.type)) return c.content;
		return c.type === "softbreak" || c.type === "hardbreak" ? " " : "";
	}).join("").replace(/\s+/g, " ").trim();
}

function packZip(title: string, chapters: { href: string; html: string }[], assets: Asset[], toc: TocEntry[]): JSZip {
	const zip = new JSZip();
	zip.file("mimetype", "application/epub+zip");
	zip.file("META-INF/container.xml",
		'<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
		+ '<rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
	for (const c of chapters) zip.file(c.href, c.html);
	zip.file("nav.xhtml", renderNav(title, toc));
	zip.file("content.opf", renderOpf(title, chapters.map((c) => c.href), assets));
	return zip;
}

function renderNav(title: string, toc: TocEntry[]): string {
	const list = (entries: TocEntry[]): string => `<ol>${entries.map((e) =>
		`<li><a href="${escapeXml(e.href)}">${escapeXml(e.label)}</a>${e.children.length ? list(e.children) : ""}</li>`).join("")}</ol>`;
	return '<?xml version="1.0" encoding="UTF-8"?>'
		+ '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">'
		+ `<head><title>${escapeXml(title)}</title></head><body><nav epub:type="toc">${list(toc)}</nav></body></html>`;
}

function renderOpf(title: string, hrefs: string[], assets: Asset[]): string {
	const items = ['<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'];
	hrefs.forEach((href, i) => items.push(`<item id="doc${i}" href="${escapeXml(href)}" media-type="application/xhtml+xml"/>`));
	// The reader finds the picture by its href; the note path draws it from the vault (epub.ts showNotePictures).
	assets.forEach((a, i) => items.push(`<item id="img${i}" href="${escapeXml(a.href)}" media-type="${a.mediaType}"/>`));
	const spine = hrefs.map((_, i) => `<itemref idref="doc${i}"/>`).join("");
	return '<?xml version="1.0" encoding="UTF-8"?>'
		+ '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">'
		+ '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
		+ `<dc:identifier id="uid">note:${escapeXml(title)}</dc:identifier><dc:title>${escapeXml(title)}</dc:title>`
		+ `</metadata><manifest>${items.join("")}</manifest><spine>${spine}</spine></package>`;
}

/** Without the characters XML 1.0 forbids: controls other than tab and line ends, U+FFFE, U+FFFF and
 *  a surrogate that is not half of a pair. One of them in content.opf would stop the note from opening. */
function xmlChars(s: string): string {
	let out = "";
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c >= 0xd800 && c <= 0xdbff && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
			out += s.slice(i, i + 2);
			i++;
		} else if (!((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || (c >= 0xd800 && c <= 0xdfff) || c === 0xfffe || c === 0xffff)) {
			out += s[i];
		}
	}
	return out;
}

function escapeXml(s: string): string {
	return xmlChars(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]!));
}
