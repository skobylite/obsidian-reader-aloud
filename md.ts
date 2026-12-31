import JSZip from "jszip";
import markdownIt from "markdown-it";
import type { Env, MarkdownIt, StateBlock, StateCore, StateInline, Token } from "markdown-it";
import footnote from "markdown-it-footnote";
import mark from "markdown-it-mark";

/** What the converter reads from the vault. main.ts passes Obsidian calls; tests pass fakes. */
export interface NoteSource {
	/** Vault path of a link target seen from the note, or null when it does not resolve. */
	resolve(link: string): string | null;
	readBinary(path: string): Promise<ArrayBuffer>;
	readText(path: string): Promise<string>;
}

const UNSPOKEN = "tmr-unspoken";
// Obsidian reads properties only from a `---` block at the very start, closed by `---` or `...`.
const FRONTMATTER = /^---[ \t]*\n(?:[\s\S]*?\n)?(?:---|\.\.\.)[ \t]*(?:\n|$)/;
const WEB = /^\s*https?:\/\//i;
const HOST = /^\s*https?:\/\/(?:[^@/?#\s]*@)?([^/?#:\s]+)/i;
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

/** Raw HTML tags kept, without their attributes. */
const HTML_KEPT = new Set(["p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "strong", "b",
	"em", "i", "u", "s", "del", "mark", "sub", "sup", "code", "pre", "kbd", "small", "cite", "q", "abbr", "table", "thead",
	"tbody", "tfoot", "tr", "th", "td", "caption", "dl", "dt", "dd"]);
/** Raw HTML elements removed with everything inside them. */
const HTML_DROPPED = new Set(["script", "style", "iframe", "template", "textarea", "noscript", "object", "embed", "svg",
	"math", "select", "head", "title"]);
const HTML_VOID = new Set(["br", "hr"]);
/** Removed tags that separate their text from the text around them ("<summary>S</summary>T"). */
const HTML_SEPARATING = new Set(["div", "section", "article", "aside", "header", "footer", "main", "nav", "details",
	"summary", "center", "figure", "figcaption", "address", "fieldset", "legend", "form"]);
const HTML_BLOCK_TAG = /<(?:p|hr|h[1-6]|ul|ol|li|blockquote|pre|table|thead|tbody|tfoot|tr|th|td|caption|dl|dt|dd)\b/;
const HTML_TAG = /<(\/?)([A-Za-z][A-Za-z0-9-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/y;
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
	/** The document that holds the footnote definitions. */
	footnoteDoc: string;
	/** The document of each footnote reference, by its id. */
	refDocs: Map<string, string>;
}

/** A picture or an embed: `![[link#sub|alias]]`, or `![alt](link)` when `embed` is false. */
interface MediaRef {
	embed: boolean;
	link: string;
	sub: string;
	alias: string | null;
	alt: string;
}

/** Raw HTML filter state, carried across the HTML tokens of one paragraph. */
interface HtmlState {
	/** The element being removed with its content, or "". */
	drop: string;
	depth: number;
	/** For each open `<a>`: whether it was kept. */
	anchors: boolean[];
}

/** Translates a Markdown note into an in-memory EPUB archive, so the reader's EPUB
 *  path parses, renders, sanitises and anchors it unchanged. Reads, never writes. */
export async function markdownToEpubZip(text: string, title: string, _source: NoteSource): Promise<JSZip> {
	const ctx: RenderContext = { footnoteDoc: "", refDocs: new Map() };
	const md = createParser(ctx);
	const env: Env = {};
	const tokens = md.parse(preprocess(text), env);
	numberHeadings(tokens);
	const docs = splitDocuments(tokens);
	placeFootnotes(docs, ctx);
	const chapters = docs.map((d) => ({ href: d.href, html: renderDoc(md, d, title, env) }));
	return packZip(title, chapters, contents(docs, title));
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
	md.block.ruler.before("fence", "md_comment", commentBlock);
	md.block.ruler.before("fence", "md_math_block", mathBlock, { alt: ["paragraph", "reference", "blockquote", "list"] });
	md.inline.ruler.before("link", "md_wikilink", wikilink);
	md.inline.ruler.before("link", "md_comment", commentInline);
	md.inline.ruler.before("link", "md_math", mathInline);
	md.core.ruler.after("text_join", "md_obsidian", obsidianRules);

	const rules = md.renderer.rules;
	const esc = md.utils.escapeHtml;
	rules.md_wikilink = (t, i) => esc(t[i].content);
	rules.md_unspoken = (t, i) => `<span class="${UNSPOKEN}">${esc(t[i].content)}</span>`;
	rules.md_unspoken_open = () => `<span class="${UNSPOKEN}">`;
	rules.md_unspoken_close = () => "</span>";
	rules.md_math = (t, i) => `<code class="${UNSPOKEN}">${esc(t[i].content)}</code>`;
	rules.md_math_block = (t, i) => `<pre class="${UNSPOKEN}">${esc(t[i].content)}</pre>\n`;
	rules.md_embed = (t, i) => mediaHtml({ embed: true, ...parseWikilink(t[i].content), alt: "" });
	rules.image = (t, i) => mediaHtml({ embed: false, link: String(t[i].attrGet("src") ?? ""), sub: "", alias: null, alt: t[i].content });
	rules.footnote_ref = (t, i) => {
		const { n, ref } = footnoteIds(t[i]);
		return `<sup><a href="${ctx.footnoteDoc}#md-fn${n}" id="${ref}" role="doc-noteref">${n}</a></sup>`;
	};
	rules.footnote_block_open = () => '<section role="doc-endnotes"><hr /><ol>\n';
	rules.footnote_block_close = () => "</ol></section>\n";
	rules.footnote_open = (t, i) => `<li id="md-fn${footnoteIds(t[i]).n}">`;
	rules.footnote_anchor = (t, i) => {
		const { ref } = footnoteIds(t[i]);
		// \uFE0E keeps iOS from drawing the arrow as an emoji.
		return ` <a href="${ctx.refDocs.get(ref) ?? ctx.footnoteDoc}#${ref}" role="doc-backlink">\u21a9\uFE0E</a>`;
	};
	return md;
}

/** What stands in the page for a picture or an embed. They are not converted yet, so nothing is shown. */
function mediaHtml(_ref: MediaRef): string {
	return "";
}

/** The parts of `[[link#sub|alias]]`. In a table the bar is written `\|`. */
function parseWikilink(inner: string): { link: string; sub: string; alias: string | null } {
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
		} else if (t.type === "inline" && t.children) {
			const heading = tokens[i - 1]?.type === "heading_open";
			const item = tokens[i - 1]?.type === "paragraph_open" && tokens[i - 2]?.type === "list_item_open";
			inlineRules(state, t.children, heading, item);
		}
	}
	for (let i = 0; i < tokens.length; i++) {
		const kids = tokens[i + 1]?.children;
		if (tokens[i].type === "paragraph_open" && kids && kids.every(isBlank)) tokens[i].hidden = tokens[i + 2].hidden = true;
	}
}

function inlineRules(state: StateCore, kids: Token[], heading: boolean, item: boolean): void {
	inlineHtml(state, kids);
	links(state, kids);
	if (heading) return;
	tags(state, kids);
	// The end of the block, and in a list item the end of its first line.
	const ends = [kids.length];
	const br = kids.findIndex(isBreak);
	if (item && br >= 0) ends.unshift(br);
	for (const end of ends.reverse()) {
		blockId(kids, end);
		sourceReference(state, kids, end);
	}
	trimEnd(kids);
	labelAndAddress(state, kids);
}

function isBreak(t: Token): boolean {
	return t.type === "softbreak" || t.type === "hardbreak";
}

function isBlank(t: Token): boolean {
	return isBreak(t) || ((t.type === "text" || t.type === "html_inline") && !t.content.trim());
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
	for (let k = i + 1; k < end; k++) {
		const t = tokens[k];
		if (t.level === level + 1 && (t.type === "paragraph_open" || t.type === "paragraph_close")) t.hidden = false;
	}
}

function htmlBlock(html: string): string {
	const state: HtmlState = { drop: "", depth: 0, anchors: [] };
	const out = filterHtml(html, state) + closeAnchors(state);
	if (!out.trim()) return "";
	return HTML_BLOCK_TAG.test(out) ? out : `<p>${out.trim()}</p>\n`;
}

/** The HTML tokens of a paragraph share one state, so the text inside a removed element goes too. */
function inlineHtml(state: StateCore, kids: Token[]): void {
	if (!kids.some((k) => k.type === "html_inline")) return;
	const html: HtmlState = { drop: "", depth: 0, anchors: [] };
	for (let k = 0; k < kids.length; k++) {
		if (kids[k].type === "html_inline") kids[k].content = filterHtml(kids[k].content, html);
		else if (html.drop) kids.splice(k--, 1);
	}
	const rest = closeAnchors(html);
	if (rest) {
		const t = new state.Token("html_inline", "", 0);
		t.content = rest;
		kids.push(t);
	}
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
		if (!state.drop) out += html.slice(pos, lt < 0 ? html.length : lt);
		if (lt < 0) break;
		const skipped = skipMarkup(html, lt);
		if (skipped >= 0) {
			pos = skipped;
			continue;
		}
		HTML_TAG.lastIndex = lt;
		const m = HTML_TAG.exec(html);
		if (!m) {
			if (!state.drop) out += "&lt;";
			pos = lt + 1;
			continue;
		}
		pos = lt + m[0].length;
		out += htmlTag(m[2].toLowerCase(), m[1] === "/", m[4] === "/", m[3], state);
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
		if (!closing && !selfClosing) {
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
	return closing ? `</${name}>` : `<${name}>`;
}

function closeOf(kids: Token[], open: number): number {
	for (let k = open + 1; k < kids.length; k++) if (kids[k].type === "link_close") return k;
	return -1;
}

/** Web links stay links; a link whose text is its own address shows only its host.
 *  Every other link (notes, files, obsidian://, mail) becomes its text, without ".md". */
function links(state: StateCore, kids: Token[]): void {
	for (let k = 0; k < kids.length; k++) {
		const open = kids[k];
		if (open.type !== "link_open") continue;
		const close = closeOf(kids, k);
		if (close < 0) {
			kids.splice(k--, 1);
			continue;
		}
		const href = String(open.attrGet("href") ?? "");
		const inner = kids.slice(k + 1, close);
		const text = inner.map((c) => c.type === "text" ? c.content : "").join("");
		const address = open.markup === "linkify" || open.markup === "autolink" || text === href
			|| state.md.normalizeLink(text) === href;
		if (WEB.test(href)) {
			if (address) {
				const host = (HOST.exec(text) ?? HOST.exec(href))?.[1].toLowerCase() ?? text;
				kids.splice(k + 1, close - k - 1, textToken(state, host));
				open.meta = { ...open.meta, address: true };
				k += 2;
			} else {
				k = close;
			}
			continue;
		}
		const last = inner.filter((c) => c.type === "text").pop();
		if (last) last.content = address ? last.content.replace(/^mailto:/i, "") : last.content.replace(/\.md$/i, "");
		kids.splice(close, 1);
		kids.splice(k--, 1);
	}
}

/** `#tag` is spoken without its "#". Not a tag: a "#" after a letter ("C#", "issue#5"),
 *  in a link or a heading, or followed only by digits. */
function tags(state: StateCore, kids: Token[]): void {
	for (let k = 0; k < kids.length; k++) {
		const t = kids[k];
		if (t.type === "link_open") k = Math.max(k, closeOf(kids, k));
		if (t.type !== "text" || !t.content.includes("#")) continue;
		const lineStart = k === 0 || isBreak(kids[k - 1]);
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
		if (!parts.length) continue;
		parts.push(textToken(state, t.content.slice(last)));
		kids.splice(k, 1, ...parts);
		k += parts.length - 1;
	}
}

/** The last token before `end` that is not blank text. */
function lastBefore(kids: Token[], end: number): number {
	let j = end - 1;
	while (j >= 0 && kids[j].type === "text" && !kids[j].content.trim()) j--;
	return j;
}

/** ` ^id` at the end of a block is an address: removed. */
function blockId(kids: Token[], end: number): void {
	const j = lastBefore(kids, end);
	const t = kids[j];
	const m = t?.type === "text" ? BLOCK_ID.exec(t.content) : null;
	if (!t || !m) return;
	if (m.index === 0 && !m[1] && j > 0 && !isBreak(kids[j - 1])) return;
	t.content = t.content.slice(0, m.index);
}

/** Line breaks and blank text left at the end of a block. */
function trimEnd(kids: Token[]): void {
	while (kids.length && isBlank(kids[kids.length - 1]) && kids[kids.length - 1].type !== "html_inline") kids.pop();
}

/** Parentheses holding one web link and nothing else, at the end of a block or of a list item's
 *  first line, are a source reference: shown, still a link, not spoken. The shape decides, never the words. */
function sourceReference(state: StateCore, kids: Token[], end: number): void {
	const j = lastBefore(kids, end);
	const after = kids[j];
	if (after?.type !== "text" || !/^\)\s*$/.test(after.content) || kids[j - 1]?.type !== "link_close") return;
	let o = j - 2;
	while (o >= 0 && kids[o].type !== "link_open") o--;
	const before = kids[o - 1];
	// links() has already turned every link that is not a web link into text.
	if (o < 1 || before.type !== "text") return;
	const paren = /\(\s*$/.exec(before.content);
	if (!paren) return;
	before.content = before.content.slice(0, paren.index);
	after.content = ")";
	kids.splice(j + 1, 0, new state.Token("md_unspoken_close", "span", -1));
	kids.splice(o, 0, new state.Token("md_unspoken_open", "span", 1), textToken(state, "("));
}

/** A block that is only a short label and an address ("URL: https://...") is metadata: not spoken. */
function labelAndAddress(state: StateCore, kids: Token[]): void {
	let label = "";
	let addresses = 0;
	for (let k = 0; k < kids.length; k++) {
		const t = kids[k];
		if (t.type === "link_open") {
			if (t.meta?.address !== true || addresses++ || kids.slice(closeOf(kids, k) + 1).some((c) => !isBlank(c))) return;
			k = closeOf(kids, k);
		} else if (t.type === "text") {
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

/** Footnote links point into the document that holds the definitions, and back to each reference's document. */
function placeFootnotes(docs: NoteDoc[], ctx: RenderContext): void {
	for (const d of docs) {
		for (const t of d.tokens) {
			if (t.type === "footnote_block_open") ctx.footnoteDoc = d.href;
			for (const c of t.children ?? []) if (c.type === "footnote_ref") ctx.refDocs.set(footnoteIds(c).ref, d.href);
		}
	}
	if (!ctx.footnoteDoc) ctx.footnoteDoc = docs[0].href;
}

/** Sequential ids, never from the text: duplicate headings stay distinct, and the
 *  `md-` prefix keeps the sanitiser from dropping them. */
function numberHeadings(tokens: Token[]): void {
	let n = 0;
	for (const t of tokens) if (t.type === "heading_open") t.attrSet("id", `md-h${n++}`);
}

function splitDocuments(tokens: Token[]): NoteDoc[] {
	return [{ href: "doc-0.xhtml", tokens }];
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
			const label = plainText(d.tokens[i + 1]?.children ?? []);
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

function plainText(children: Token[]): string {
	return children.map((c) => {
		if (c.type === "text" || c.type === "code_inline" || c.type === "md_wikilink") return c.content;
		return c.type === "softbreak" || c.type === "hardbreak" ? " " : "";
	}).join("").replace(/\s+/g, " ").trim();
}

function packZip(title: string, chapters: { href: string; html: string }[], toc: TocEntry[]): JSZip {
	const zip = new JSZip();
	zip.file("mimetype", "application/epub+zip");
	zip.file("META-INF/container.xml",
		'<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
		+ '<rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
	for (const c of chapters) zip.file(c.href, c.html);
	zip.file("nav.xhtml", renderNav(title, toc));
	zip.file("content.opf", renderOpf(title, chapters.map((c) => c.href)));
	return zip;
}

function renderNav(title: string, toc: TocEntry[]): string {
	const list = (entries: TocEntry[]): string => `<ol>${entries.map((e) =>
		`<li><a href="${escapeXml(e.href)}">${escapeXml(e.label)}</a>${e.children.length ? list(e.children) : ""}</li>`).join("")}</ol>`;
	return '<?xml version="1.0" encoding="UTF-8"?>'
		+ '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">'
		+ `<head><title>${escapeXml(title)}</title></head><body><nav epub:type="toc">${list(toc)}</nav></body></html>`;
}

function renderOpf(title: string, hrefs: string[]): string {
	const items = ['<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'];
	hrefs.forEach((href, i) => items.push(`<item id="doc${i}" href="${escapeXml(href)}" media-type="application/xhtml+xml"/>`));
	const spine = hrefs.map((_, i) => `<itemref idref="doc${i}"/>`).join("");
	return '<?xml version="1.0" encoding="UTF-8"?>'
		+ '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">'
		+ '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
		+ `<dc:identifier id="uid">note:${escapeXml(title)}</dc:identifier><dc:title>${escapeXml(title)}</dc:title>`
		+ `</metadata><manifest>${items.join("")}</manifest><spine>${spine}</spine></package>`;
}

function escapeXml(s: string): string {
	return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]!));
}
