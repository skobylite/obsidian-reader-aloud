import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { markdownToEpubZip, type NoteSource } from "../md";
import { compileFunction } from "node:vm";
import { extractBlocks } from "../tts/extract";
import type { BlockDom } from "../tts/types";

/** Vault files by path: text for notes, bytes for images. A link resolves to itself, or to itself with ".md".
 *  md.ts never reads a picture (A16): the bytes only mark that the file is there. */
type Files = Map<string, string | Uint8Array>;

function fakeSource(files: Files): NoteSource {
	return {
		resolve: (link) => files.has(link) ? link : files.has(`${link}.md`) ? `${link}.md` : null,
		readText: (path) => {
			const f = files.get(path);
			return typeof f === "string" ? Promise.resolve(f) : Promise.reject(new Error(`no note ${path}`));
		},
	};
}

interface Chapter {
	href: string;
	html: string;
	root: HTMLElement;
	blocks: BlockDom[];
}

/** A source that records every read. */
function tracked(source: NoteSource): { source: NoteSource; reads: string[] } {
	const reads: string[] = [];
	return {
		reads,
		source: {
			resolve: (link) => source.resolve(link),
			readText: (path) => {
				reads.push(path);
				return source.readText(path);
			},
		},
	};
}

interface Converted {
	/** Zip entry names, folders left out, in the order they were written. */
	entries: string[];
	/** The bytes of a zip entry. */
	bytes: (name: string) => Promise<Uint8Array>;
	opf: string;
	nav: string;
	container: string;
	/** In spine order. */
	chapters: Chapter[];
	/** The vault path of each picture, by its href in the archive. */
	paths: Map<string, string>;
}

async function convert(text: string, files: Files = new Map(), title = "T"): Promise<Converted> {
	return convertWith(text, fakeSource(files), title);
}

async function convertWith(text: string, source: NoteSource, title = "T"): Promise<Converted> {
	const { zip, pictures: paths } = await markdownToEpubZip(text, title, source);
	const read = async (name: string): Promise<string> => {
		const f = zip.file(name);
		assert.ok(f, `${name} is in the zip`);
		return f.async("string");
	};
	const opf = await read("content.opf");
	const hrefOf = new Map(Array.from(opf.matchAll(/<item id="([^"]+)" href="([^"]+)"/g), (m) => [m[1], m[2]]));
	const spine = Array.from(opf.matchAll(/<itemref idref="([^"]+)"\/>/g), (m) => hrefOf.get(m[1]) ?? "");
	const chapters: Chapter[] = [];
	for (const [i, href] of spine.entries()) {
		const html = await read(href);
		const body = /<body>([\s\S]*)<\/body>/.exec(html)?.[1] ?? "";
		const { document } = parseHTML(`<!DOCTYPE html><html><body><div class="tmr-spine-item">${body}</div></body></html>`);
		const root = document.querySelector(".tmr-spine-item") as unknown as HTMLElement;
		chapters.push({ href, html, root, blocks: extractBlocks(root, i, null) });
	}
	return {
		entries: Object.values(zip.files).filter((f) => !f.dir).map((f) => f.name),
		bytes: async (name) => {
			const f = zip.file(name);
			assert.ok(f, `${name} is in the zip`);
			return f.async("uint8array");
		},
		opf,
		nav: await read("nav.xhtml"),
		container: await read("META-INF/container.xml"),
		chapters,
		paths,
	};
}

function spoken(c: Converted): string[] {
	return c.chapters.flatMap((ch) => ch.blocks.filter((b) => !b.skipped).map((b) => b.text));
}

interface Entry {
	label: string;
	href: string;
	children: Entry[];
}

/** The Contents as the nav file holds it. */
function toc(nav: string): Entry[] {
	const { document } = parseHTML(nav);
	const walk = (ol: Element | null): Entry[] => Array.from(ol?.children ?? []).map((li) => {
		const a = li.querySelector("a");
		return {
			label: a?.textContent ?? "",
			href: a?.getAttribute("href") ?? "",
			children: walk(Array.from(li.children).find((k) => k.localName === "ol") ?? null),
		};
	});
	return walk(document.querySelector("nav > ol"));
}

const labels = (entries: Entry[]): unknown[] => entries.map((e) => e.children.length ? [e.label, labels(e.children)] : e.label);

/** linkedom accepts broken XML, so the strict parse a phone does is checked here by hand. */
function assertWellFormed(xml: string, name: string): void {
	for (const m of xml.matchAll(/&([^;\s]*);?/g)) {
		assert.match(m[0], /^&(amp|lt|gt|quot|apos);$/, `${name}: only the five XML entities, found ${m[0]}`);
	}
	const body = xml.replace(/^<\?xml[^>]*\?>/, "");
	const tags = Array.from(body.matchAll(/<(\/?)([A-Za-z][\w:.-]*)((?:\s+[\w:.-]+="[^"<]*")*)\s*(\/?)>/g));
	assert.equal(tags.length, (body.match(/</g) ?? []).length, `${name}: every < starts a tag`);
	const open: string[] = [];
	for (const [, close, tag, , self] of tags) {
		if (self) continue;
		if (!close) open.push(tag);
		else assert.equal(open.pop(), tag, `${name}: </${tag}> closes the open element`);
	}
	assert.deepEqual(open, [], `${name}: every element is closed`);
}

/** The reader's own isRegisterableBlock, compiled from pretext-layer.ts: importing that module pulls in
 *  the initials worker, which only the plugin build provides. */
const isRegisterableBlock = ((): ((el: HTMLElement) => boolean) => {
	const src = readFileSync(new URL("../pretext-layer.ts", import.meta.url), "utf8");
	const nested = /^const NESTED_BLOCK_SELECTOR = ("[^"]*");$/m.exec(src)?.[1];
	const at = src.indexOf("export function isRegisterableBlock(el: HTMLElement): boolean {");
	assert.ok(nested && at >= 0, "pretext-layer.ts has isRegisterableBlock");
	const body = src.slice(src.indexOf("{", at) + 1, src.indexOf("\n}\n", at));
	const check = compileFunction(body, ["el", "NESTED_BLOCK_SELECTOR"]) as (el: HTMLElement, selector: string) => boolean;
	return (el) => check(el, JSON.parse(nested) as string);
})();

const FIXTURES = new URL("../tests/fixtures/md/", import.meta.url);
const fixtureNames = readdirSync(FIXTURES).filter((f) => f.endsWith(".md")).sort();
const fixture = (name: string): string => readFileSync(new URL(name, FIXTURES), "utf8");

test("MD-1 frontmatter is not shown or spoken, and no property is read", async () => {
	const c = await convert("---\ntags: [a]\nreadwise: true\n---\n# T\nBody.");
	assert.deepEqual(spoken(c), ["T", "Body."]);
	assert.doesNotMatch(c.chapters[0].html, /readwise|tags/);

	assert.deepEqual(spoken(await convert("---\na: 1\n...\nClosed by dots.")), ["Closed by dots."]);
	assert.doesNotMatch((await convert("---\nlang: es\n---\nHola.")).opf, /dc:language/);

	const later = await convert("Intro.\n\n---\n\nMore.");
	assert.equal(later.chapters[0].root.querySelectorAll("hr").length, 1, "a --- later in the note is a rule");
	assert.deepEqual(spoken(later), ["Intro.", "More."]);

	const unclosed = await convert("---\nNot closed.");
	assert.equal(unclosed.chapters[0].root.querySelectorAll("hr").length, 1, "an unclosed --- at the start is a rule");
	assert.deepEqual(spoken(unclosed), ["Not closed."]);
});

test("MD-2 byte order mark, CRLF and a lone CR are normalised", async () => {
	const c = await convert("\uFEFF---\r\na: 1\r\n---\r\nText\r\n");
	assert.deepEqual(spoken(c), ["Text"]);
	assert.equal(c.chapters[0].root.querySelectorAll("p").length, 1);
	assert.doesNotMatch(c.chapters[0].html, /[\r\uFEFF]/);
	assert.deepEqual(spoken(await convert("---\ra: 1\r---\rText")), ["Text"], "lone CR frontmatter");

	for (const text of ["A\rB", "A\r\nB"]) {
		const lines = await convert(text);
		const p = lines.chapters[0].root.querySelectorAll("p");
		assert.equal(p.length, 1, JSON.stringify(text));
		assert.equal(p[0].querySelectorAll("br").length, 1, `${JSON.stringify(text)} gives two lines`);
		assert.deepEqual(spoken(lines), ["A\nB"]);
	}
});

test("MD-16 headings: sequential ids, inline marks kept, setext, Contents for levels 1 to 3", async () => {
	const c = await convert("# ***Copywriting***\n\nSetext\n===\n\nSub\n---\n\n### c\n\n##### e\n\n# a\n\n###### f\n\n## b\n\n# a");
	const root = c.chapters[0].root;
	const first = root.querySelector("h1");
	assert.equal(first?.innerHTML, "<em><strong>Copywriting</strong></em>");
	const ids = Array.from(root.querySelectorAll("h1, h2, h3, h4, h5, h6"), (h) => h.id);
	assert.deepEqual(ids, ["md-h0", "md-h1", "md-h2", "md-h3", "md-h4", "md-h5", "md-h6", "md-h7", "md-h8"]);
	assert.equal(root.querySelector("#md-h1")?.localName, "h1", "setext level 1");
	assert.equal(root.querySelector("#md-h2")?.localName, "h2", "setext level 2");
	assert.deepEqual(spoken(c), ["Copywriting", "Setext", "Sub", "c", "e", "a", "f", "b", "a"]);
	assert.deepEqual(labels(toc(c.nav)), ["Copywriting", ["Setext", [["Sub", ["c"]]]], ["a", ["b"]], "a"]);
	assert.equal(toc(c.nav)[0].href, "doc-0.xhtml#md-h0");
	assert.equal(toc(c.nav)[3].href, "doc-0.xhtml#md-h8", "a repeated heading text has its own id");
});

test("MD-17 Contents: the title entry, a single root flattened, labels escaped", async () => {
	const none = toc((await convert("Just text.")).nav);
	assert.deepEqual(none, [{ label: "T", href: "doc-0.xhtml", children: [] }]);

	const root = toc((await convert("# Root\n\nText.\n\n## A\n\n## B")).nav);
	assert.deepEqual(labels(root), ["Root", "A", "B"]);
	assert.deepEqual(root.map((e) => e.href), ["doc-0.xhtml#md-h0", "doc-0.xhtml#md-h1", "doc-0.xhtml#md-h2"]);

	const intro = toc((await convert("Intro.\n\n# One\n\n## Two")).nav);
	assert.deepEqual(labels(intro), ["T", ["One", ["Two"]]]);
	assert.equal(intro[0].href, "doc-0.xhtml");

	assert.deepEqual(labels(toc((await convert("#### Small\n\n# Big")).nav)), ["T", "Big"], "a level 4 start is not an entry");
	assert.deepEqual(labels(toc((await convert("#\n\n# Big")).nav)), ["T", "Big"], "an empty heading is not an entry");
	assert.deepEqual(labels(toc((await convert("# One\n\n# Two")).nav)), ["One", "Two"]);
	assert.deepEqual(labels(toc((await convert("> # Quoted\n\n# Top")).nav)), ["T", "Top"], "a heading inside a quote is not an entry");

	const odd = await convert(`# Fish & chips "now" 'ok' 1 < 2`, new Map(), `A & B "c" 'd'`);
	assert.match(odd.nav, /<a href="doc-0\.xhtml#md-h0">Fish &amp; chips &quot;now&quot; &apos;ok&apos; 1 &lt; 2<\/a>/);
	assert.match(odd.nav, /<title>A &amp; B &quot;c&quot; &apos;d&apos;<\/title>/);
	assert.deepEqual(labels(toc(odd.nav)), [`Fish & chips "now" 'ok' 1 < 2`]);
});

test("MD-19 an empty note and a frontmatter-only note give one document with an unspoken message", async () => {
	for (const text of ["", "  \n\n", "---\na: 1\n---\n", "---\n---"]) {
		const c = await convert(text);
		assert.equal(c.chapters.length, 1, JSON.stringify(text));
		const message = c.chapters[0].root.querySelectorAll("p");
		assert.equal(message.length, 1);
		assert.equal(message[0].textContent, "This note is empty.");
		assert.equal(message[0].getAttribute("class"), "tmr-unspoken");
		assert.deepEqual(spoken(c), [], "the message is not read");
		assert.deepEqual(labels(toc(c.nav)), ["T"]);
	}
});

test("MD-20 OPF, nav and container are well-formed XML with only the five entities", async () => {
	const notes: [string, string][] = fixtureNames.map((f) => [f.replace(/\.md$/, ""), fixture(f)]);
	notes.push([`Odd <name> & "quotes" 'too'`, `# A & B\n\n## <b>bold</b> "x"\n\nText & more.`], ["Empty", ""]);
	assert.ok(fixtureNames.length >= 6, "the fixtures are found");
	for (const [title, text] of notes) {
		const c = await convert(text, new Map(), title);
		assertWellFormed(c.opf, `${title}: content.opf`);
		assertWellFormed(c.nav, `${title}: nav.xhtml`);
		assertWellFormed(c.container, `${title}: container.xml`);
	}
});

test("MD-21 the title is escaped, and zip entry names are generated", async () => {
	const name = "Café d'Ana “notes” – día 1";
	const c = await convert(fixture(`${name}.md`), new Map(), name);
	const escaped = "Café d&apos;Ana “notes” – día 1";
	assert.ok(c.opf.includes(`<dc:title>${escaped}</dc:title>`));
	assert.ok(c.opf.includes(`<dc:identifier id="uid">note:${escaped}</dc:identifier>`));
	assert.ok(c.nav.includes(`<title>${escaped}</title>`));
	assert.equal(c.entries[0], "mimetype", "mimetype comes first");
	for (const entry of c.entries) {
		assert.match(entry, /^(mimetype|META-INF\/container\.xml|content\.opf|nav\.xhtml|doc-\d+\.xhtml|images\/img-\d+\.[a-z0-9]+)$/, entry);
		assert.doesNotMatch(entry, /note/i, entry);
	}
	assert.equal(c.chapters.length, 1);
	assert.deepEqual(labels(toc(c.nav)), ["Café d'Ana: día 1", "Lo que aprendimos"]);
});

/** The chapter body as written by the converter, and its parsed root. */
async function page(text: string): Promise<{ c: Converted; html: string; root: HTMLElement }> {
	const c = await convert(text);
	const html = /<body>([\s\S]*)<\/body>/.exec(c.chapters[0].html)?.[1] ?? "";
	return { c, html, root: c.chapters[0].root };
}

test("MD-3 a source reference at the end of a highlight is shown and still a link, but not spoken", async () => {
	for (const [label, href] of [["View Highlight", "https://a.org/1"], ["View Tweet", "https://b.org/2"], ["Location 12", "https://c.org/3"]]) {
		const { c, root } = await page(`- The highlight text. ([${label}](${href}))`);
		assert.deepEqual(spoken(c), ["The highlight text."], label);
		const a = root.querySelector(`a[href="${href}"]`);
		assert.equal(a?.textContent, label, `${label} is still a link`);
		assert.equal(a?.parentElement?.getAttribute("class"), "tmr-unspoken");
		assert.equal(a?.parentElement?.textContent, `(${label})`, "the parentheses are shown with it");
	}
	assert.deepEqual(spoken(await convert("A paragraph ends here. ([View Highlight](https://a.org))")), ["A paragraph ends here."]);
	assert.deepEqual(spoken(await convert("Two lines\nand a source ([s](https://a.org))")), ["Two lines\nand a source"]);

	assert.deepEqual(spoken(await convert("Some (see [the docs](https://x.org))")), ["Some (see the docs)"]);
	// A13: a reference in mid-sentence is a reference too.
	assert.deepEqual(spoken(await convert("Read the paper ([Smith 2020](https://doi.org/x)) today.")), ["Read the paper today."]);
	assert.deepEqual(spoken(await convert("A ([ref](https://x.org)) mid-sentence ([end](https://y.org))")), ["A mid-sentence"]);
	assert.deepEqual(spoken(await convert("Two in one place ([a](https://a.org) [b](https://b.org))")), ["Two in one place (a b)"]);
	assert.deepEqual(spoken(await convert("A note link ([other](Other.md))")), ["A note link (other)"], "only a web link is a reference");
	assert.deepEqual(spoken(await convert("- first line ([r](https://a.org))\n  lazy second line")), ["first line\nlazy second line"],
		"the end of a list item's first line");
});

test("MD-4 addresses show their host and stay links; a label with only an address is not spoken", async () => {
	const bare = await page("See https://example.com/a?b for more.");
	assert.equal(bare.root.querySelector('a[href="https://example.com/a?b"]')?.textContent, "example.com");
	assert.deepEqual(spoken(bare.c), ["See example.com for more."]);

	const angle = await page("<https://x.org/a>");
	assert.equal(angle.root.querySelector('a[href="https://x.org/a"]')?.textContent, "x.org");
	assert.deepEqual(spoken(angle.c), ["x.org"]);
	assert.deepEqual(spoken(await convert("[https://Www.Example.com/p](https://Www.Example.com/p) and [text](https://x.org)")),
		["example.com and text"], "A12: the host loses www.");

	for (const text of ["- URL: https://x.org/p", "Source: <https://x.org>", "**Source link:** https://x.org", "- Full URL here: https://x.org"]) {
		const { c, root } = await page(text);
		assert.deepEqual(spoken(c), [], text);
		assert.equal(root.querySelector('a[href^="https://x.org"]')?.textContent, "x.org", `${text}: still shown`);
	}
	const idn = await page("Shops: https://bücher.example/a here");
	assert.equal(idn.root.querySelector("a")?.textContent, "bücher.example", "the host as written, not its punycode");
	assert.deepEqual(spoken(await convert("Read this one now: https://x.org")), ["Read this one now: x.org"], "four words are not a label");
	assert.deepEqual(spoken(await convert("URL: https://x.org and more")), ["URL: x.org and more"]);
	assert.deepEqual(spoken(await convert("- Author: [[Jane Doe]]")), ["Author: Jane Doe"]);

	const mail = await page("Write to <a@b.org> or mailto:c@d.org today.");
	assert.deepEqual(spoken(mail.c), ["Write to a@b.org or c@d.org today."]);
	assert.doesNotMatch(mail.html, /<a\b/, "mail addresses are plain text");
});

test("MD-5 wikilinks become their text, in every form", async () => {
	const cases: [string, string][] = [
		["[[A]]", "A"], ["[[F/A]]", "A"], ["[[A|b]]", "b"], ["[[A#H]]", "A: H"], ["[[#H]]", "H"], ["[[A#^id]]", "A"],
		["[[A#H#I]]", "A: H: I"], ["[[F/A#H|alias]]", "alias"], ["[[A.md]]", "A"], ["[[A | spaced ]]", "spaced"],
	];
	for (const [link, text] of cases) {
		const { c, html } = await page(`x ${link} y`);
		assert.deepEqual(spoken(c), [`x ${text} y`], link);
		assert.doesNotMatch(html, /<a\b|\[\[|\]\]/, link);
	}
	assert.deepEqual(spoken(await convert("x [[#^id]] y")), ["x y"], "a block in this note has no words");
	assert.deepEqual(spoken(await convert("[[A|#not-a-tag]]")), ["#not-a-tag"], "an alias is shown as written");

	const table = await page("| a | b |\n|---|---|\n| [[Note\\|shown]] | [[F/Other]] |");
	assert.equal(table.root.querySelectorAll("td").length, 2, "the escaped bar does not split the cell");
	assert.equal(table.root.querySelectorAll("td")[0].textContent, "shown");
	assert.equal(table.root.querySelectorAll("td")[1].textContent, "Other");
});

test("MD-6 Markdown links to notes, files and other schemes become their text", async () => {
	const cases: [string, string][] = [
		["[Market research.md](./Market%20research.md)", "Market research"], ["[x](obsidian://open?x)", "x"],
		["[the plain note](<Plain note.md>)", "the plain note"], ["[part](#Heading)", "part"], ["[f](file:///a.pdf)", "f"],
		["[j](javascript:alert(1))", "j"], ["[m](mailto:a@b.org)", "m"], ["[*em* text.md](n.md)", "em text"],
	];
	for (const [link, text] of cases) {
		const { c, html } = await page(`See ${link}.`);
		assert.deepEqual(spoken(c), [`See ${text}.`], link);
		assert.doesNotMatch(html, /<a\b|javascript|obsidian:|file:/, link);
	}
});

test("MD-9 callouts: title in bold, the type when there is none, foldable shown open, nested, unknown types", async () => {
	const plain = await page("> [!note]\n> A body.");
	const quote = plain.root.querySelector("blockquote");
	assert.equal(quote?.getAttribute("class"), "md-callout");
	assert.equal(quote?.getAttribute("data-callout"), "note");
	assert.equal(quote?.querySelector("p > strong")?.textContent, "Note");
	assert.deepEqual(spoken(plain.c), ["Note", "A body."]);

	assert.deepEqual(spoken(await convert("> [!tip] A *custom* title\n> The body, **bold**.")), ["A custom title", "The body, bold."]);
	assert.deepEqual(spoken(await convert("> [!faq]+ Starts open\n> Shown.\n\n> [!faq]- Starts closed\n> Shown too.")),
		["Starts open", "Shown.", "Starts closed", "Shown too."]);
	assert.deepEqual(spoken(await convert("> [!WARNING]\n> Upper case.")), ["Warning", "Upper case."]);
	assert.deepEqual(spoken(await convert("> [!banana] Unknown\n> Read like a note.")), ["Unknown", "Read like a note."]);
	assert.deepEqual(spoken(await convert("> [!quote] Title only")), ["Title only"]);

	const nested = await page("> [!info] Outer\n> Outer text.\n> > [!example] Inner\n> > Inner text.");
	assert.deepEqual(Array.from(nested.root.querySelectorAll("blockquote"), (b) => b.getAttribute("data-callout")), ["info", "example"]);
	assert.deepEqual(spoken(nested.c), ["Outer", "Outer text.", "Inner", "Inner text."]);

	const all = await page("> [!note]\n> a\n\n> [!tip]- t\n> b\n\n> Just a quote.\n\n> [!info] o\n> > [!example] i\n> > c");
	assert.ok(spoken(all.c).every((s) => !s.includes("[!")), "no [! is ever spoken");
	assert.doesNotMatch(all.html, /callout-/, "no callout- class");
	assert.equal(all.root.querySelectorAll("blockquote.md-callout").length, 4, "a plain quote is not a callout");
});

test("MD-10 footnotes: references, endnotes and back links carry their roles", async () => {
	const { c, root } = await page("A sentence.[^1] Another.[^gardens] Inline.^[Lives here.] Again.[^1]\n\n[^1]: The first.\n[^gardens]: Named, *italic*.");
	const refs = Array.from(root.querySelectorAll('a[role="doc-noteref"]'));
	assert.deepEqual(refs.map((a) => a.getAttribute("href")),
		["doc-0.xhtml#md-fn1", "doc-0.xhtml#md-fn2", "doc-0.xhtml#md-fn3", "doc-0.xhtml#md-fn1"]);
	assert.deepEqual(refs.map((a) => a.id), ["md-fnref1", "md-fnref2", "md-fnref3", "md-fnref1-1"]);
	assert.equal(refs[0].parentElement?.localName, "sup");
	const notes = root.querySelector('section[role="doc-endnotes"]');
	assert.deepEqual(Array.from(notes?.querySelectorAll("li") ?? [], (li) => li.id), ["md-fn1", "md-fn2", "md-fn3"]);
	const back = Array.from(root.querySelectorAll('a[role="doc-backlink"]'), (a) => a.getAttribute("href"));
	assert.deepEqual(back, ["doc-0.xhtml#md-fnref1", "doc-0.xhtml#md-fnref1-1", "doc-0.xhtml#md-fnref2", "doc-0.xhtml#md-fnref3"]);
	for (const id of [...back.map((h) => h?.split("#")[1]), "md-fn1", "md-fn2", "md-fn3"]) assert.ok(root.querySelector(`#${id ?? ""}`), id);

	assert.deepEqual(spoken(c), ["A sentence. Another. Inline. Again."], "references are not spoken");
	const blocks = c.chapters[0].blocks;
	const noteBlocks = blocks.filter((b) => b.skipped === "footnote");
	assert.deepEqual(noteBlocks.map((b) => b.text), ["The first.", "Named, italic.", "Lives here."],
		"definitions are footnotes, and their back links are never spoken");
});

test("MD-11 task items: no checkbox, a data-task state, the text without brackets", async () => {
	const { c, root, html } = await page("- [ ] Turn the compost\n- [x] Buy seeds\n- [-] Cancelled\n- Plain item\n- [ab] Not a task\n\n1. [X] Ordered");
	const items = Array.from(root.querySelectorAll("li"));
	assert.deepEqual(items.map((li) => li.getAttribute("data-task")), ["todo", "done", "done", null, null, "done"]);
	assert.deepEqual(items.map((li) => li.className), ["md-task", "md-task", "md-task", "", "", "md-task"]);
	assert.doesNotMatch(html, /<input/);
	assert.deepEqual(spoken(c), ["Turn the compost", "Buy seeds", "Cancelled", "Plain item", "[ab] Not a task", "Ordered"]);

	const nested = await page("- [x] Mend the fence\n  - [ ] Find the hammer");
	assert.deepEqual(spoken(nested.c), ["Mend the fence", "Find the hammer"]);
	assert.equal(nested.root.querySelector('li[data-task="done"] > p')?.textContent, "Mend the fence");
});

test("MD-12 code is never rewritten by any rule", async () => {
	const line = "%%c%% $x$ $$y$$ #tag C# [[x]] ![[p.png]] ![a](p.png) ==m== ~~s~~ [^1] ^[i] [!note] [ ] <b>h</b> "
		+ "([r](https://a.org)) [l](n.md) https://x.org URL: https://x.org ^id";
	const lines = [line, "> [!note] Title", "- [ ] task", "%%", "$$", "x", "$$", "<script>s</script>", "<!-- c -->"];
	const block = lines.join("\n");
	const forms: [string, string][] = [
		["```\n" + block + "\n```", block + "\n"],
		["~~~js\n" + block + "\n~~~", block + "\n"],
		// A10: indented text is no longer code; an indented fence still is.
		["Before.\n\n" + ["```", ...lines, "```"].map((l) => "    " + l).join("\n"), block + "\n"],
		["- item\n\n  ```\n  " + lines.join("\n  ") + "\n  ```", block + "\n"],
		["> ```\n> " + lines.join("\n> ") + "\n> ```", block + "\n"],
	];
	for (const [text, expected] of forms) {
		const { root } = await page(text);
		assert.equal(root.querySelector("pre > code")?.textContent, expected, text.slice(0, 12));
	}
	assert.equal((await page("Before.\n\n" + lines.map((l) => "    " + l).join("\n"))).root.querySelector("pre"), null,
		"text indented four spaces is not code (A10)");
	const inline = await page("Text `" + line + "` and #real ^id");
	assert.equal(inline.root.querySelector("p > code")?.textContent, line);
	assert.deepEqual(spoken(inline.c), ["Text and real"], "long inline code is not spoken, as in books");
	assert.match(inline.html, /<\/code> and <span class="tmr-unspoken">#<\/span>real<\/p>/, "the rules still apply outside the code");

	const dataview = await page("```dataview\nTABLE x FROM #reading\n```");
	assert.equal(dataview.root.querySelector("pre > code")?.textContent, "TABLE x FROM #reading\n");
	assert.deepEqual(spoken(dataview.c), [], "a plugin block is code and not spoken");
});

test("MD-13 maths follows Obsidian's rule for $: shown as its source, never spoken; prices stay text", async () => {
	const inline = await page("Euler: $e^{i\\pi} + 1 = 0$ and $$\\int x$$ here.");
	assert.deepEqual(Array.from(inline.root.querySelectorAll("code"), (c) => [c.getAttribute("class"), c.textContent]),
		[["tmr-unspoken", "e^{i\\pi} + 1 = 0"], ["tmr-unspoken", "\\int x"]]);
	assert.deepEqual(spoken(inline.c), ["Euler: and here."]);

	for (const text of ["$$\n\\int_0^1 x^2 \\, dx\n$$", "$$\\int_0^1 x^2 \\, dx$$", "$$ \\int_0^1\nx^2 \\, dx $$"]) {
		const { c, root } = await page(`Before.\n${text}\nAfter.`);
		const pre = root.querySelector("pre");
		assert.equal(pre?.getAttribute("class"), "tmr-unspoken", text);
		assert.match(pre?.textContent ?? "", /^\\int_0\^1\s+x\^2 \\, dx$/, text);
		assert.deepEqual(spoken(c), ["Before.", "After."], text);
	}

	for (const text of ["It cost $5 and $6 later.", "Escaped \\$5 and \\$x\\$.", "A $ x$ pair.", "Not $x$5 either.", "$$ unclosed"]) {
		const { c, root } = await page(text);
		assert.equal(root.querySelectorAll("code, pre").length, 0, text);
		assert.deepEqual(spoken(c), [text.replace(/\\\$/g, "$")], text);
	}
});

test("MD-14 tags are spoken without their #; not in code, links, C# or issue#5", async () => {
	const { c, html } = await page("Read #reading and #area/topic, #2026-plan.\n#start of a line");
	assert.deepEqual(spoken(c), ["Read reading and area/topic, 2026-plan.\nstart of a line"]);
	assert.equal((html.match(/<span class="tmr-unspoken">#<\/span>/g) ?? []).length, 4, "the # is shown");
	assert.match(html, /#<\/span>reading and/);

	for (const text of ["C# and issue#5 and #123 and **b**#c", "A [link #x](https://a.org)", "Code `#x`"]) {
		const { html: out } = await page(text);
		assert.doesNotMatch(out, /tmr-unspoken/, text);
	}
	// Changed on purpose (ruling 11, L-DESK-3-01): a heading's tag is spoken without its #; the label shows it.
	const heading = await page("## About #topic\n\n# Heading");
	assert.deepEqual(spoken(heading.c), ["About topic", "Heading"]);
	assert.deepEqual(labels(toc(heading.c.nav)), ["About #topic", "Heading"]);
});

test("MD-15 comments and raw HTML: structure kept, nothing that runs, no attribute from the note", async () => {
	assert.deepEqual(spoken(await convert("A %%hidden%% sentence.\n\n%%\nA block\n\ncomment.\n%%\n\nAfter.")), ["A sentence.", "After."]);
	assert.deepEqual(spoken(await convert("Kept %%unclosed to the end\nof the paragraph\n\nNext.")), ["Kept", "Next."]);
	assert.deepEqual(spoken(await convert("%%\nUnclosed block.\n\nAll of it.")), [], "an unclosed block comment runs to the end");
	assert.deepEqual(spoken(await convert("<!-- A comment. -->\n\nText <!-- inline --> here.")), ["Text here."]);

	const structure = await page("<p>A</p>\n<h2>B</h2>\n<ul><li>C</li></ul>");
	assert.match(structure.html, /<p>A<\/p>\n<h2>B<\/h2>\n<ul><li>C<\/li><\/ul>/);
	assert.deepEqual(spoken(structure.c), ["A", "B", "C"]);
	assert.deepEqual(labels(toc(structure.c.nav)), ["T"], "raw headings are not Contents entries");

	assert.match((await page('<section class="x"><p class="y">T</p></section>')).html, /^\n?<p>T<\/p>\n?$/);
	assert.match((await page('Go <a href="https://x.org" onclick="bad()" class="c">t</a>.')).html, /Go <a href="https:\/\/x\.org">t<\/a>\./);
	for (const text of ['Go <a href="javascript:bad()">t</a>.', 'Go <a href="/local">t</a>.', "Go <a>t</a>."]) {
		const { c, html } = await page(text);
		assert.doesNotMatch(html, /<a\b/, text);
		assert.deepEqual(spoken(c), ["Go t."], text);
	}
	const quoted = await page(`Go <a href='https://x.org/"onmouseover="bad()'>t</a> now.`);
	assert.doesNotMatch(quoted.html, /\sonmouseover=/, "a single-quoted href cannot carry an attribute");
	assert.match(quoted.html, /<a href="https:\/\/x\.org\/&quot;onmouseover=&quot;bad\(\)">t<\/a>/);
	assert.deepEqual(Array.from(quoted.root.querySelector("a")?.attributes ?? [], (a) => a.name), ["href"]);
	for (const text of ['Go <a href="https://x.org"/> now.', "Go <a/> now."]) assert.doesNotMatch((await page(text)).html, /<a\b/, text);
	assert.match((await page('Open <a href="https://x.org">left open')).html, /<a href="https:\/\/x\.org">left open<\/a>/,
		"a kept link is closed");
	assert.match((await page('<div><a href="https://x.org">open block</div>')).html, /<a href="https:\/\/x\.org">open block\n?<\/a>/,
		"also in an HTML block");
	assert.match((await page("<div>1 < 2 &amp; 3</div>")).html, /<p>1 &lt; 2 &amp; 3<\/p>/, "a < that starts no tag, and an entity as written");

	const bad = ["<script>bad()</script>", "<style>bad{}</style>", '<iframe src="x">bad</iframe>', '<svg onload="bad()">bad</svg>',
		"<template>bad</template>", "<noscript>bad</noscript>", "<script>bad()", "<svg><svg>bad</svg>bad</svg>",
		"<textarea>bad</textarea>", "<object>bad</object>", "<math><mi>bad</mi></math>", "<select><option>bad</option></select>",
		"<head>bad</head>", "<title>bad</title>"];
	for (const tag of bad) {
		for (const text of [tag, `Text ${tag} more`]) {
			const { c, html } = await page(text);
			assert.doesNotMatch(html, /bad/, text);
			assert.ok(spoken(c).every((s) => !s.includes("bad")), text);
		}
	}
	assert.deepEqual(spoken(await convert("Text <script>bad()</script> more.")), ["Text more."]);
	assert.deepEqual(spoken(await convert("<svg><svg/>bad</svg>after words")), ["after words"], "a self-closing tag of the dropped element opens nothing");
	assert.deepEqual(spoken(await convert("Before <textarea>secret words</textarea> <object>obj words</object> <math><mi>x</mi></math> <title>title words</title> after.")),
		["Before after."]);

	const details = await page("<details><summary>S</summary>T</details>");
	assert.equal(details.root.querySelectorAll("p").length, 1);
	assert.deepEqual(spoken(details.c), ["S T"]);
	assert.deepEqual(spoken(await convert("<product>x</product>")), ["x"]);
	assert.deepEqual(spoken(await convert("<div>One</div>\n<div>Two</div>")), ["One Two"]);
	assert.match((await page("a<br>b")).html, /a<br \/>b/);
	const lt = await page("a < b and a<b");
	assert.match(lt.html, /a &lt; b and a&lt;b/);
	assert.deepEqual(spoken(lt.c), ["a < b and a<b"]);
	assert.deepEqual(spoken(await convert("<!DOCTYPE html>\n\nA <?php x ?> b <![CDATA[c]]> d")), ["A b d"]);

	const attrs = await page('<div class="evil" id="evil" style="evil" onclick="evil()"><p class="evil" onmouseover="evil">T</p></div>\n\n'
		+ 'Inline <span style="evil" class="evil" id="evil">s</span> <b onclick="evil" class="evil">b</b> '
		+ '<img src="x" onerror="evil()"> <a href="https://x.org" id="evil" style="evil">a</a>');
	assert.doesNotMatch(attrs.html, /evil|on\w+=|style=/);
	assert.deepEqual(spoken(attrs.c), ["T", "Inline s b a"]);
});

test("MD-23 a list item that holds a nested list keeps its own paragraph", async () => {
	const { c, root } = await page("- Highlight text ([View Highlight](https://a.org))\n    - Note: mine");
	const item = root.querySelector("ul > li");
	assert.deepEqual(Array.from(item?.children ?? [], (k) => k.localName), ["p", "ul"]);
	assert.equal(item?.querySelector("p")?.textContent, "Highlight text (View Highlight)");
	assert.equal(item?.querySelector("ul > li")?.innerHTML, "Note: mine");
	assert.deepEqual(spoken(c), ["Highlight text", "Note: mine"]);

	const flat = await page("- one\n- two");
	assert.equal(flat.root.querySelectorAll("p").length, 0, "leaf items stay plain");
	assert.deepEqual(Array.from(flat.root.querySelectorAll("li"), (li) => li.innerHTML), ["one", "two"]);
});

test("L-PHONE-3-04 a tight item that holds a nested list is an li.md-item-text, whose text notes give no paragraph gap", async () => {
	const { root, c, html } = await page("- Highlight text ([View Highlight](https://a.org))\n    - Note: mine\n- Next highlight");
	const item = root.querySelector("ul > li");
	assert.equal(item?.getAttribute("class"), "md-item-text");
	assert.ok(html.includes("<p>Highlight text "), "the item text is still a plain <p>");
	assert.ok(item?.querySelector("p > .tmr-unspoken a"), "the faint reference is still inside the item text");
	assert.equal(item?.querySelector("ul > li")?.classList.contains("md-item-text"), false, "a leaf sub-item stays plain");
	assert.equal(root.querySelectorAll("li")[2]?.classList.contains("md-item-text"), false);
	assert.deepEqual(spoken(c), ["Highlight text", "Note: mine", "Next highlight"]);
	const forms = ["1. one\n    1. sub\n2. two", "- A\n    1. sub", "> - quoted\n>     - sub", "> [!note] T\n> - in callout\n>     - sub", "- a\n    - b\n        - c"];
	for (const text of forms) {
		const { root: r } = await page(text);
		const held = Array.from(r.querySelectorAll("li")).filter((li) => li.querySelector("ul, ol"));
		assert.ok(held.length > 0 && held.every((li) => li.classList.contains("md-item-text") && li.firstElementChild?.localName === "p"), text);
	}
	const task = (await page("- [ ] task\n    - [x] sub task")).root.querySelector("li");
	assert.equal(task?.getAttribute("class"), "md-task md-item-text", "a nested task keeps md-task");
	assert.equal(task?.firstElementChild?.localName, "p", "and its first-child paragraph for the box");
	const embedded = await convert("![[Inner]]", new Map([["Inner.md", "- outer\n    - inner"]]));
	assert.equal(embedded.chapters[0].root.querySelectorAll("li.md-item-text").length, 1, "inside an embedded note");
	const loose = await page("- one\n\n    - sub\n\n- two");
	assert.ok(loose.root.querySelectorAll("li > p").length > 0);
	assert.equal(loose.root.querySelectorAll(".md-item-text").length, 0, "a loose list keeps its paragraphs as they are");
	assert.equal((await page("- one\n- two")).root.querySelectorAll(".md-item-text").length, 0, "leaf items stay plain li");
});

test("block ids at the end of a block are removed", async () => {
	assert.deepEqual(spoken(await convert("This has an id. ^abc123")), ["This has an id."]);
	assert.deepEqual(spoken(await convert("- An item ^a1\n  - sub ^b-2")), ["An item", "sub"]);
	assert.deepEqual(spoken(await convert("| a |\n|---|\n| b |\n\n^table-id\n\nAfter.")), ["a", "b", "After."]);
	const alone = await page("Text.\n^id");
	assert.doesNotMatch(alone.html, /<br|\^/);
	assert.doesNotMatch((await page("Before.\n\n^id\n\nAfter.")).html, /<p><\/p>/, "an emptied paragraph is left out");
	assert.deepEqual(spoken(await convert("E = mc^2 and x ^2 here")), ["E = mc^2 and x ^2 here"], "not at the end of the block");
	assert.deepEqual(spoken(await convert("**Bold**^id")), ["Bold^id"], "an id needs a space before it");
});

test("the shapes the owner's notes use most", async () => {
	const todo = await page("> [!todo] This week\n> - [ ] Call Sam\n> - [x] ~~Send~~ the plan");
	assert.equal(todo.root.querySelector("blockquote")?.getAttribute("data-callout"), "todo");
	assert.deepEqual(Array.from(todo.root.querySelectorAll("li"), (li) => li.getAttribute("data-task")), ["todo", "done"]);
	assert.equal(todo.root.querySelector("li s")?.textContent, "Send");
	assert.deepEqual(spoken(todo.c), ["This week", "Call Sam", "Send the plan"]);

	assert.deepEqual(spoken(await convert("> [!abstract]- Summary\n> The hidden body is read.")), ["Summary", "The hidden body is read."]);
	assert.deepEqual(spoken(await convert("- [x] ~~Buy seeds~~\n- [ ] Keep ~~one~~ two")), ["Buy seeds", "Keep one two"]);

	const table = await page("| Name | Note |\n|---|---|\n| **Bold** [[Plain note\\|the plain one]] | ==hi== ~~old~~ *em* |");
	const cells = table.root.querySelectorAll("td");
	assert.equal(cells[0].innerHTML, "<strong>Bold</strong> the plain one");
	assert.equal(cells[1].innerHTML, "<mark>hi</mark> <s>old</s> <em>em</em>");
	assert.ok(spoken(table.c).every((s) => !/\[\[|\||==|~~/.test(s)));

	const refs = await page(["- One. ([View Highlight](https://r.org/1))", "- Two. ([View Highlight](https://r.org/2))",
		"    - Note: My note on two.", "    - Tags: [[habits]] [[small steps]]", "- ==Three== marked. ([Location 9](https://r.org/3))",
		"    - Note: Three's note."].join("\n"));
	assert.deepEqual(spoken(refs.c), ["One.", "Two.", "Note: My note on two.", "Tags: habits small steps", "Three marked.", "Note: Three's note."]);
	assert.equal(refs.root.querySelectorAll("span.tmr-unspoken > a").length, 3, "each reference is still a link");
	assert.equal(refs.root.querySelectorAll("li > p").length, 2, "the items with notes keep a paragraph");
});

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]);
const GIF = new Uint8Array([71, 73, 70, 56, 57, 97, 2]);

/** The pictures of every chapter: [src, alt]. */
const pictures = (c: Converted): string[][] =>
	c.chapters.flatMap((ch) => Array.from(ch.root.querySelectorAll("img"), (img) => [img.getAttribute("src") ?? "", img.getAttribute("alt") ?? ""]));

test("MD-7 pictures: listed once each by vault path, never packed; remote ones and missing ones left out", async () => {
	// A16 changed this test on purpose: pictures used to be read and packed, and one that could not be read was left out.
	// Now none is read or packed, and every picture that exists is listed (broken.png too: drawing it is the webview's business).
	const files: Files = new Map<string, string | Uint8Array>([["sub dir/p.png", PNG], ["Growth 50% plan.png", GIF], ["Raw%E9.png", PNG],
		["Upper.PNG", PNG], ["broken.png", "not bytes"]]);
	const { source, reads } = tracked(fakeSource(files));
	const c = await convertWith(["![[sub dir/p.png|200]]", "![first](sub%20dir/p.png)", "![second|100x60](<sub dir/p.png>)",
		"![[sub dir/p.png|A caption]]", "![](<Growth 50% plan.png>)", "![raw](Raw%E9.png)", "![[Upper.PNG]]", "![[broken.png]]"].join("\n\n"), source);
	assert.ok(!c.entries.some((e) => e.startsWith("images/")), "no picture is in the zip");
	assert.deepEqual(pictures(c), [["images/img-0.png", ""], ["images/img-0.png", "first"], ["images/img-0.png", "second"], ["images/img-0.png", "A caption"],
		["images/img-1.png", ""], ["images/img-2.png", "raw"], ["images/img-3.png", ""], ["images/img-4.png", ""]], "the size suffix is dropped, the alt kept");
	assert.deepEqual([...c.paths], [["images/img-0.png", "sub dir/p.png"], ["images/img-1.png", "Growth 50% plan.png"],
		["images/img-2.png", "Raw%E9.png"], ["images/img-3.png", "Upper.PNG"], ["images/img-4.png", "broken.png"]],
	"each picture once, in the order it first appears; a % in the name: the decode does not throw");
	for (const n of [0, 1, 2, 3, 4]) {
		assert.ok(c.opf.includes(`<item id="img${n}" href="images/img-${n}.png" media-type="image/png"/>`), `manifest item ${n}`);
	}
	assert.deepEqual(reads, [], "no picture is read");
	assert.deepEqual(spoken(c), [], "pictures are not spoken");
	// The book rule for a drop-cap picture: an alt of one or two letters opening a paragraph is read.
	assert.deepEqual(spoken(await convert("![A](p.png)nd so on.", new Map([["p.png", PNG]]))), ["And so on."]);
	const types = await convert("![[a.JPG]] ![[b.jpeg]] ![[c.gif]] ![[d.webp]] ![[e.svg]] ![[f.avif]] ![[g.bmp]]",
		new Map(["a.JPG", "b.jpeg", "c.gif", "d.webp", "e.svg", "f.avif", "g.bmp"].map((n) => [n, PNG])));
	assert.deepEqual(Array.from(types.opf.matchAll(/<item id="img\d+" href="([^"]+)" media-type="([^"]+)"\/>/g), (m) => `${m[1]} ${m[2]}`),
		["images/img-0.jpg image/jpeg", "images/img-1.jpeg image/jpeg", "images/img-2.gif image/gif", "images/img-3.webp image/webp",
			"images/img-4.svg image/svg+xml", "images/img-5.avif image/avif", "images/img-6.bmp image/bmp"], "the media type comes from the extension");

	// Even a lookup that would find something for a web address never gets one.
	const remote: Files = new Map<string, string | Uint8Array>([...files, ["https://r.org/x.png", PNG], ["//r.org/y.png", PNG],
		["data:image/png;base64,AAAA", PNG], ["sub dir/p.md", "A note."]]);
	const goneConverted = await convert(["Before.", "![x](https://r.org/x.png)", "![y](//r.org/y.png)", "![z](data:image/png;base64,AAAA)",
		"![[missing.png]]", "![m](missing.png)", "![md](sub%20dir/p.md)", "After ![x](https://r.org/x.png) the text."].join("\n\n"), remote);
	const gone = { c: goneConverted, root: goneConverted.chapters[0].root, html: goneConverted.chapters[0].html };
	assert.equal(gone.root.querySelectorAll("img").length, 0);
	assert.doesNotMatch(gone.html, /<p>\s*<\/p>/, "a paragraph left empty is removed");
	assert.doesNotMatch(gone.html, /r\.org|data:/);
	assert.deepEqual(spoken(gone.c), ["Before.", "After the text."]);
	assert.equal(gone.c.paths.size, 0, "a picture that is not in the vault is not listed");
	assert.doesNotMatch(gone.c.opf, /<item id="img/, "and has no manifest item");

	const inline = await convert('See ![a "q" <b>](sub%20dir/p.png) here.', files);
	assert.equal(inline.chapters[0].root.querySelector("p > img")?.getAttribute("alt"), 'a "q" <b>');
	assert.match(inline.chapters[0].html, /alt="a &quot;q&quot; &lt;b&gt;"/);
	assert.deepEqual(spoken(inline), ["See here."]);
});

test("A16 opening a note reads no picture (V10: 26 pictures)", async () => {
	const names = Array.from({ length: 26 }, (_, i) => `Attachments/Photo ${i + 1}.jpg`);
	const files: Files = new Map<string, string | Uint8Array>(names.map((n) => [n, PNG]));
	files.set("Day.md", "Morning.\n\n![[Attachments/Photo 26.jpg]]");
	const binary: string[] = [];
	// A source that could still read bytes: the converter must never ask.
	const withBytes = { ...tracked(fakeSource(files)).source, readBinary: (path: string) => { binary.push(path); return Promise.resolve(new ArrayBuffer(8)); } };
	const source: NoteSource = withBytes;
	const text = ["# Trip", "", ...names.map((n, i) => `Day ${i + 1} ![[${n}]]`), "", "![[Day]]"].join("\n");
	const c = await convertWith(text, source);
	assert.deepEqual(binary, [], "no picture is read");
	assert.ok(!c.entries.some((e) => e.startsWith("images/")), "no picture is in the zip");
	assert.equal(c.paths.size, 26);
	assert.deepEqual([...c.paths.values()], names, "the picture inside the embedded note is the one already listed");
	assert.equal(c.opf.match(/<item id="img\d+" href="images\/img-\d+\.jpg" media-type="image\/jpeg"\/>/g)?.length, 26);
	assert.equal(c.chapters.flatMap((ch) => Array.from(ch.root.querySelectorAll("img"))).length, 27, "each picture is shown, the embedded one too");
});

test("MD-8 embedded notes are shown and read in place, one level deep; other files show their name", async () => {
	const other = ["---", "tags: [secret-property]", "---", "Other text. ([View Highlight](https://a.org/1))", "", "## Part", "", "Part text.",
		"", "### Sub", "", "Sub text.", "", "## Next", "", "Next text. ^n1", "", "Para one. ^p1", "", "- Item b2 ^b2", "    - Nested of b2",
		"        - Deeper of b2", "- After b2", "", "> Quoted b3.", "> Second line.", "", "^q1", "", "![[Inner]]", "", "![[pic.png]]"].join("\n");
	const files: Files = new Map<string, string | Uint8Array>([["Other.md", other], ["Inner.md", "Inner text must never be read."],
		["pic.png", PNG], ["Bad.md", PNG], ["doc.pdf", PNG]]);
	const run = async (text: string): Promise<{ c: Converted; reads: string[]; root: HTMLElement }> => {
		const { source, reads } = tracked(fakeSource(files));
		const c = await convertWith(text, source);
		return { c, reads, root: c.chapters[0].root };
	};
	const embeds = (root: HTMLElement): Element[] => Array.from(root.querySelectorAll("blockquote.md-embed"));

	const whole = await run("Before.\n\n![[Other]]\n\nAfter.");
	assert.equal(embeds(whole.root).length, 1);
	assert.equal(embeds(whole.root)[0].querySelector(":scope > p > strong")?.textContent, "Other", "the name in bold first");
	assert.deepEqual(spoken(whole.c), ["Before.", "Other", "Other text.", "Part", "Part text.", "Sub", "Sub text.", "Next", "Next text.",
		"Para one.", "Item b2", "Nested of b2", "Deeper of b2", "After b2", "Quoted b3.\nSecond line.", "Inner", "After."]);
	assert.doesNotMatch(whole.c.chapters[0].html, /secret-property|\^p1|\^b2|\^q1/, "no frontmatter and no block id");
	assert.equal(whole.root.querySelector('blockquote.md-embed span.tmr-unspoken > a[href="https://a.org/1"]')?.textContent, "View Highlight",
		"a reference link inside the embed is shown, linked and not spoken");
	assert.deepEqual(pictures(whole.c), [["images/img-0.png", ""]], "a picture inside the embed is shown");
	assert.deepEqual([...whole.c.paths], [["images/img-0.png", "pic.png"]], "by the same route as the note's own pictures (A16)");
	assert.deepEqual(whole.reads, ["Other.md"], "the inner note embed shows its name and is never read; the picture is not read");
	assert.deepEqual(labels(toc(whole.c.nav)), ["T"], "headings inside an embed are not in the Contents");

	assert.equal(embeds((await run("![[Other|An alias]]")).root)[0].querySelector("p > strong")?.textContent, "An alias");

	const cases: [string, string[]][] = [
		["![[Other#Part]]", ["Part", "Part text.", "Sub", "Sub text."]],
		["![[Other#  part ]]", ["Part", "Part text.", "Sub", "Sub text."]],
		["![[Other#Part#Sub]]", ["Sub", "Sub text."]],
		["![[Other#^p1]]", ["Para one."]],
		["![[Other#^n1]]", ["Next text."]],
		["![[Other#^b2]]", ["Item b2", "Nested of b2", "Deeper of b2"]],
		["![[Other#^q1]]", ["Quoted b3.\nSecond line."]],
		["- ![[Other#^p1]]\n- ![[Other#^n1]]", ["Para one.", "Next text."]],
		["> ![[Other#^p1]]", ["Para one."]],
		["> [!note] A callout\n>\n> ![[Other#^p1]]", ["A callout", "Para one."]],
	];
	for (const [text, expected] of cases) {
		const { c, root } = await run(text);
		assert.deepEqual(spoken(c), expected, text);
		assert.ok(embeds(root).length >= 1, `${text}: in an md-embed quote`);
		assert.equal(root.querySelector("blockquote.md-embed > p > strong"), null, `${text}: no name line for a section or block`);
	}
	const item = await run("![[Other#^b2]]");
	assert.equal(item.root.querySelector("blockquote.md-embed > ul > li > ul > li > ul > li")?.textContent, "Deeper of b2", "the item keeps its nesting");
	assert.equal(item.root.querySelector("blockquote.md-embed > blockquote"), null);
	assert.ok((await run("![[Other#^q1]]")).root.querySelector("blockquote.md-embed > blockquote"), "the block before a lone id is the quote");

	const missing = await run("Before.\n\n![[Gone]]\n\n![[Other#No such part]]\n\n![[Other#^nope]]\n\n![[Bad]]\n\nAfter.");
	assert.deepEqual(spoken(missing.c), ["Before.", "Other", "Other", "After."], "a missing note or a failed read gives nothing; a missing part the name");
	assert.equal(embeds(missing.root).length, 0);
	assert.doesNotMatch(missing.c.chapters[0].html, /<p>\s*<\/p>/);
	assert.deepEqual(missing.reads, ["Other.md", "Bad.md"], "the note is read once for all its embeds; a missing one never");

	const sentence = await run("See ![[Other]] and ![[Other#Part]] and ![[Other#^p1]] now.\n\n![[Other#^p1]] opens this one.");
	assert.deepEqual(spoken(sentence.c), ["See Other and Other: Part and Other now.", "Other opens this one."],
		"an embed that shares its paragraph with text shows its name");
	assert.deepEqual(sentence.reads, []);

	const twice = await run("![[Other#Part]]\n\n![[Other#^p1]]\n\n![[Other]]");
	assert.equal(embeds(twice.root).length, 3);
	assert.deepEqual(twice.reads.filter((r) => r === "Other.md"), ["Other.md"], "read once, shown three times");
	const ids = Array.from(twice.root.querySelectorAll("[id]"), (e) => e.id);
	assert.equal(new Set(ids).size, ids.length, "heading ids stay unique");

	const notes: Files = new Map([["N.md", "Embedded.[^1]\n\n[^1]: The embedded note's footnote."]]);
	const fn = await convert("Main.[^1]\n\n![[N]]\n\n![[N]]\n\n[^1]: The main footnote.", notes);
	const root = fn.chapters[0].root;
	const refs = Array.from(root.querySelectorAll('a[role="doc-noteref"]'), (a) => a.getAttribute("href") ?? "");
	assert.deepEqual(refs, ["doc-0.xhtml#md-fn1", "doc-0.xhtml#md-fn2", "doc-0.xhtml#md-fn3"], "footnote ids stay unique");
	for (const href of refs) assert.ok(root.querySelector(`#${href.split("#")[1]}`), href);
	assert.equal(root.querySelector("#md-fn2")?.closest("blockquote.md-embed")?.localName, "blockquote", "an embed's footnotes stay in it");
	assert.equal(root.querySelector("#md-fn1")?.closest("blockquote"), null);

	const big = await convert(`# Top\n\n${"Main words here. ".repeat(900)}\n\n![[Long]]\n\n${"Tail words here. ".repeat(300)}`,
		new Map([["Long.md", `# Inside\n\n## Big one\n\n${"Embedded words. ".repeat(400)}\n\n## Big two\n\nShort.`]]));
	assert.equal(big.chapters.length, 1, "a heading inside an embed is never a cut point");
	assert.deepEqual(labels(toc(big.nav)), ["Top"]);

	const pdf = await run("![[doc.pdf]]\n\n![[doc.pdf|The report]]\n\n![[gone.pdf]]\n\nText ![[doc.pdf]] here.");
	assert.deepEqual(spoken(pdf.c), ["doc", "The report", "Text doc here."], "another file shows its name; a missing one nothing");
	assert.deepEqual(pdf.reads, [], "other files are never read");
});

/** Fixed prose, the same on every run: `count` sentences numbered from `from`. */
const prose = (from: number, count: number): string =>
	Array.from({ length: count }, (_, i) => `Sentence ${from + i} tells of the harbour, the market and the long road home.`).join(" ");

/** A piece of exactly `size` characters of source: a heading line, then filler. */
function piece(heading: string, size: number): string {
	const head = heading ? `${heading}\n\n` : "";
	return head + "w".repeat(size - head.length - 2) + "\n\n";
}

/** Like the long Readwise notes: one H1, then `sections` H2 sections of about 8,700 characters. */
function longNote(sections: number, extra: (s: number) => string = () => ""): string {
	const parts = [`# Long note\n\n${prose(0, 20)}\n`];
	for (let s = 1; s <= sections; s++) parts.push(`## Section ${s}\n\n${prose(s * 1000, 40)}${extra(s)}\n\n${prose(s * 1000 + 40, 40)}\n\n${prose(s * 1000 + 80, 40)}\n`);
	return parts.join("\n");
}

/** The text of the heading that opens each chapter. */
const openers = (c: Converted): string[] => c.chapters.map((ch) => {
	const first = ch.root.firstElementChild;
	return `${first?.localName ?? ""} ${first?.textContent ?? ""}`;
});

test("MD-18 long notes split before top-level H1 and H2, joining short pieces, stable when text is added", async () => {
	const twoDocs = async (text: string): Promise<number> => (await convert(text)).chapters.length;
	assert.equal(await twoDocs(piece("## A", 12000) + piece("## B", 3000)), 2, "12,000 then 3,000: a new document");
	assert.equal(await twoDocs(piece("## A", 12000) + piece("## B", 2999)), 1, "the next piece is too short");
	assert.equal(await twoDocs(piece("## A", 11999) + piece("## B", 3000)), 1, "the current document is too short");
	assert.equal(await twoDocs(piece("# A", 12000) + piece("# B", 3000)), 2, "level 1 cuts too");
	assert.equal(await twoDocs(piece("", 12000) + piece("## B", 3000)), 2, "text before the first heading counts");
	assert.equal(await twoDocs(piece("## A", 12000) + piece("### B", 3000)), 1, "level 3 never cuts");
	assert.equal(await twoDocs(piece("## A", 12000) + piece("##", 3000)), 1, "an empty heading never cuts");
	assert.equal(await twoDocs(piece("## A", 12000) + piece("## B", 3000) + piece("## C", 12000)), 2, "a piece joins until 12,000 are held");
	const three = await convert(piece("## A", 12000) + piece("## B", 9000) + piece("## C", 3000) + piece("## D", 3000));
	assert.deepEqual(openers(three), ["h2 A", "h2 B", "h2 D"]);

	const long = await convert(longNote(40));
	assert.equal(long.chapters.length, 20);
	assert.deepEqual(long.chapters.map((ch) => ch.href), Array.from({ length: 20 }, (_, k) => `doc-${k}.xhtml`));
	assert.ok(openers(long).every((o, k) => k === 0 ? o === "h1 Long note" : /^h2 Section \d+$/.test(o)), "each document opens at a heading");
	const reached = (c: Converted): Set<string> => {
		const hrefs = new Set<string>();
		const walk = (es: Entry[]): void => es.forEach((e) => { hrefs.add(e.href.split("#")[0]); walk(e.children); });
		walk(toc(c.nav));
		return hrefs;
	};
	assert.deepEqual([...reached(long)].sort(), long.chapters.map((ch) => ch.href).sort(), "a Contents entry reaches every document");
	const contentsOf = (text: string): Promise<string[]> => convert(text).then((c) => c.chapters.map((ch) => ch.html));
	const before = long.chapters.map((ch) => ch.html);

	for (const added of [`\n${prose(99000, 70)}\n`, `\n## Added later\n\n${prose(99000, 70)}\n`]) {
		const after = await contentsOf(longNote(40) + added);
		assert.deepEqual(after.slice(0, before.length - 1), before.slice(0, -1), "text added at the end keeps every earlier document byte for byte");
	}
	const sections = longNote(40).split("\n## Section 40");
	const withH1 = await contentsOf(`${sections[0]}\n# Appendix\n\n${prose(98000, 10)}\n\n## Section 40${sections[1]}`);
	assert.deepEqual(withH1.slice(0, before.length - 1), before.slice(0, -1), "a second H1 near the end moves no earlier boundary");

	const trailing = Array.from({ length: 6 }, (_, k) => `## New highlights added December ${k + 1}\n\n- A short one. ([View Highlight](https://r.org/${k}))\n`);
	const joined = await convert(`${longNote(40)}\n${trailing.join("\n")}`);
	assert.equal(joined.chapters.length, 20, "short sections at the end join the document before them");
	assert.equal(joined.chapters[19].root.querySelectorAll("h2").length, 8);

	const h3s = Array.from({ length: 30 }, (_, k) => `### Part ${k}\n\n${prose(k * 100, 70)}\n`).join("\n");
	assert.ok(h3s.length > 140000);
	assert.equal(await twoDocs(h3s), 1, "a long note with no H1 or H2 stays one document");
	const paragraphs = Array.from({ length: 700 }, (_, k) => prose(k * 10, 7).slice(0, 428)).join("\n\n");
	assert.equal(paragraphs.length, 300998);
	assert.equal(await twoDocs(paragraphs), 1, "300,000 characters in 700 paragraphs");
	const giant = prose(0, 2600).slice(0, 180000);
	assert.equal(giant.length, 180000);
	assert.equal(await twoDocs(giant), 1, "one paragraph of 180,000 characters");

	const nested = (wrap: (s: string) => string): string => Array.from({ length: 6 }, (_, k) => wrap(`## Inner ${k}`) + `\n\n${prose(k * 100, 60)}\n`).join("\n");
	for (const [name, wrap] of [["quote", (s: string) => `> ${s}`], ["list", (s: string) => `- ${s}`], ["callout", (s: string) => `> [!note]\n> ${s}`]] as const) {
		const c = await convert(nested(wrap));
		assert.equal(c.chapters.length, 1, `a heading inside a ${name} never cuts`);
	}

	const notes = await convert(longNote(40, (s) => s === 3 ? " First a.[^a]" : s === 30 ? " First b.[^b] Again a.[^a]" : "")
		+ "\n[^a]: The note on a, which has its own.[^c]\n[^b]: The note on b.\n[^c]: Only a footnote refers to this one.\n");
	const where = (id: string): number => notes.chapters.findIndex((ch) => ch.root.querySelector(`#${id}`) !== null);
	assert.ok(notes.chapters.length > 10);
	assert.equal(where("md-fn1"), where("md-fnref1"), "a definition sits in the document of its first reference");
	assert.equal(where("md-fn2"), where("md-fnref2"));
	assert.notEqual(where("md-fn1"), where("md-fn2"));
	assert.equal(where("md-fn3"), where("md-fn1"), "a footnote referred to only from a definition goes with that definition");
	assert.ok(where("md-fnref1-1") > where("md-fnref1"));
	for (const ch of notes.chapters) {
		for (const a of Array.from(ch.root.querySelectorAll('a[role="doc-noteref"], a[role="doc-backlink"]'))) {
			const [doc, id] = (a.getAttribute("href") ?? "").split("#");
			assert.ok(notes.chapters.find((c) => c.href === doc)?.root.querySelector(`#${id}`), `${a.getAttribute("href") ?? ""} resolves`);
		}
	}
});

/** The fixture folder as a vault: a link is found from the vault root or by its name, as Obsidian finds it. */
function fixtureSource(): NoteSource {
	const all: string[] = [];
	const walk = (dir: string): void => {
		for (const f of readdirSync(new URL(dir, FIXTURES))) {
			const rel = `${dir}${f}`;
			if (statSync(new URL(rel, FIXTURES)).isDirectory()) walk(`${rel}/`);
			else all.push(rel);
		}
	};
	walk("");
	const resolve = (link: string): string | null => {
		const clean = link.replace(/^\.\//, "");
		for (const l of [clean, `${clean}.md`]) {
			const hit = all.find((p) => p === l) ?? (l.includes("/") ? undefined : all.find((p) => p.split("/").pop() === l));
			if (hit) return hit;
		}
		return null;
	};
	return {
		resolve,
		readText: (path) => Promise.resolve(readFileSync(new URL(path, FIXTURES), "utf8")),
	};
}

test("MD-22 the fixtures end to end: nothing of the syntax is spoken, and every highlight can hold the reading place", async () => {
	const run = (name: string): Promise<Converted> => convertWith(fixture(name), fixtureSource(), name.replace(/\.md$/, ""));
	for (const name of fixtureNames) assert.equal((await run(name)).chapters.length, 1, `${name} is one document`);

	const words = (c: Converted): string => spoken(c).join("\n");
	const article = await run("Readwise article.md");
	for (const bad of ["View Highlight", "https", "readwise.io", "URL:", "rw-book-cover"]) assert.ok(!words(article).includes(bad), bad);
	assert.ok(words(article).includes("Most good habits begin as a very small promise"));
	assert.ok(!words(await run("Readwise book.md")).includes("Location"));
	assert.ok(!words(await run("Readwise tweet.md")).includes("View Tweet"));

	const syntax = await run("Obsidian syntax.md");
	for (const bad of ["[[", "[!", "%%", "$$", "^abc123", "SCRIPT RAN", "Click to create", "Missing", "http"]) {
		assert.ok(!words(syntax).includes(bad), bad);
	}
	// A16: two pictures, each listed once, none packed.
	assert.ok(!syntax.entries.some((e) => e.startsWith("images/")), "no picture is in the zip");
	assert.deepEqual(pictures(syntax).map(([src]) => src), ["images/img-0.png", "images/img-0.png", "images/img-1.png", "images/img-1.png"]);
	assert.deepEqual([...syntax.paths], [["images/img-0.png", "Obsidian syntax-assets/diagram.png"], ["images/img-1.png", "Obsidian syntax-assets/photo.png"]]);
	const shown = Array.from(syntax.chapters[0].root.querySelectorAll("blockquote.md-embed"), (b) => b.firstElementChild?.textContent);
	assert.deepEqual(shown, ["Plain note", "Second section"], "the whole note under its name, and the section");
	assert.ok(words(syntax).includes("By June the plot is loud with bees."));

	const highlights = Array.from(article.chapters[0].root.querySelectorAll("a"), (a) => a).filter((a) => a.textContent === "View Highlight");
	assert.equal(highlights.length, 29);
	// The reader gives a paragraph id only to a block that passes its own isRegisterableBlock (R-TEST-6: imported, not copied).
	for (const a of highlights) {
		const block = a.closest("p, li");
		assert.ok(block && isRegisterableBlock(block as unknown as HTMLElement), `${block?.textContent ?? ""}: a p or a leaf li`);
	}
	assert.equal(highlights.filter((a) => a.closest("li > p")).length, 8, "the items with a nested Note or Tags keep a paragraph");
});

/** The element names under `el`, nested as [name, children] where it has element children. */
const shape = (el: Element): unknown[] => Array.from(el.children, (k) => k.children.length ? [k.localName, shape(k)] : k.localName);

test("A10 indented text is not code: only fences are code; the result stays in its item or quote", async () => {
	const outline = await page("\t- top one\n\t\t- child\n\t- top two\n\n\tAn indented paragraph of plain words that is prose.\n");
	assert.equal(outline.root.querySelector("pre, code"), null, "no code block");
	assert.deepEqual(shape(outline.root), [["ul", [["li", ["p", ["ul", ["li"]]]], "li"]], "p"]);
	assert.equal(outline.root.querySelector("ul > li > ul > li")?.textContent, "child");
	assert.deepEqual(spoken(outline.c), ["top one", "child", "top two", "An indented paragraph of plain words that is prose."]);
	const spaces = await page("    - top one\n        - child\n    - top two\n\n    An indented paragraph of plain words that is prose.\n");
	assert.equal(spaces.html, outline.html, "a tab counts as four columns: tabs and spaces give the same page");
	assert.equal((await page("\t- top one\n  \t  - child\n    - top two")).root.querySelector("ul > li > ul > li")?.textContent, "child",
		"tabs and spaces mixed on one line");

	const item = await page("- Speaker\n\n\t\t\"A long quote that is plain prose.\"\n");
	assert.equal(item.root.querySelector("pre"), null);
	assert.equal(item.root.querySelector("ul > li > p:last-child")?.textContent, "\"A long quote that is plain prose.\"", "inside the item");
	assert.deepEqual(spoken(item.c), ["Speaker", "\"A long quote that is plain prose.\""]);

	const quote = await page("> Intro.\n>\n>     Indented in a quote.\n>\n>     - a\n>         - b");
	assert.equal(quote.root.querySelector("pre"), null);
	assert.deepEqual(shape(quote.root), [["blockquote", ["p", "p", ["ul", [["li", ["p", ["ul", ["li"]]]]]]]]]);
	assert.deepEqual(spoken(quote.c), ["Intro.", "Indented in a quote.", "a", "b"]);

	const callout = await page("> [!note] Title\n>\n>     - [ ] first\n>     - second");
	assert.equal(callout.root.querySelector("pre"), null);
	assert.equal(callout.root.querySelectorAll("blockquote.md-callout > ul > li").length, 2);
	assert.deepEqual(spoken(callout.c), ["Title", "first", "second"]);

	const fence = await page("Text.\n\n    ```\n    code #x ==m==\n      more\n    ```\n\n- item\n\n      ~~~\n      in item\n      ~~~");
	const codes = Array.from(fence.root.querySelectorAll("pre > code"), (c) => c.textContent);
	assert.deepEqual(codes, ["code #x ==m==\n  more\n", "in item\n"], "an indented fence is a fenced code block");
	assert.ok(fence.root.querySelector("li > pre"), "the fence in the item stays in the item");
	assert.deepEqual(spoken(fence.c), ["Text.", "item"]);

	const deep = await page("        deeper first\n    then less\n\n" + " ".repeat(400) + "very deep");
	assert.equal(deep.root.querySelector("pre"), null);
	assert.deepEqual(spoken(deep.c), ["deeper first", "then less", "very deep"]);
});

test("A11 an indented list line inside a paragraph or an item's text starts a list", async () => {
	const tasks = await page("- [ ] Parent task\n\t\t- [ ] child one\n\t\t- [ ] child two\n\nPara line.\n    - item a\n    - [ ] item b\n");
	assert.deepEqual(spoken(tasks.c), ["Parent task", "child one", "child two", "Para line.", "item a", "item b"]);
	assert.deepEqual(Array.from(tasks.root.querySelectorAll("ul > li > ul > li"), (li) => li.getAttribute("data-task")), ["todo", "todo"],
		"two nested tasks under the parent");
	assert.deepEqual(shape(tasks.root), [["ul", [["li", ["p", ["ul", ["li", "li"]]]]]], "p", ["ul", ["li", "li"]]]);
	assert.equal(tasks.root.querySelector(":scope > p")?.textContent, "Para line.");
	assert.doesNotMatch(tasks.html, /\[ \]|- item/, "no marker left in the text");

	const spaces = await page("- parent\n      - child\n      - child two");
	assert.deepEqual(Array.from(spaces.root.querySelectorAll("ul > li > ul > li"), (li) => li.textContent), ["child", "child two"]);

	const ordered = await page("Steps:\n    1. one\n    2. two\n    3) three");
	assert.deepEqual(spoken(ordered.c), ["Steps:", "one", "two", "three"]);
	assert.equal(ordered.root.querySelectorAll("ol > li").length, 3);

	const quote = await page("> Para in a quote.\n>     - a\n>     - b");
	assert.deepEqual(shape(quote.root), [["blockquote", ["p", ["ul", ["li", "li"]]]]]);
	const callout = await page("> [!todo] Week\n> Para in a callout.\n>     - [ ] a\n>     * b");
	assert.deepEqual(spoken(callout.c), ["Week", "Para in a callout.", "a", "b"]);
	assert.equal(callout.root.querySelectorAll("blockquote.md-callout li").length, 2);

	const lazy = await page("Para\n    continued words\n    -not a marker\n    2024 was a year");
	assert.deepEqual(spoken(lazy.c), ["Para\ncontinued words\n-not a marker\n2024 was a year"], "other indented lines still continue the paragraph");
	const heading = await page("Title words\n    - item\n===");
	assert.equal(heading.root.querySelector("h1"), null, "the list line also ends a setext heading's text");
	assert.deepEqual(spoken(heading.c), ["Title words", "item"], "a line of only signs is not spoken");
	assert.equal(heading.root.querySelector(":scope > p:last-child")?.textContent, "===");
});

test("A8 a block id at the end of any line is removed and names the smallest block that holds the line", async () => {
	const target = ["# Target", "", "## Sec: One? ^h1", "", "Under the heading.", "", "> [!note] Call title ^c1", "> inside callout", "",
		"Line one", "^m1", "line three", "", "- parent", "[[Other]] ^m2", "tail", "", "First line ^p2", "second line ^p3", "",
		"- item one", "  more of item ^li2", "  - nested", "- item two", "", "Code `a ^id` ends", "`b ^code`", "word^glued"].join("\n");
	const own = await page(target);
	assert.deepEqual(spoken(own.c), ["Target", "Sec: One?", "Under the heading.", "Call title", "inside callout", "Line one\nline three",
		"parent\nOther\ntail", "First line\nsecond line", "item one\nmore of item", "nested", "item two", "Code a ^id ends\nb ^code\nword^glued"]);
	assert.doesNotMatch(own.html.replace(/<code>[^<]*<\/code>/g, ""), /\^(?!glued)/, "no id is shown outside code");
	assert.deepEqual(Array.from(own.root.querySelectorAll("code"), (c) => c.textContent), ["a ^id", "b ^code"], "code keeps its text");
	assert.deepEqual(labels(toc(own.c.nav)), ["Target", "Sec: One?"], "the Contents shows the heading without its id");
	assert.doesNotMatch(own.html, /<br \/>\s*<br \/>/, "a line that held only an id leaves no empty line");

	const files: Files = new Map([["Target.md", target]]);
	const cases: [string, string[], string][] = [
		["![[Target#^h1]]", ["Sec: One?"], "blockquote.md-embed > h2"],
		["![[Target#^c1]]", ["Call title", "inside callout"], "blockquote.md-embed > blockquote.md-callout"],
		["![[Target#^m1]]", ["Line one\nline three"], "blockquote.md-embed > p"],
		["![[Target#^m2]]", ["parent\nOther\ntail"], "blockquote.md-embed > ul > li"],
		["![[Target#^p2]]", ["First line\nsecond line"], "blockquote.md-embed > p"],
		["![[Target#^P3]]", ["First line\nsecond line"], "blockquote.md-embed > p"],
		["![[Target#^li2]]", ["item one\nmore of item", "nested"], "blockquote.md-embed > ul > li > ul > li"],
	];
	for (const [text, expected, selector] of cases) {
		const c = await convert(text, files);
		assert.deepEqual(spoken(c), expected, text);
		assert.ok(c.chapters[0].root.querySelector(selector), `${text}: ${selector}`);
	}
	const h = await convert("![[Target#^h1]]", files);
	assert.equal(h.chapters[0].root.querySelector("blockquote.md-embed p"), null, "the heading alone, not its section");
	assert.deepEqual(spoken(await convert("![[Target#^code]]\n\n![[Target#^glued]]", files)), ["Target", "Target"], "code and a glued caret are no ids");
});

test("N-PARSE-2-01 a heading that holds only a block id keeps it as its text, and an embed of an empty block shows the note's name", async () => {
	const own = await page("# Title\n\n## ^h1\n\ntext under");
	assert.deepEqual(spoken(own.c), ["Title", "^h1", "text under"]);
	assert.equal(own.root.querySelector("h2")?.textContent, "^h1");
	const files: Files = new Map([["T.md", "## ^h1\n\ntext\n\n- ^x\n\n> [!note] ^c1\n> body"]]);
	for (const [text, expected] of [["![[T#^h1]]", ["T"]], ["![[T#^x]]", ["T"]], ["![[T#^c1]]", ["Note", "body"]]] as const) {
		const c = await convert(text, files);
		assert.deepEqual(spoken(c), expected, text);
		const html = /<body>([\s\S]*)<\/body>/.exec(c.chapters[0].html)?.[1] ?? "";
		assert.doesNotMatch(html, /<h[1-6][^>]*>\s*<\/h[1-6]>|<li[^>]*>\s*<\/li>/, `${text}: no empty heading or item`);
		assert.doesNotMatch(html, /<blockquote class="md-embed">\s*<\/blockquote>/, `${text}: no empty embed`);
	}
});

test("A9 a section embed matches its heading loosely when no heading matches as written", async () => {
	const target = ["## 1. First steps", "", "Step text.", "", "## Plan, part 2: now", "", "Plan text.", "", "## **Bold** part & more", "",
		"Bold text.", "", "## About [[Other|Alias]]", "", "About text.", "", "## A-b", "", "Hyphen.", "", "## A b!", "", "Bang.", "",
		"## x-y", "", "Loose.", "", "## x y", "", "Exact.", "", "## Café Ünïcode", "", "Accents."].join("\n");
	const files: Files = new Map([["Target.md", target]]);
	const cases: [string, string[]][] = [
		["![[Target#1 First steps]]", ["1. First steps", "Step text."]],
		["![[Target#Plan part 2 now]]", ["Plan, part 2: now", "Plan text."]],
		["![[Target#bold PART more]]", ["Bold part & more", "Bold text."]],
		["![[Target#About Other Alias]]", ["About Alias", "About text."]],
		["![[Target#About Alias]]", ["About Alias", "About text."]],
		["![[Target#a b]]", ["A-b", "Hyphen."]],
		["![[Target#x y]]", ["x y", "Exact."]],
		["![[Target#cafe unicode]]", ["Target"]],
		["![[Target#café  ünïcode.]]", ["Café Ünïcode", "Accents."]],
		["![[Target#First steps]]", ["Target"]],
	];
	for (const [text, expected] of cases) assert.deepEqual(spoken(await convert(text, files)), expected, text);
});

test("A7 an embedded note alone on its line is inlined, also inside a longer paragraph", async () => {
	const files: Files = new Map<string, string | Uint8Array>([["Target.md", "First para of target. ^b1\n\n- Item two ^b2\n\nNested line\n![[Inner]]"],
		["Inner.md", "Never read."], ["Bad.md", PNG], ["pic.png", PNG]]);
	const run = async (text: string): Promise<{ c: Converted; reads: string[]; root: HTMLElement }> => {
		const { source, reads } = tracked(fakeSource(files));
		const c = await convertWith(text, source);
		return { c, reads, root: c.chapters[0].root };
	};
	const v1 = await run("Intro line\n![[Target#^b1]]\n![[Target#^b2]]\nOutro line");
	assert.deepEqual(spoken(v1.c), ["Intro line", "First para of target.", "Item two", "Outro line"]);
	assert.deepEqual(shape(v1.root), ["p", ["blockquote", ["p"]], ["blockquote", [["ul", ["li"]]]], "p"]);
	assert.equal(v1.root.querySelectorAll("blockquote.md-embed").length, 2);
	assert.deepEqual(v1.reads, ["Target.md"], "read once for both");

	const cases: [string, string[], string][] = [
		["![[Target#^b1]]\nAfter line", ["First para of target.", "After line"], ":scope > blockquote.md-embed + p"],
		["Before line\n  ![[Target#^b1]]  ", ["Before line", "First para of target."], ":scope > p + blockquote.md-embed"],
		["- Item text\n  ![[Target#^b1]]\n- next", ["Item text", "First para of target.", "next"], "ul > li > p + blockquote.md-embed"],
		["- ![[Target#^b1]]\n  ![[Target#^b2]]", ["First para of target.", "Item two"], "ul > li > blockquote.md-embed + blockquote.md-embed"],
		["> Quoted line\n> ![[Target#^b1]]\n> after", ["Quoted line", "First para of target.", "after"], "blockquote > p + blockquote.md-embed + p"],
		["> [!note] Title\n> Text line\n> ![[Target#^b1]]", ["Title", "Text line", "First para of target."], "blockquote.md-callout > blockquote.md-embed"],
		["Intro ![[Target#^b1]]\n![[Target#^b2]]", ["Intro Target", "Item two"], ":scope > p + blockquote.md-embed"],
		["Intro\n**![[Target#^b1]]**", ["Intro\nTarget"], ":scope > p"],
		["Intro\n![[Target]]\nOutro", ["Intro", "Target", "First para of target.", "Item two", "Nested line\nInner", "Outro"], ":scope > p + blockquote.md-embed + p"],
		["Intro\n![[Target#No such part]]\nOutro", ["Intro", "Target", "Outro"], ":scope > p + p + p"],
		["Intro\n![[Bad]]\nOutro", ["Intro", "Outro"], ":scope > p + p"],
	];
	for (const [text, expected, selector] of cases) {
		const { c, root, reads } = await run(text);
		assert.deepEqual(spoken(c), expected, text);
		assert.ok(root.querySelector(selector), `${text}: ${selector}`);
		assert.ok(!reads.includes("Inner.md"), `${text}: one level deep`);
	}
	const pic = await run("Text\n![[pic.png]]\nmore");
	assert.deepEqual(shape(pic.root), [["p", ["br", "img", "br"]]], "a picture alone on its line stays in its paragraph");
	assert.doesNotMatch((await run("Intro\n![[Bad]]\nOutro")).c.chapters[0].html, /<p>\s*<\/p>/);
});

test("A10 and A11 stay linear: 300,000-character notes of lists and outlines convert in well under a second", async () => {
	const lines = (n: number, line: (i: number) => string): string => Array.from({ length: n }, (_, i) => line(i)).join("\n");
	const notes = [
		lines(30000, (i) => i % 2 ? `- item ${i}` : `text ${i}`),
		lines(14000, (i) => `- item ${i} words here`),
		lines(14000, (i) => "\t".repeat(1 + (i % 4)) + `- point ${i} of it`),
		lines(22000, (i) => i % 3 ? `        - sub ${i}` : `para ${i}`),
	];
	for (const text of notes) assert.ok(text.length >= 300000, `${text.length} characters`);
	const started = Date.now();
	// The conversion alone: reading the pages back through the DOM is the test's own cost.
	for (const text of notes) await markdownToEpubZip(text, "T", fakeSource(new Map()));
	const ms = Date.now() - started;
	assert.ok(ms < 1000, `${ms} ms for four notes`);
	for (const text of notes.slice(0, 2)) assert.equal((await convert(text)).chapters.length, 1);
});

/** The same text in each place a rule must reach: `{}` stands for the text, and the note also embeds Inner.md, whose text it is. */
async function everywhere(text: string): Promise<{ place: string; c: Converted; html: string }[]> {
	const places: [string, string][] = [
		["paragraph", "{}"], ["list item", "- {}"], ["quote", "> {}"], ["callout", "> [!note] T\n> {}"], ["embedded note", "![[Inner]]"],
	];
	return Promise.all(places.map(async ([place, form]) => {
		const c = await convert(form.replace("{}", text), new Map([["Inner.md", text]]));
		return { place, c, html: /<body>([\s\S]*)<\/body>/.exec(c.chapters[0].html)?.[1] ?? "" };
	}));
}

/** What is spoken, without the bold title lines of callouts and embedded notes. */
const said = (c: Converted): string[] => spoken(c).filter((s) => s !== "T" && s !== "Inner");

test("A12 an address is never spoken in full; host names lose a leading www.", async () => {
	const html = await page("<p>Source page: https://example.org/a/b/9</p>");
	assert.deepEqual(spoken(html.c), ["Source page: example.org"], "V6: text of raw HTML");
	assert.equal(html.root.querySelector('a[href="https://example.org/a/b/9"]')?.textContent, "example.org", "it becomes a link");

	const inText = await page("**Label: [++https://example.org/a/b?x=1++](https://example.org/a/b?x=1)**");
	// L-PHONE-2-06 changed this on purpose: the ++ around an address are shown, not spoken ("plus plus").
	assert.deepEqual(spoken(inText.c), ["Label: example.org"], "V6: an address inside a link's text");
	assert.equal(inText.root.querySelector('a[href="https://example.org/a/b?x=1"]')?.textContent, "++example.org++");
	for (const { place, c } of await everywhere("[++https://example.org/a/b?x=1++](https://example.org/a/b?x=1)")) {
		assert.deepEqual(said(c), ["example.org"], place);
	}
	const cell = await page("| a |\n|---|\n| [++https://x.org/a++](https://x.org/a) |");
	assert.deepEqual(spoken(cell.c), ["a", "x.org"], "in a table cell");
	const plus = await page('<p>See <a href="https://x.org/a">++https://x.org/a++</a> now</p>');
	assert.deepEqual(spoken(plus.c), ["See x.org now"], "raw HTML");
	assert.match(plus.html, /\+\+/, "raw HTML: still shown");
	for (const [text, said] of [["C++ and a ++ b", "C++ and a ++ b"], ["[++Plain words++](https://x.org)", "++Plain words++"],
		["`[++https://x.org/a++](https://x.org/a)`", "[++https://x.org/a++](https://x.org/a)"]]) {
		assert.deepEqual(spoken(await convert(text)), [said], text);
	}
	assert.deepEqual(spoken(await convert("See https://www.example.org/page now")), ["See example.org now"], "V6: www.");
	// N-SPEECH-2-04: link text that is the address without its scheme is an address too.
	for (const [link, href, said] of [["[www.example.com](https://www.example.com)", "https://www.example.com", "example.com"],
		["[www.example.com/](https://www.example.com/)", "https://www.example.com/", "example.com"],
		["[www.example.com/page](https://www.example.com/page)", "https://www.example.com/page", "example.com"],
		["[example.com](https://www.example.com)", "https://www.example.com", "example.com"],
		["[Read this](https://www.example.com)", "https://www.example.com", "Read this"]]) {
		const { c, root } = await page(`See ${link} now`);
		assert.deepEqual(spoken(c), [`See ${said} now`], link);
		assert.equal(root.querySelector(`a[href="${href}"]`)?.textContent, said, `${link} stays a link`);
	}
	assert.deepEqual(spoken(await convert("Visit www.example.com today.")), ["Visit www.example.com today."], "bare www. text stays as written");
	assert.deepEqual(spoken(await convert("[www.x.org](obsidian://www.x.org)")), ["www.x.org"], "not a web link: plain text (ruling 9)");
	assert.deepEqual(spoken(await convert("[Www.X.org](https://www.x.org) and <https://WWW.y.org/p>")), ["Www.X.org and y.org"],
		"only a host the design shows loses www.; words stay as written");

	for (const { place, c, html: out } of await everywhere("Go [see https://www.q.org/z here](https://q.org/z) or http://a_b.example/x now")) {
		assert.deepEqual(said(c), ["Go see q.org here or a_b.example now"], place);
		assert.equal((out.match(/<a /g) ?? []).length, 2, `${place}: one link each, none nested`);
	}
	const heading = await page("## Read [at https://www.x.org/a](https://x.org/a)\n\n| [go https://x.org/a](https://x.org/a) | http://a_b.example/x |\n|---|---|\n| c | d |");
	assert.deepEqual(spoken(heading.c), ["Read at x.org", "go x.org", "a_b.example", "c", "d"], "a heading and table cells");
	assert.deepEqual(labels(toc(heading.c.nav)), ["Read at x.org"]);

	const raw = await page('<div><a href="https://x.org/p">see https://www.x.org/p</a> or https://www.y.org/q.</div>\n\n'
		+ 'Inline <b>https://z.org/r</b> and <a href="https://x.org/p">https://x.org/p</a>.');
	assert.deepEqual(spoken(raw.c), ["see x.org or y.org.", "Inline z.org and x.org."]);
	assert.equal(raw.root.querySelectorAll("a a").length, 0, "an address inside a link of raw HTML is only its host");
	assert.equal(raw.root.querySelector('a[href="https://www.y.org/q"]')?.textContent, "y.org", "the full stop is not part of the address");

	const code = await page("<pre>https://x.org/code</pre>\n\n<div><code>https://x.org/c</code></div>\n\nText `https://x.org/i` and\n\n```\nhttps://x.org/f\n```");
	for (const kept of ["https://x.org/code", "https://x.org/c", "https://x.org/i", "https://x.org/f"]) {
		assert.ok(code.html.includes(kept), `${kept}: never inside code`);
	}
	assert.deepEqual(spoken(await convert("[https://x.org/a](Note.md)")), ["x.org"], "also the text of a link that is not a web link");
});

test("A13 a parenthesis that holds only one web link is a source reference anywhere", async () => {
	const v7: [string, string[]][] = [
		["- Quote three ([View Highlight](https://read.example/3)) #tag", ["Quote three tag"]],
		["- Author Name ([View Highlight](https://read.example/4)) more text", ["Author Name more text"]],
		["## Heading text ([View Highlight](https://read.example/9))", ["Heading text"]],
		["Tweet text\nline two ([View Tweet](https://x.example/1))\nnext line", ["Tweet text\nline two\nnext line"]],
	];
	for (const [text, expected] of v7) {
		const { c, root } = await page(text);
		assert.deepEqual(spoken(c), expected, text);
		const a = root.querySelector('a[href^="https://"]');
		assert.equal(a?.parentElement?.getAttribute("class"), "tmr-unspoken", `${text}: faint`);
		assert.match(a?.parentElement?.textContent ?? "", /^\(View (Highlight|Tweet)\)$/, `${text}: shown with its parentheses`);
	}
	for (const { place, c } of await everywhere("Said ( [r](https://a.org) ) then (https://b.org/x) and done")) {
		assert.deepEqual(said(c), ["Said then and done"], place);
	}
	const cell = await page("| A ([r](https://a.org)) b | c |\n|---|---|\n| d | e |");
	assert.deepEqual(spoken(cell.c), ["A b", "c", "d", "e"], "a table cell");
	const callout = await page("> [!quote] Title ([r](https://a.org)) here\n> body");
	assert.deepEqual(spoken(callout.c), ["Title here", "body"], "a callout title");

	for (const text of ["Some (see [x](https://x.org)) here", "A (x [a](https://a.org)) b", "A ([note](Other.md)) b",
		"A (**[x](https://x.org)**) b", "A ([x](https://x.org) and more) b"]) {
		assert.ok(!(await page(text)).html.includes("tmr-unspoken"), `${text}: other text in the parenthesis is normal text`);
	}
	assert.equal((await page("Two ([a](https://a.org) [b](https://b.org))")).html.includes("tmr-unspoken"), false, "two links are not one");
	assert.ok(!(await page('A (<a href="https://x.org">r</a>) b')).html.includes("tmr-unspoken"), "raw HTML links are left as they are");
});

test("A14 markers that Markdown did not pair are shown but not spoken, never inside code", async () => {
	const v8: [string, string[]][] = [
		["Price:~~ ~~", ["Price:"]], ["~~ spaced strike~~", ["spaced strike"]], ["note[^9]", ["note"]], ["[[ stray", ["stray"]],
		["a == b and ]] end", ["a b and end"]],
		["| A | B |\n|---|---|\n| [[Note#Part|alias]] | x |", ["A", "B", "Note#Part", "alias"]],
	];
	for (const [text, expected] of v8) {
		const { c, html } = await page(text);
		assert.deepEqual(spoken(c), expected, text);
		for (const m of text.match(/~~|==|\[\[|\]\]|%%|\[\^9\]/g) ?? []) assert.ok(html.includes(`<span class="tmr-unspoken">${m}</span>`), `${text}: ${m} is shown`);
	}
	for (const { place, c } of await everywhere("A ~~ b == c ]] d [[ e f[^7]")) assert.deepEqual(said(c), ["A b c d e f"], place);
	assert.deepEqual(spoken(await convert("## Title ~~ end")), ["Title end"], "a heading");
	assert.deepEqual(labels(toc((await convert("## Title ~~ end")).nav)), ["Title ~~ end"], "the Contents shows it as written");
	assert.deepEqual(spoken(await convert("<div>x ~~ y %% z</div>")), ["x y z"], "raw HTML");

	const paired = await page("~~gone~~ ==lit== [[Note]] x[^1]\n\n[^1]: The note.");
	assert.deepEqual(spoken(paired.c), ["gone lit Note x"]);
	assert.match(paired.html, /<s>gone<\/s> <mark>lit<\/mark> Note x<sup>/, "paired markers are untouched");
	const code = await page("Code `a == b ~~ [[ %%` and\n\n<pre>p ~~ q</pre>\n\n```\nf == g\n```");
	assert.deepEqual(spoken(code.c), ["Code a == b ~~ [[ %% and", "p ~~ q"], "short code is spoken as written");
	assert.ok(!code.html.includes("tmr-unspoken"), "never inside code");
});

test("A15 a block marker at the start of a line that did not become a block is shown but not spoken", async () => {
	const v9 = await page('<div class="x">Box</div>\n## Real heading\nText under.');
	assert.deepEqual(spoken(v9.c), ["Box Real heading Text under."], "V9: after an HTML block");
	assert.ok(v9.html.includes('<span class="tmr-unspoken">## </span>Real heading'), "shown");
	const bold = await page("**### Bold heading**");
	assert.deepEqual(spoken(bold.c), ["Bold heading"], "V9: wrapped in bold");
	assert.match(bold.html, /<strong><span class="tmr-unspoken">### <\/span>Bold heading<\/strong>/);

	const lines: [string, string[]][] = [
		// A number is not a marker (N-SPEECH-2-01): "2. second" is spoken in full.
		["Para line\n2. second\n10) tenth\n**+ plus**\n*> quote*", ["Para line\n2. second\n10) tenth\nplus\nquote"]],
		["*- [ ] task in italics*\nnext [x] done\n[X] alone", ["task in italics\nnext [x] done\nalone"]],
		["Text<br>- [x] after a break", ["Text\nafter a break"]],
		["<p># One</p>\n<ul><li>- [ ] two</li></ul>", ["One", "two"]],
		["<div>\nfirst\n> quoted\n1. one\n</div>", ["first quoted 1. one"]],
		["<p>x</p><p>## y</p>", ["x", "y"]],
		["<div>Text <b>- not at a line start</b> and <i>## nor</i></div>", ["Text - not at a line start and ## nor"]],
	];
	for (const [text, expected] of lines) assert.deepEqual(spoken(await convert(text)), expected, text);
	for (const { place, c } of await everywhere("Line one\n**3. three** and\n*## four*")) assert.deepEqual(said(c), ["Line one\n3. three and\nfour"], place);

	const real = await page("## 1. First steps\n\n- [ ] real task\n- two\n\n1. one\n2. two\n\n> quote\n\n| 1. cell | # c |\n|---|---|\n| - d | e |");
	assert.deepEqual(spoken(real.c), ["1. First steps", "real task", "two", "one", "two", "quote", "1. cell", "# c", "- d", "e"],
		"real blocks lose nothing; a heading and table cells are not lines of text");
	const kept: [string, string][] = [
		["Para\na dash - in the middle", "Para\na dash - in the middle"], ["Price $5 - $9", "Price $5 - $9"], ["Para\n#tag word", "Para\ntag word"],
		["Para\n2020 was a year\n3.5 percent\n####### seven\n##no space", "Para\n2020 was a year\n3.5 percent\n####### seven\n##no space"],
		["Para\n`## code` then", "Para\n## code then"],
	];
	for (const [text, expected] of kept) assert.deepEqual(spoken(await convert(text)), [expected], text);
	assert.ok(!(await page("<pre>\n## x\n- y\n</pre>")).html.includes("tmr-unspoken"), "never inside code in raw HTML");
});

test("A15 a task box after a number at the start of a wrapped line is shown but not spoken; the number is spoken (N-FIX-3-01)", async () => {
	const para = await page("Para\n2. [ ] task");
	assert.deepEqual(spoken(para.c), ["Para\n2. task"]);
	assert.ok(para.html.includes('2. <span class="tmr-unspoken">[ ] </span>task'), "the box is shown");
	const cases: [string, string[]][] = [
		["<div>\n2. [ ] task\n</div>", ["2. task"]],
		["Para\n10) [X] done", ["Para\n10) done"]],
		["Para\n3) [x] done three", ["Para\n3) done three"]],
		["Para\n4. [ ]", ["Para\n4."]],
		["Para\n**2. [ ] task**", ["Para\n2. task"]],
		["Para\n*5) [x] it*", ["Para\n5) it"]],
		["Para  \n6. [ ] after a hard break", ["Para\n6. after a hard break"]],
		["Para<br>7. [x] after br", ["Para\n7. after br"]],
		["<p>x<br>\n8. [ ] in html</p>", ["x\n8. in html"]],
		["<div>Para\n9) [X] in html div\n</div>", ["Para 9) in html div"]],
		["> Line\n> 2. [ ] quoted", ["Line\n2. quoted"]],
		["> [!note] T\n> Line\n> 2. [x] in callout", ["T", "Line\n2. in callout"]],
	];
	for (const [text, expected] of cases) assert.deepEqual(spoken(await convert(text)), expected, text);
	const kept: [string, string][] = [
		["Para\n2. [a] option", "Para\n2. [a] option"], ["Para\n2. [1] cite", "Para\n2. [1] cite"],
		["Para\n2. \\[ ] x", "Para\n2. [ ] x"], ["Para\n2019. A year", "Para\n2019. A year"], ["Para\n3. three", "Para\n3. three"],
		["Para\n10) tenth", "Para\n10) tenth"], ["Para\n`2. [ ] code`", "Para\n2. [ ] code"], ["Para\n2.[ ] tight", "Para\n2.[ ] tight"],
	];
	for (const [text, expected] of kept) {
		const { c, html } = await page(text);
		assert.deepEqual(spoken(c), [expected], text);
		assert.doesNotMatch(html, /tmr-unspoken/, text);
	}
	const real = await page("1. [ ] x");
	assert.equal(real.root.querySelector("li")?.getAttribute("data-task"), "todo", "1. [ ] x is still a task list");
	assert.ok(!(await page("<pre>\n2. [ ] x\n</pre>")).html.includes("tmr-unspoken"), "never inside code in raw HTML");
	assert.ok(!(await page("```\nPara\n2. [ ] x\n```")).html.includes("tmr-unspoken"), "never in a fence");
});

test("A15 never silences a number: a year, date, count or amount at the start of a wrapped line is spoken", async () => {
	const cases: [string, string[]][] = [
		["The project began in late\n2019. It grew quickly.", ["The project began in late\n2019. It grew quickly."]],
		["I counted to  \n10. Then I stopped.", ["I counted to\n10. Then I stopped."]],
		["Total so far<br>42. That is the answer.", ["Total so far\n42. That is the answer."]],
		["> Line one\n> 2020. Line two", ["Line one\n2020. Line two"]],
		["> [!note] Story\n> We met in\n> 2019. It was fun.", ["Story", "We met in\n2019. It was fun."]],
		["- First point about\n  2021. Then more.", ["First point about\n2021. Then more."]],
		["We agreed on\n3) three items", ["We agreed on\n3) three items"]],
		["<div>\nThe team was founded in\n2015. It now has nine people.\n</div>", ["The team was founded in 2015. It now has nine people."]],
		["<p>2019. A year in review.</p>", ["2019. A year in review."]],
		["<table><tr><td>2019. Start</td></tr></table>", ["2019. Start"]],
		["**2019. A year to remember**", ["2019. A year to remember"]],
	];
	for (const [text, expected] of cases) {
		const { c, html } = await page(text);
		assert.deepEqual(spoken(c), expected, text);
		assert.doesNotMatch(html, /tmr-unspoken/, text);
	}
});

test("A17 README credits, no style on table cells, a removed void tag removes only itself", async () => {
	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
	const credits = readme.slice(readme.indexOf("## Credits"));
	for (const name of ["markdown-it", "markdown-it-footnote", "markdown-it-mark", "entities", "linkify-it", "mdurl", "punycode.js", "uc.micro"]) {
		assert.ok(credits.includes(name), `${name} is credited`);
	}
	const table = await page("| a | b | c |\n|:-|:-:|-:|\n| 1 | 2 | 3 |");
	assert.equal(table.root.querySelectorAll("td").length, 3);
	assert.doesNotMatch(table.html, /style=/);

	assert.deepEqual(spoken(await convert('A <embed src="x.swf"> B and more.')), ["A B and more."]);
	assert.deepEqual(spoken(await convert('<embed src="x.swf">\nText after it.\n\nNext.')), ["Text after it.", "Next."]);
	assert.deepEqual(spoken(await convert('<div><embed src="x"><p>Kept</p></div>')), ["Kept"]);
});

test("A12 to A15 stay linear: long paragraphs full of markers, references and addresses convert in well under a second", async () => {
	const lines = (n: number, line: (i: number) => string): string => Array.from({ length: n }, (_, i) => line(i)).join("\n");
	const notes = [
		lines(7000, (i) => `Line ${i} ~~ a == b [[ c ]] d[^${i}] e\n**## ${i}** x\n2. y`),
		"Start " + "word ([r](https://a.org)) ~~ == ".repeat(12000),
		lines(6000, (i) => `[t https://www.a${i}.org/p](https://a.org/${i}) http://a_b${i}.example/x`),
		"<div>\n" + lines(8000, (i) => `## line ${i} https://www.h${i}.org/q ~~ - [ ] x <b>- y</b>`) + "\n</div>",
	];
	for (const text of notes) assert.ok(text.length >= 300000, `${text.length} characters`);
	const started = Date.now();
	for (const text of notes) await markdownToEpubZip(text, "T", fakeSource(new Map()));
	const ms = Date.now() - started;
	assert.ok(ms < 1000, `${ms} ms for four notes`);
});

/** The XHTML of every spine document, read from the zip without a DOM: for notes too large for linkedom in a test. */
async function rawDocs(text: string, files: Files, title = "T"): Promise<string> {
	const { zip } = await markdownToEpubZip(text, title, fakeSource(files));
	const names = Object.keys(zip.files).filter((n) => /^doc-\d+\.xhtml$/.test(n)).sort();
	return (await Promise.all(names.map((n) => zip.file(n)?.async("string") ?? Promise.resolve("")))).join("\n");
}

test("R-SEC-01 inlined embeds share one budget: a note that embeds itself stays fast, and a hub note is still inlined whole", async () => {
	const self = "![[Self]]\n\n".repeat(2000);
	const started = Date.now();
	const html = await rawDocs(self, new Map([["Self.md", self]]), "Self");
	const ms = Date.now() - started;
	assert.ok(ms < 2000, `${ms} ms`);
	const inlined = (html.match(/class="md-embed"/g) ?? []).length;
	assert.ok(inlined >= 1 && inlined < 200, `${inlined} copies inlined`);
	assert.ok(html.length < 5_000_000, `${html.length} characters`);
	assert.match(html, /<blockquote class="md-embed">/, "the first embeds are inlined");
	const top = html.slice(html.lastIndexOf("</blockquote>"));
	assert.equal((top.match(/<p>Self<\/p>/g) ?? []).length, 2000 - inlined, "the embeds past the budget show the name");

	// Many embeds of one big note, and many notes each embedded once, count by what is inlined.
	const big = "Long words here. ".repeat(1300);
	const many = await rawDocs("![[Big]]\n\n".repeat(500), new Map([["Big.md", big]]));
	assert.ok(many.length < 3_000_000, `${many.length} characters`);

	const hubFiles: Files = new Map(Array.from({ length: 30 }, (_, i) => [`N${i}.md`, `Note ${i} starts. ${"Some text. ".repeat(900)}Note ${i} ends.`]));
	const hub = await convert(Array.from({ length: 30 }, (_, i) => `![[N${i}]]`).join("\n\n"), hubFiles);
	assert.equal(hub.chapters[0].root.querySelectorAll("blockquote.md-embed").length, 30, "a hub of 30 notes of 10 KB is inlined whole");
	assert.ok(spoken(hub).some((s) => s.endsWith("Note 29 ends.")));

	// Section and block embeds count by their part: 400 embeds of one short section of a big note are all inlined.
	const sections = "## Part\n\nShort part.\n\n## Rest\n\n" + "Other words. ".repeat(20000);
	const part = await rawDocs("![[S#Part]]\n\n".repeat(400), new Map([["S.md", sections]]));
	assert.equal((part.match(/class="md-embed"/g) ?? []).length, 400);
});

test("N-FIX-2-01 the embed budget counts only repeats: one large note embedded once is inlined whole", async () => {
	const big = "x ".repeat(299999) + "end of B.";
	const once = await rawDocs("Intro\n\n![[B]]", new Map([["B.md", big]]));
	assert.match(once, /<blockquote class="md-embed">/, "inlined");
	assert.ok(once.includes("end of B."), "in full");
	assert.doesNotMatch(once, /<p>B<\/p>/, "not shown by its name");

	// A hub of three large notes, each embedded once, is inlined whole and in order.
	const hub = new Map(Array.from({ length: 3 }, (_, i) => [`H${i}.md`, `${"y ".repeat(300000)}end of H${i}.`] as [string, string]));
	const all = await rawDocs("![[H0]]\n\n![[H1]]\n\n![[H2]]", hub);
	for (let i = 0; i < 3; i++) assert.ok(all.includes(`end of H${i}.`), `H${i} inlined`);

	// The same large note embedded 1,000 times: the first is inlined, the repeats past the budget show the name.
	const started = Date.now();
	const many = await rawDocs("![[B]]\n\n".repeat(1000), new Map([["B.md", big]]));
	assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`);
	const inlined = (many.match(/class="md-embed"/g) ?? []).length;
	assert.equal(inlined, 1, "only the first fits");
	assert.equal((many.match(/<p>B<\/p>/g) ?? []).length, 999);
});

test("R-CONV-01 a Markdown link to a note whose text is its own address shows the text without .md", async () => {
	const cases: [string, string][] = [
		["[Plan.md](Plan.md)", "Plan"], ["[Market research.md](Market%20research.md)", "Market research"],
		["([Plan.md](Plan.md))", "(Plan)"], ["[Plan.md](./Plan.md)", "Plan"], ["[notes.MD](notes.MD)", "notes"],
		["[mailto:a@b.org](mailto:a@b.org)", "a@b.org"], ["<mailto:x@y.md>", "x@y.md"],
		["[x](obsidian://open?x)", "x"], ["[f](file:///a.pdf)", "f"],
		// N-FIX-2-02: an address with a scheme is plain text as written; only "mailto:" goes.
		["[obsidian://open?file=a.md](obsidian://open?file=a.md)", "obsidian://open?file=a.md"], ["<file:///x/notes.md>", "file:///x/notes.md"],
		["[Email.md](mailto:a@b.co)", "Email"], ["<mailto:a@b.co>", "a@b.co"], ["[Write](mailto:a@b.co)", "Write"],
		["[Plan](Plan.md)", "Plan"], ["[[Plan.md]]", "Plan"],
	];
	for (const [link, text] of cases) {
		const { c, root } = await page(`See ${link} now.`);
		assert.deepEqual(spoken(c), [`See ${text} now.`], link);
		assert.equal(root.querySelector("p")?.textContent, `See ${text} now.`, link);
	}
	const web = await page("[https://www.x.org/a.md](https://www.x.org/a.md)");
	assert.equal(web.root.querySelector('a[href="https://www.x.org/a.md"]')?.textContent, "x.org", "a web address shows its host (A12)");
});

/** Every back link and every reference points at an id that is in the documents. */
function assertFootnoteLinks(c: Converted): void {
	const ids = new Set(c.chapters.flatMap((ch) => Array.from(ch.root.querySelectorAll("[id]"), (e) => `${ch.href}#${e.id}`)));
	for (const ch of c.chapters) {
		for (const a of Array.from(ch.root.querySelectorAll('a[role="doc-backlink"], a[role="doc-noteref"]'))) {
			const href = a.getAttribute("href") ?? "";
			assert.ok(ids.has(href), `${href} names an id that exists`);
		}
	}
}

test("R-CONV-03 an embed alone in a footnote definition keeps the footnote's markup and its back link", async () => {
	const balanced = (html: string): void => {
		assert.equal((html.match(/<p>|<p /g) ?? []).length, (html.match(/<\/p>/g) ?? []).length, "every </p> has an open");
		assert.equal((html.match(/<li\b/g) ?? []).length, (html.match(/<\/li>/g) ?? []).length);
		assert.equal((html.match(/<blockquote\b/g) ?? []).length, (html.match(/<\/blockquote>/g) ?? []).length);
	};
	const inner = new Map<string, string | Uint8Array>([["T.md", "Inner text."], ["F.md", "Inner text[^a].\n\n[^a]: inner def."],
		["S.md", "## S\n\nSection text. ^b1"], ["p.png", PNG]]);
	for (const def of ["![[T]]", "![[S#S]]", "![[S#^b1]]", "![x](https://ex.org/a.png)", "![[p.png]]", "First line\n    ![[T]]\n    last line", "![[Gone]]",
		"^only-an-id"]) {
		const { c, html, root } = await (async () => {
			const conv = await convert(`Text[^1].\n\n[^1]: ${def}`, inner);
			return { c: conv, html: /<body>([\s\S]*)<\/body>/.exec(conv.chapters[0].html)?.[1] ?? "", root: conv.chapters[0].root };
		})();
		balanced(html);
		const li = root.querySelector("li#md-fn1");
		assert.ok(li?.querySelector('a[role="doc-backlink"]'), `${def}: the back link is kept`);
		assert.ok(li?.querySelector("p"), `${def}: the item keeps a paragraph`);
		assertFootnoteLinks(c);
		assert.deepEqual(spoken(c), ["Text."], def);
	}
	// A7 splitting in a tight list keeps the item's paragraphs closed.
	const split = await convert("- one\n  ![[T]]\n  three\n- next", inner);
	balanced(/<body>([\s\S]*)<\/body>/.exec(split.chapters[0].html)?.[1] ?? "");
	assert.deepEqual(spoken(split), ["one", "T", "Inner text.", "three", "next"]);
	const quote = (await convert("Text[^1].\n\n[^1]: ![[T]]", inner)).chapters[0].root;
	assert.equal(quote.querySelector("li#md-fn1 > blockquote.md-embed > p:last-child")?.textContent, "Inner text.", "the item holds the quote");

	// The embedded note has its own footnote: the main footnote block stays whole, after the body.
	const own = await convert("Text[^1].\n\nAfter.\n\n[^1]: ![[F]]", inner);
	const ownHtml = /<body>([\s\S]*)<\/body>/.exec(own.chapters[0].html)?.[1] ?? "";
	balanced(ownHtml);
	const root = own.chapters[0].root;
	assert.deepEqual(Array.from(root.children, (e) => e.localName), ["p", "p", "section"], "the body is the note's two paragraphs and its endnotes");
	assert.equal(root.querySelector(":scope > section > ol > li#md-fn1 blockquote.md-embed li#md-fn2")?.textContent?.trim().startsWith("inner def."), true,
		"the embedded note's footnote stays in its embed (ruling 6)");
	assertFootnoteLinks(own);
	assert.deepEqual(spoken(own), ["Text.", "After."]);
});

test("R-CONV-04 a footnote that only an unreferenced definition refers to is not shown", async () => {
	for (const text of ["Text.\n\n[^1]: Def one [^2].\n\n[^2]: Def two.", "Text.\n\n[^1]: Def one\n^[lazy inline]"]) {
		const c = await convert(text);
		assert.doesNotMatch(c.chapters[0].html, /doc-endnotes|doc-backlink/, text);
	}
	const chain = await convert("Text[^1].\n\n[^1]: Def one [^2].\n\n[^2]: Def two.");
	assert.deepEqual(Array.from(chain.chapters[0].root.querySelectorAll("li"), (li) => li.id), ["md-fn1", "md-fn2"]);
	assertFootnoteLinks(chain);
	const places = await convert("# H[^1]\n\n| a |\n|---|\n| b[^2] |\n\n- item[^3]\n\n> [!note] t\n> c[^4]\n\nInline^[here].\n\n![[N]]\n\n[^1]: one\n[^2]: two\n[^3]: three\n[^4]: four",
		new Map([["N.md", "Embedded.[^1]\n\n[^1]: its own."]]));
	assert.equal(places.chapters[0].root.querySelectorAll("li[id^=md-fn]").length, 6);
	assertFootnoteLinks(places);
});

test("R-CONV-05 a tag that opens a callout title, or sits in bold, italic or a highlight after white space, is spoken without its #", async () => {
	const callout = await page("> [!todo] #urgent call the bank\n> body #home");
	assert.deepEqual(spoken(callout.c), ["urgent call the bank", "body home"]);
	assert.match(callout.html, /<strong><span class="tmr-unspoken">#<\/span>urgent call/);
	assert.deepEqual(spoken(await convert("**#urgent** and *#later* and ==#mark== text and **#tag**")), ["urgent and later and mark text and tag"]);
	assert.deepEqual(spoken(await convert("Line\n**#next** line")), ["Line\nnext line"]);
	for (const text of ["word**#tag**", "C# and issue#5", "**#123**", "A [**#x**](https://a.org)", "x *y#z*"]) {
		assert.doesNotMatch((await page(text)).html, /tmr-unspoken/, text);
	}
	assert.deepEqual(spoken(await convert("> [!note] A title\n> body")), ["A title", "body"]);
	assert.deepEqual(spoken(await convert("> [!note] #tag title ^c1\n> body")), ["tag title", "body"], "an id on the title line (A8)");
	// Changed on purpose (ruling 11, L-DESK-3-01): in a heading the tag rule applies too.
	const heading = await page("## About #topic");
	assert.deepEqual(spoken(heading.c), ["About topic"], "in a heading too");
	assert.match(heading.html, /<h2 id="md-h0">About <span class="tmr-unspoken">#<\/span>topic<\/h2>/);
});

test("L-DESK-3-01 a #tag in a heading is spoken without its #; the Contents label keeps it", async () => {
	const note = await convert("# Title\n\n## Weekly plan #todo\n\nText #tag here.");
	assert.deepEqual(spoken(note), ["Title", "Weekly plan todo", "Text tag here."]);
	assert.deepEqual(labels(toc(note.nav)), ["Title", "Weekly plan #todo"], "the label is shown as written");
	const cases: [string, string[]][] = [
		["## #todo list", ["todo list"]], ["## Ends with #done", ["Ends with done"]], ["## A **#bold** tag", ["A bold tag"]],
		["Setext #tag\n===", ["Setext tag"]], ["Setext #two\n---", ["Setext two"]],
		...[1, 2, 3, 4, 5, 6].map((n): [string, string[]] => [`${"#".repeat(n)} Level #l${n}`, [`Level l${n}`]]),
	];
	for (const [text, expected] of cases) assert.deepEqual(spoken(await convert(text)), expected, text);
	const embedded = await convert("Before.\n\n![[Inner]]", new Map([["Inner.md", "## Inner #head\n\nBody."]]));
	assert.ok(spoken(embedded).includes("Inner head"), "a heading inside an embedded note");
	const cut = await convert(piece("## A #first", 12000) + piece("## B #second", 3000));
	assert.deepEqual(openers(cut), ["h2 A #first", "h2 B #second"], "a heading with a tag is still a cut point");
	assert.deepEqual(spoken(cut).filter((t) => t.length < 40), ["A first", "B second"]);
	for (const text of ["## C# basics", "## See issue#5", "## Number #123", "## A word#tag", "## Not \\#draft"]) {
		const { c, html } = await page(text);
		assert.doesNotMatch(html, /tmr-unspoken/, text);
		assert.equal(spoken(c)[0], text.slice(3).replace("\\", ""), text);
	}
	const sections = await convert("![[Other#Plan todo]]\n\n![[Other#plan, todo!]]", new Map([["Other.md", "## Plan #todo\n\nIn the plan."]]));
	assert.deepEqual(spoken(sections).filter((t) => t === "In the plan.").length, 2, "A9 exact and loose section matches still find the heading");
	const id = await page("## ^only-id");
	assert.equal(id.root.querySelector("h2")?.textContent, "^only-id", "a heading that is only a block id keeps it as its text");
});

test("L-DESK-3-02 a source reference in a heading is left out of its Contents label", async () => {
	const label = async (text: string): Promise<unknown[]> => labels(toc((await convert(`# Title\n\n${text}`)).nav));
	assert.deepEqual(await label("## Heading text ([View Highlight](https://r.example/9))"), ["Title", "Heading text"]);
	assert.deepEqual(await label("## Spaced ( [View Tweet](https://r.example/1) )"), ["Title", "Spaced"]);
	assert.deepEqual(await label("## A ([ref](https://u.example)) b"), ["Title", "A b"], "in the middle, single spaces");
	assert.deepEqual(await label("## Sec: One? ([ref](https://u.example)) ^h1"), ["Title", "Sec: One?"], "with a block id (A8)");
	assert.deepEqual(await label("### Level three ([ref](https://u.example))"), ["Title", "Level three"]);
	assert.deepEqual(await label("## ([x](https://a.example))"), ["Title", "(x)"], "a heading that is only a reference keeps a label");
	assert.deepEqual(await label("## Plan #todo ([ref](https://u.example))"), ["Title", "Plan #todo"], "a tag's # stays in the label");
	assert.deepEqual(await label("## Open ==mark"), ["Title", "Open ==mark"], "an unpaired marker stays in the label as shown");
	assert.deepEqual(await label("## Source https://www.example.org/a"), ["Title", "Source example.org"]);
	const page1 = await page("## Heading text ([View Highlight](https://r.example/9))\n\nBody.");
	assert.ok(page1.html.includes('<span class="tmr-unspoken">(<a href="https://r.example/9">View Highlight</a>)</span>'), "the page still shows it");
	const embeds = await convert("![[Other#Heading text]]\n\n![[Other#Heading text View Highlight]]",
		new Map([["Other.md", "## Heading text ([View Highlight](https://r.example/9))\n\nUnder it."]]));
	assert.equal(spoken(embeds).filter((t) => t === "Under it.").length, 1, "A9 keys are unchanged: the shown text still holds the reference");
	const cut = await convert(piece("## A ([r](https://u.example))", 12000) + piece("## B ([r](https://u.example))", 3000));
	assert.equal(cut.chapters.length, 2, "still a cut point");
});

test("R-CONV-06 an escaped character is that character: no tag, task, callout, block id or line marker", async () => {
	const tag = await page("Use \\#draft here");
	assert.deepEqual(spoken(tag.c), ["Use #draft here"]);
	assert.doesNotMatch(tag.html, /tmr-unspoken/);
	const task = await page("- \\[ ] not a task");
	assert.equal(task.root.querySelector("li")?.className, "");
	assert.equal(task.root.querySelector("li")?.textContent, "[ ] not a task");
	const callout = await page("> \\[!note] not a callout");
	assert.equal(callout.root.querySelector("blockquote")?.className, "");
	assert.deepEqual(spoken(callout.c), ["[!note] not a callout"]);
	const id = await page("Price is 5 \\^abc");
	assert.equal(id.root.querySelector("p")?.textContent, "Price is 5 ^abc");
	const heading = await convert("## C\\# basics\n\nText.");
	assert.deepEqual(labels(toc(heading.nav)), ["C# basics"]);
	for (const [text, said] of [["\\- not a marker", "- not a marker"], ["\\# not a heading", "# not a heading"], ["\\> not a quote", "> not a quote"]]) {
		const { c, html } = await page(text);
		assert.deepEqual(spoken(c), [said], text);
		assert.doesNotMatch(html, /tmr-unspoken/, text);
	}
	for (const [text, said] of [["a \\* b \\$ c \\= d \\~ e \\_ f", "a * b $ c = d ~ e _ f"], ["See https://a.org/x\\_y now", "See a.org now"]]) {
		assert.deepEqual(spoken(await convert(text)), [said], text);
	}
	for (const [text, said] of [["Type a \\=\\= b to compare.", "Type a == b to compare."], ["Type \\~\\~ for nothing.", "Type ~~ for nothing."],
		["Close \\]\\] here", "Close ]] here"], ["Use \\%\\% here", "Use %% here"], ["2019\\. A great year", "2019. A great year"],
		["Options:\n2\\) the second", "Options:\n2) the second"]]) {
		const { c, html } = await page(text);
		assert.deepEqual(spoken(c), [said], text);
		assert.doesNotMatch(html, /tmr-unspoken/, text);
	}
	assert.deepEqual(spoken(await convert("- 1984\\. by an author")), ["1984. by an author"]);
	assert.deepEqual(spoken(await convert("See [Plan\\.md](Plan.md) now")), ["See Plan now"], "an escaped dot before md is still the note's extension");
	assert.deepEqual(spoken(await convert("Price:~~ ~~ and ==x")), ["Price: and x"], "unescaped unpaired markers stay unspoken");
	assert.deepEqual(spoken(await convert("Use #tag\\. now")), ["Use tag. now"], "an escape ends a tag");
	assert.deepEqual(spoken(await convert("[https://x.org/a\\-b](https://x.org/a-b)")), ["x.org"], "an escape inside a link's address text");
	assert.deepEqual(spoken(await convert("\\#1 Source: https://a.org")), [], "an escape inside a short label");
	const code = await page("Code `\\#x` here");
	assert.equal(code.root.querySelector("code")?.textContent, "\\#x");
	assert.deepEqual(spoken(await convert("Use #draft and - [ ] x")), ["Use draft and - [ ] x"]);
	const real = await page("- [ ] task\n\n> [!note] t\n> b\n\nPara. ^id1");
	assert.equal(real.root.querySelector("li")?.className, "md-task");
	assert.equal(real.root.querySelector("blockquote")?.className, "md-callout");
	assert.doesNotMatch(real.html, /\^id1/);
});

test("R-CONV-07 a block that is only a short label and an address is not spoken, also inside bold, italic or a callout title", async () => {
	const bold = await page("**Source: https://example.org/a**");
	assert.deepEqual(spoken(bold.c), []);
	assert.equal(bold.root.querySelector('a[href="https://example.org/a"]')?.textContent, "example.org", "still shown");
	assert.deepEqual(spoken(await convert("> [!info] Source: https://example.org/x\n> body")), ["body"]);
	assert.deepEqual(spoken(await convert("*URL: https://a.org*")), []);
	for (const [text, said] of [
		["**Source: https://a.org** and more", "Source: a.org and more"],
		["**One two three four: https://a.org**", "One two three four: a.org"],
		["**Source: https://a.org https://b.org**", "Source: a.org b.org"],
		["Source: [paper](https://a.org)", "Source: paper"],
	]) assert.deepEqual(spoken(await convert(text)), [said], text);
	assert.deepEqual(spoken(await convert("> [!info] Source:\n> body")), ["Source:", "body"], "a label with nothing after it");
});

/** The characters of `s` that XML 1.0 forbids, as code points; a lone surrogate counts. */
function notXml(s: string): number[] {
	return Array.from(s, (ch) => ch.codePointAt(0) ?? 0).filter((c) => (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d)
		|| (c >= 0xd800 && c <= 0xdfff) || c === 0xfffe || c === 0xffff);
}

test("R-SEC-02 characters XML forbids, in the title or a heading, are left out of content.opf and nav.xhtml", async () => {
	const c = await convert("# Bell\u0007 he\uFFFEading\n\nText.\n\n## [[C\u0002]] & <b>\n\n## Lone \uD800 half\n\n## Emoji 🎧 and 漢字\tok", new Map(), "Bad\u0001na\uFFFEme & \"q\" ]]>");
	for (const [name, xml] of [["content.opf", c.opf], ["nav.xhtml", c.nav]]) {
		assert.deepEqual(notXml(xml), [], name);
		assertWellFormed(xml, name);
	}
	assert.match(c.opf, /<dc:title>Badname &amp; &quot;q&quot; \]\]&gt;<\/dc:title>/);
	assert.deepEqual(labels(toc(c.nav)), ["Bell heading", "C &", "Lone  half", "Emoji 🎧 and 漢字 ok"], "the other text is kept");
	assert.ok(spoken(c).includes("Text."));
});

test("R-SEC-06 a '<' followed by words and no '>' inside an HTML block stays linear", async () => {
	const notes = ["<div>\n" + "<a ".repeat(117000), "<div>\n" + "if x <y and y ".repeat(20000)];
	for (const text of notes) {
		assert.ok(text.length >= 280000);
		const started = Date.now();
		const html = await rawDocs(text, new Map());
		const ms = Date.now() - started;
		assert.ok(ms < 2000, `${ms} ms`);
		assert.match(html, /&lt;(a|y) /, "the < is shown as text");
	}
	assert.match((await page("<a title='a<b' href=\"https://x.org\">t</a>")).html, /<a href="https:\/\/x\.org">t<\/a>/, "a quoted value may hold <");
});

test("R-SEC-07 long paragraphs of note links, of tags with emphasis, and after an unclosed inline <script> stay linear", async () => {
	// Growth, not a wall-clock limit: a busy machine slows both sizes alike. The best of three runs damps a spike.
	const best = async (text: string): Promise<number> => {
		let least = Infinity;
		for (let i = 0; i < 3; i++) {
			const started = Date.now();
			await markdownToEpubZip(text, "T", fakeSource(new Map()));
			least = Math.min(least, Date.now() - started);
		}
		return least;
	};
	const notes: Array<[string, string, number]> = [["x ", "[a](b) ", 50000], ["x <script> ", "*a* ", 87500], ["x ", "#a *b* ", 50000]];
	for (const [head, unit, count] of notes) {
		const text = head + unit.repeat(count);
		assert.ok(text.length >= 350000, `${text.length}`);
		const quarter = await best(head + unit.repeat(count / 4));
		const full = await best(text);
		// Linear: about 4 times the quarter. Quadratic: about 16 times.
		assert.ok(full < 8 * Math.max(quarter, 20), `${full} ms for ${text.slice(0, 12)}, ${quarter} ms for a quarter of it`);
		// A wide ceiling, as in R-SEC-06: a linear but much slower conversion fails too.
		assert.ok(full < 2000, `${full} ms for ${text.slice(0, 12)}`);
	}
	assert.deepEqual(spoken(await convert("See [Plan.md](Plan.md), [x](https://a.org/x), <https://b.org/y> and [m](mailto:a@b.org) and #tag [#in](https://c.org).")),
		["See Plan, x, b.org and m and tag #in."]);
	assert.deepEqual(spoken(await convert("A <script>bad *x* [l](n.md)</script> B <svg>c</svg> D")), ["A B D"]);
});

test("R-TEST-4 a heading with inline code keeps the code in its Contents label, and a section embed finds it", async () => {
	const c = await convert("# Notes\n\n## The `useState` hook\n\nText.\n\n## About [[Jane Doe]]\n\nMore.\n\n![[Other#The useState hook]]",
		new Map([["Other.md", "## The `useState` hook\n\nHook text.\n\n## Other part\n\nNot this."]]));
	assert.deepEqual(labels(toc(c.nav)), ["Notes", "The useState hook", "About Jane Doe"]);
	const embed = c.chapters[0].root.querySelector("blockquote.md-embed");
	assert.equal(embed?.querySelector("h2")?.textContent, "The useState hook");
	assert.deepEqual(spoken(c).slice(-2), ["The useState hook", "Hook text."]);
});

test("R-TEST-5 an item that holds a nested numbered list keeps its own text in a paragraph", async () => {
	const forms: [string, string][] = [
		["- Highlight text. ([View Highlight](https://a.org/1))\n    1. first point\n    2. second point", "Highlight text. (View Highlight)"],
		["1. Parent\n    - child\n2. Next", "Parent"],
		["- Parent\n\t1. one\n\t2. two", "Parent"],
		["- Parent\n      1. one\n      2. two", "Parent"],
	];
	for (const [text, own] of forms) {
		const { root } = await page(text);
		const item = root.querySelector("li");
		assert.equal(item?.querySelector(":scope > p")?.textContent, own, text);
		assert.ok(item?.querySelector(":scope > ul, :scope > ol"), `${text}: the nested list is in the item`);
		for (const li of Array.from(root.querySelectorAll("li"))) {
			const holds = li.querySelector("ul, ol") !== null;
			assert.ok(holds ? li.querySelector(":scope > p") : isRegisterableBlock(li), `${li.textContent ?? ""}: a leaf, or it holds a p`);
		}
	}
});

test("R-TEST-9 an unclosed %% inside a list item or a quote ends with that item or quote", async () => {
	assert.deepEqual(spoken(await convert("- %%open comment\n- second item\n- third item\n\nAfter.")), ["second item", "third item", "After."]);
	assert.deepEqual(spoken(await convert("> %%open\n> quoted\n\nOutside paragraph.")), ["Outside paragraph."]);
	assert.equal((await page("- $$ open\n- second item\n- third $$\n\nAfter.")).root.querySelectorAll("li").length, 3, "and $$");
});

test("R-TEST-10 a block embed of a numbered item keeps its number, and a section holds a heading inside a callout", async () => {
	const other = "Intro.\n\n1. first\n2. second\n3. third ^c3\n\n## Part\n\nPart text.\n\n> [!note] Box\n> # Inside heading\n> box text\n\nMore part text.\n\n# Next top\n\nNot in part.";
	const files: Files = new Map([["Other.md", other]]);
	const c = await convert("![[Other#^c3]]\n\n![[Other#Part]]", files);
	assert.equal(c.chapters[0].root.querySelector("blockquote.md-embed > ol")?.getAttribute("start"), "3");
	assert.deepEqual(spoken(c), ["third", "Part", "Part text.", "Box", "Inside heading", "box text", "More part text."]);
});

test("R-TEST-12 bare words with dots stay words, an empty task box is a task, a byte order mark before a heading, and a removed div separates", async () => {
	const words = await page("See readme.md and Node.js today.");
	assert.doesNotMatch(words.html, /<a\b/);
	const tasks = await page("- [ ]\n- [x]");
	assert.deepEqual(Array.from(tasks.root.querySelectorAll("li"), (li) => [li.className, li.getAttribute("data-task")]), [["md-task", "todo"], ["md-task", "done"]]);
	assert.doesNotMatch(tasks.html, /\[ \]|\[x\]/);
	assert.deepEqual(spoken(tasks.c), []);
	const bom = await page("\uFEFF# Title\n\nText.");
	assert.equal(bom.root.querySelector("h1")?.textContent, "Title");
	assert.deepEqual(spoken(bom.c), ["Title", "Text."]);
	assert.deepEqual(spoken(await convert("<div>One</div><div>Two</div>")), ["One Two"]);
});

/* ── LAST-2: very large notes and embeds open ─────────────────────────── */

// Each of these threw "RangeError: Maximum call stack size exceeded" at 80a533b: an array as long as the note
// spread into the arguments of push or splice, or a recursion as deep as a chain of footnotes.
const blockCount = (c: Converted): number => c.chapters.reduce((n, ch) => n + ch.blocks.length, 0);
const lines = (n: number, line: (i: number) => string, sep = "\n"): string => Array.from({ length: n }, (_, i) => line(i)).join(sep);

test("LAST-2 a note that embeds a note of 30,000 short list lines opens", async () => {
	const c = await convert("Before.\n\n![[Big]]\n\nAfter.", new Map([["Big.md", lines(30000, (i) => `- item ${i}`)]]));
	assert.equal(blockCount(c), 30003);
	const said = spoken(c);
	assert.deepEqual([said[0], said[1], said[2], said[said.length - 2], said[said.length - 1]], ["Before.", "Big", "item 0", "item 29999", "After."]);
});

test("LAST-2 a note that embeds a note of 50,000 paragraphs opens", async () => {
	const c = await convert("Before.\n\n![[Big]]\n\nAfter.", new Map([["Big.md", lines(50000, (i) => `Para ${i}.`, "\n\n")]]));
	assert.equal(blockCount(c), 50003);
	assert.equal(spoken(c)[50001], "Para 49999.");
});

test("LAST-2 one paragraph with 70,000 tags opens", async () => {
	const c = await convert(lines(70000, (i) => `#t${i}`, " "));
	assert.equal(blockCount(c), 1);
});

test("LAST-2 a chain of 20,000 footnote definitions, each citing the next, opens", async () => {
	const c = await convert(`Start[^1].\n\n${lines(20000, (i) => `[^${i + 1}]: Note ${i + 1}${i + 1 < 20000 ? `[^${i + 2}]` : ""}.`)}`);
	assert.equal(blockCount(c), 20001);
	assert.equal(c.chapters[c.chapters.length - 1].root.querySelectorAll("section[role=doc-endnotes] li").length, 20000);
});

test("LAST-2 a note with 40,000 footnotes opens", async () => {
	const c = await convert(`${lines(40000, (i) => `Line ${i}[^${i + 1}].`, "\n\n")}\n\n${lines(40000, (i) => `[^${i + 1}]: Note ${i + 1}.`)}`);
	assert.equal(blockCount(c), 80000);
});

test("LAST-2 one paragraph of 70,000 note embed lines opens, each embed shown in place", async () => {
	const c = await convert(lines(70000, () => "![[Small]]"), new Map([["Small.md", "Hi."]]));
	assert.equal(c.chapters.reduce((n, ch) => n + ch.root.querySelectorAll("blockquote.md-embed").length, 0), 70000);
});

test("LAST-2 a source reference whose link text holds 70,000 code spans opens, still one unspoken span", async () => {
	const c = await convert(`Text ([${lines(70000, (i) => `\`c${i}\``, " ")}](https://example.org/x)) end.`);
	assert.equal(blockCount(c), 1);
	const spans = c.chapters[0].root.querySelectorAll(".tmr-unspoken");
	assert.equal(spans.length, 1);
	assert.equal(spans[0].querySelector("a")?.getAttribute("href"), "https://example.org/x");
	assert.deepEqual(spoken(c), ["Text end."]);
});

test("LAST-2 embed lines split out of two paragraphs keep their places, as one pass applies the splits", async () => {
	const files: Files = new Map([["A.md", "From a."], ["B.md", "From b."]]);
	const c = await convert("Alpha\n![[A]]\nafter a\n\nBeta\n![[B]]\nGamma", files);
	assert.deepEqual(spoken(c), ["Alpha", "A", "From a.", "after a", "Beta", "B", "From b.", "Gamma"]);
});
