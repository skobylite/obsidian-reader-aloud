import JSZip from "jszip";
import markdownIt from "markdown-it";
import type { Env, MarkdownIt, Token } from "markdown-it";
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

/** Translates a Markdown note into an in-memory EPUB archive, so the reader's EPUB
 *  path parses, renders, sanitises and anchors it unchanged. Reads, never writes. */
export async function markdownToEpubZip(text: string, title: string, _source: NoteSource): Promise<JSZip> {
	const md = createParser();
	const env: Env = {};
	const tokens = md.parse(preprocess(text), env);
	numberHeadings(tokens);
	const docs = splitDocuments(tokens);
	const chapters = docs.map((d) => ({ href: d.href, html: renderDoc(md, d, title, env) }));
	return packZip(title, chapters, contents(docs, title));
}

/** Byte order mark, Windows and old Mac line ends, then the properties block. */
function preprocess(text: string): string {
	const src = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
	const fm = FRONTMATTER.exec(src);
	return fm ? src.slice(fm[0].length) : src;
}

function createParser(): MarkdownIt {
	// A single line break is a break, as in Obsidian with "Strict line breaks" off.
	const md = markdownIt({ html: true, xhtmlOut: true, breaks: true, linkify: true }).use(footnote).use(mark);
	// Only addresses with a scheme become links: "readme.md" or "Node.js" stay words.
	md.linkify.set({ fuzzyLink: false, fuzzyEmail: false });
	return md;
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
		if (c.type === "text" || c.type === "code_inline") return c.content;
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
