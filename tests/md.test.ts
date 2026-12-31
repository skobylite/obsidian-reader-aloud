import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { parseHTML } from "linkedom";
import { markdownToEpubZip, type NoteSource } from "../md";
import { extractBlocks } from "../tts/extract";
import type { BlockDom } from "../tts/types";

/** Vault files by path: text for notes, bytes for images. A path resolves only to itself. */
type Files = Map<string, string | Uint8Array>;

function fakeSource(files: Files): NoteSource {
	return {
		resolve: (link) => files.has(link) ? link : null,
		readBinary: (path) => {
			const f = files.get(path);
			return f instanceof Uint8Array ? Promise.resolve(new Uint8Array(f).buffer) : Promise.reject(new Error(`no image ${path}`));
		},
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

interface Converted {
	/** Zip entry names, folders left out, in the order they were written. */
	entries: string[];
	opf: string;
	nav: string;
	container: string;
	/** In spine order. */
	chapters: Chapter[];
}

async function convert(text: string, files: Files = new Map(), title = "T"): Promise<Converted> {
	const zip = await markdownToEpubZip(text, title, fakeSource(files));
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
		opf,
		nav: await read("nav.xhtml"),
		container: await read("META-INF/container.xml"),
		chapters,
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
	assert.deepEqual(spoken(await convert("Read the paper ([Smith 2020](https://doi.org/x)) today.")), ["Read the paper (Smith 2020) today."]);
	assert.deepEqual(spoken(await convert("A ([ref](https://x.org)) mid-sentence ([end](https://y.org))")), ["A (ref) mid-sentence"]);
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
		["www.example.com and text"]);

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
		["Before.\n\n" + lines.map((l) => "    " + l).join("\n"), block + "\n"],
		["- item\n\n  ```\n  " + lines.join("\n  ") + "\n  ```", block + "\n"],
		["> ```\n> " + lines.join("\n> ") + "\n> ```", block + "\n"],
	];
	for (const [text, expected] of forms) {
		const { root } = await page(text);
		assert.equal(root.querySelector("pre > code")?.textContent, expected, text.slice(0, 12));
	}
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

test("MD-14 tags are spoken without their #; not in code, links, headings, C# or issue#5", async () => {
	const { c, html } = await page("Read #reading and #area/topic, #2026-plan.\n#start of a line");
	assert.deepEqual(spoken(c), ["Read reading and area/topic, 2026-plan.\nstart of a line"]);
	assert.equal((html.match(/<span class="tmr-unspoken">#<\/span>/g) ?? []).length, 4, "the # is shown");
	assert.match(html, /#<\/span>reading and/);

	for (const text of ["C# and issue#5 and #123 and **b**#c", "A [link #x](https://a.org)", "Code `#x`"]) {
		const { html: out } = await page(text);
		assert.doesNotMatch(out, /tmr-unspoken/, text);
	}
	const heading = await page("## About #topic\n\n# Heading");
	assert.deepEqual(spoken(heading.c), ["About #topic", "Heading"]);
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
	assert.match((await page('Open <a href="https://x.org">left open')).html, /<a href="https:\/\/x\.org">left open<\/a>/,
		"a kept link is closed");
	assert.match((await page('<div><a href="https://x.org">open block</div>')).html, /<a href="https:\/\/x\.org">open block\n?<\/a>/,
		"also in an HTML block");
	assert.match((await page("<div>1 < 2 &amp; 3</div>")).html, /<p>1 &lt; 2 &amp; 3<\/p>/, "a < that starts no tag, and an entity as written");

	const bad = ["<script>bad()</script>", "<style>bad{}</style>", '<iframe src="x">bad</iframe>', '<svg onload="bad()">bad</svg>',
		"<template>bad</template>", "<noscript>bad</noscript>", "<script>bad()", "<svg><svg>bad</svg>bad</svg>"];
	for (const tag of bad) {
		for (const text of [tag, `Text ${tag} more`]) {
			const { c, html } = await page(text);
			assert.doesNotMatch(html, /bad/, text);
			assert.ok(spoken(c).every((s) => !s.includes("bad")), text);
		}
	}
	assert.deepEqual(spoken(await convert("Text <script>bad()</script> more.")), ["Text more."]);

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
