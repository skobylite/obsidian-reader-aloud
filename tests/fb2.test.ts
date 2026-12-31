import assert from "node:assert/strict";
import { test } from "node:test";
import { DOMParser, parseHTML } from "linkedom";
import { fb2ToEpubZip } from "../fb2";
import { extractBlocks } from "../tts/extract";

// fb2.ts runs in the browser: give it the few DOM globals it uses.
const win = parseHTML("<!DOCTYPE html><html><head></head><body></body></html>");
const g = globalThis as unknown as Record<string, unknown>;
g.document = {
	implementation: {
		createHTMLDocument: () => parseHTML("<!DOCTYPE html><html><head></head><body></body></html>").document,
	},
};
g.DOMParser = DOMParser;
g.Node = (win as unknown as { Node: unknown }).Node;
g.XMLSerializer = class { serializeToString(n: Element): string { return n.outerHTML; } };

function fb2(bodies: string): ArrayBuffer {
	const xml = '<?xml version="1.0" encoding="utf-8"?><FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">'
		+ "<description><title-info><book-title>Test</book-title><lang>en</lang></title-info></description>"
		+ bodies + "</FictionBook>";
	return new TextEncoder().encode(xml).buffer;
}

async function notesDoc(bodies: string): Promise<HTMLElement> {
	const zip = await fb2ToEpubZip(fb2(bodies));
	const file = zip.file("fb2-notes.xhtml");
	assert.ok(file, "notes document written");
	const html = await file.async("string");
	const body = /<body>([\s\S]*)<\/body>/.exec(html)?.[1] ?? "";
	const { document } = parseHTML(`<!DOCTYPE html><html><body><div class="tmr-spine-item">${body}</div></body></html>`);
	return document.querySelector(".tmr-spine-item") as unknown as HTMLElement;
}

const MAIN = "<body><section><title><p>One</p></title><p>Main text.</p></section></body>";

test("TST-15 FB2 notes body: each note section is a doc-endnote, skipped by read aloud", async () => {
	const root = await notesDoc(MAIN + '<body name="notes"><title><p>Notes</p></title><section id="n1"><title><p>1</p></title><p>First note.</p></section></body>');
	const sections = Array.from(root.querySelectorAll("section"));
	assert.equal(sections.length, 1);
	assert.equal(sections[0].getAttribute("role"), "doc-endnote");
	const blocks = extractBlocks(root, 1, "en");
	assert.ok(blocks.length > 0 && blocks.every((b) => b.skipped === "footnote"));
});

test("TXT-9 an unnamed second FB2 body is not marked as notes", async () => {
	const root = await notesDoc(MAIN + '<body><section><title><p>Appendix</p></title><p>Appendix text.</p></section></body>'
		+ '<body name="notes"><section id="n1"><title><p>1</p></title><p>A note.</p></section></body>');
	const sections = Array.from(root.querySelectorAll("section"));
	assert.equal(sections.length, 2);
	assert.equal(sections[0].getAttribute("role"), null, "appendix section is read");
	assert.equal(sections[1].getAttribute("role"), "doc-endnote");
	const blocks = extractBlocks(root, 1, "en");
	assert.deepEqual(blocks.filter((b) => !b.skipped).map((b) => b.text), ["Appendix", "Appendix text."]);
});
