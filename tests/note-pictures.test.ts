// reader-aloud: A16. A note's pictures are drawn from the vault by address; books keep their blob URLs.
import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import { test } from "node:test";
import { setImmediate } from "node:timers";
import JSZip from "jszip";
import { parseHTML } from "linkedom";
import { attachImages, type EpubBook, type EpubManifestItem, IMAGE_ATTR, imageUrl, releaseImages, revokeImageUrls, showNotePictures } from "../epub";
import { markdownToEpubZip, type NoteSource } from "../md";

/** The book parseEpubZip gives for an archive, with its manifest and image index read from `opf`.
 *  (parseEpubZip itself needs namespace selectors that linkedom lacks.) The image index is built as
 *  parseWithFS builds it: a manifest picture counts only when its file is in the zip. */
function bookOf(zip: JSZip, opf: string, opfDir: string): EpubBook {
	const manifest: Record<string, EpubManifestItem> = {};
	const images: Record<string, string> = {};
	for (const m of opf.matchAll(/<item id="([^"]+)" href="([^"]+)" media-type="([^"]+)"/g)) {
		manifest[m[1]] = { id: m[1], href: decodeURI(m[2]), mediaType: m[3] };
		if (m[3].startsWith("image/") && zip.file(opfDir + m[2])) images[m[2]] = m[3];
	}
	return { title: "T", language: null, spine: [], manifest, toc: [], pageList: [], images, imageUrls: new Map(), opfDir, cssCache: {}, citations: {}, zip };
}

const vault = new Set(["Notes/a.png", "Notes/b c.jpg"]);
const source: NoteSource = {
	resolve: (link) => {
		const path = `Notes/${decodeURIComponent(link)}`;
		return vault.has(path) ? path : null;
	},
	readText: () => Promise.reject(new Error("no notes here")),
};

/** The vault's resource address of a path, or null when the file is gone. */
const addresses = new Map([["Notes/a.png", "app://local/vault/Notes/a.png?1"], ["Notes/b c.jpg", "app://local/vault/Notes/b%20c.jpg?2"]]);
const address = (path: string): string | null => addresses.get(path) ?? null;

async function noteBook() {
	const note = await markdownToEpubZip("One ![[a.png]] two ![x](b%20c.jpg) three ![[a.png]].", "N", source);
	const opf = await note.zip.file("content.opf")?.async("string") ?? "";
	return { note, book: bookOf(note.zip, opf, "") };
}

function body(markup: string): HTMLElement {
	const { document } = parseHTML(`<!DOCTYPE html><html><body>${markup}</body></html>`);
	return document.body;
}

test("A16 a note's pictures are listed in the book and drawn by their vault address", async () => {
	const { note, book } = await noteBook();
	assert.deepEqual([...note.pictures], [["images/img-0.png", "Notes/a.png"], ["images/img-1.jpg", "Notes/b c.jpg"]]);
	assert.deepEqual(book.images, {}, "the zip holds no picture, so parsing finds none");
	assert.equal(book.imageSource, undefined, "no hook before showNotePictures");

	const asked: string[] = [];
	assert.equal(showNotePictures(book, note.pictures, (path) => { asked.push(path); return address(path); }), book);
	assert.deepEqual(asked, [], "no address is asked before a page is drawn");
	assert.deepEqual(book.images, { "images/img-0.png": "image/png", "images/img-1.jpg": "image/jpeg" }, "media types from the manifest");
	assert.equal(await imageUrl(book, "images/img-0.png"), "app://local/vault/Notes/a.png?1");
	assert.equal(await imageUrl(book, "images/img-1.jpg"), "app://local/vault/Notes/b%20c.jpg?2");
	assert.equal(await imageUrl(book, "images/img-9.png"), null, "an href the note does not have");
	assert.deepEqual(asked, ["Notes/a.png", "Notes/b c.jpg"], "only the note's own pictures are looked up, each once");

	const page = body(`<p><img ${IMAGE_ATTR}="images/img-0.png" alt=""/> <img ${IMAGE_ATTR}="images/img-1.jpg" alt="x"/></p>`);
	await attachImages(book, page);
	assert.deepEqual(Array.from(page.querySelectorAll("img"), (i) => i.getAttribute("src")),
		["app://local/vault/Notes/a.png?1", "app://local/vault/Notes/b%20c.jpg?2"]);
});

test("A16 a picture whose file is gone draws nothing, and is asked again on the next draw", async () => {
	const { note, book } = await noteBook();
	let gone = true;
	showNotePictures(book, note.pictures, (path) => gone ? null : address(path));
	const page = body(`<img ${IMAGE_ATTR}="images/img-0.png" alt=""/>`);
	await attachImages(book, page);
	assert.equal(page.querySelector("img")?.getAttribute("src"), null);
	gone = false;
	releaseImages(book, []);
	await attachImages(book, page);
	assert.equal(page.querySelector("img")?.getAttribute("src"), "app://local/vault/Notes/a.png?1");
});

test("A16 releasing and revoking a note's addresses is harmless", async () => {
	const { note, book } = await noteBook();
	showNotePictures(book, note.pictures, address);
	await imageUrl(book, "images/img-0.png");
	await imageUrl(book, "images/img-1.jpg");
	// The real URL.revokeObjectURL: the File API returns at once for a URL whose scheme is not blob.
	assert.doesNotThrow(() => URL.revokeObjectURL("app://local/vault/Notes/a.png?1"));
	const revoked: string[] = [];
	const real = URL.revokeObjectURL.bind(URL);
	URL.revokeObjectURL = (u: string) => { revoked.push(u); real(u); };
	try {
		releaseImages(book, [body(`<img ${IMAGE_ATTR}="images/img-1.jpg"/>`)]);
		assert.deepEqual([...book.imageUrls.keys()], ["images/img-1.jpg"], "the picture on a kept page stays");
		revokeImageUrls(book);
		assert.equal(book.imageUrls.size, 0);
		await new Promise((r) => setImmediate(r));
		assert.deepEqual(revoked.sort(), ["app://local/vault/Notes/a.png?1", "app://local/vault/Notes/b%20c.jpg?2"]);
	} finally {
		URL.revokeObjectURL = real;
	}
});

test("A16 a book has no hook: its pictures still come from the zip as blob URLs", async () => {
	const zip = new JSZip();
	const opf = '<manifest><item id="c" href="c.xhtml" media-type="application/xhtml+xml"/><item id="p" href="p.png" media-type="image/png"/></manifest>';
	zip.file("OEBPS/p.png", new Uint8Array([137, 80, 78, 71]));
	const book = bookOf(zip, opf, "OEBPS/");
	assert.equal(book.imageSource, undefined);
	assert.deepEqual(book.images, { "p.png": "image/png" });
	const url = await imageUrl(book, "p.png");
	assert.match(url ?? "", /^blob:/);
	const blob = await resolveObjectURL(url ?? "")?.arrayBuffer();
	assert.deepEqual(new Uint8Array(blob ?? new ArrayBuffer(0)), new Uint8Array([137, 80, 78, 71]), "the bytes from the zip");
	revokeImageUrls(book);
	assert.equal(book.imageUrls.size, 0);
});
