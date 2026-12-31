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
