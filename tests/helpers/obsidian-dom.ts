// reader-aloud: a linkedom document with the element helpers Obsidian adds to the DOM
// (createDiv, addClass, setText, doc, win…), for tests that build real controls.
// This file defines those helpers, so it makes elements by markup rather than through them.

import { parseHTML } from "linkedom";

type Attrs = { cls?: string | string[]; text?: string; attr?: Record<string, string | number | boolean | null> };

export interface DomWorld {
	window: Window & typeof globalThis;
	document: Document;
	/** A fresh element with Obsidian's helpers, attached to the body. */
	root(cls?: string): HTMLElement;
}

/** A document whose elements have Obsidian's helpers, plus focus tracking (linkedom has none). */
export function obsidianDom(): DomWorld {
	const { window, document } = parseHTML("<!doctype html><html><body><div></div><span></span><button></button><p></p><input></body></html>") as unknown as { window: Window & typeof globalThis; document: Document };
	const proto = (window as unknown as { HTMLElement: { prototype: Record<string, unknown> } }).HTMLElement.prototype;
	const els = proto;
	let active: Element | null = null;
	const setActive = (el: Element | null): void => { active = el; };

	const apply = (el: HTMLElement, o?: Attrs | string): void => {
		if (typeof o === "string") { el.className = o; return; }
		if (!o) return;
		const cls = Array.isArray(o.cls) ? o.cls : o.cls ? o.cls.split(/\s+/) : [];
		for (const c of cls) if (c) el.classList.add(c);
		if (o.text !== undefined) el.textContent = o.text;
		for (const [k, v] of Object.entries(o.attr ?? {})) {
			if (v === null || v === false) continue;
			el.setAttribute(k, String(v));
		}
	};
	// One template element per tag the code under test creates; new ones are clones.
	const templates = new Map<string, Element>();
	for (const el of Array.from(document.body.children)) {
		templates.set(el.tagName.toLowerCase(), el);
		el.remove();
	}
	/** A new last child of `parent`. */
	const make = (parent: Element, tag: string, o?: Attrs | string): HTMLElement => {
		const template = templates.get(tag);
		if (!template) throw new Error(`obsidian-dom: add <${tag}> to the templates`);
		const el = template.cloneNode(false) as HTMLElement;
		parent.appendChild(el);
		apply(el, o);
		return el;
	};
	els.createEl = function (this: HTMLElement, tag: string, o?: Attrs | string): HTMLElement { return make(this, tag, o); };
	els.createDiv = function (this: HTMLElement, o?: Attrs | string): HTMLElement { return make(this, "div", o); };
	els.createSpan = function (this: HTMLElement, o?: Attrs | string): HTMLElement { return make(this, "span", o); };
	els.addClass = function (this: HTMLElement, ...c: string[]): void { this.classList.add(...c); };
	els.removeClass = function (this: HTMLElement, ...c: string[]): void { this.classList.remove(...c); };
	els.toggleClass = function (this: HTMLElement, c: string, on: boolean): void { this.classList.toggle(c, on); };
	els.hasClass = function (this: HTMLElement, c: string): boolean { return this.classList.contains(c); };
	els.setText = function (this: HTMLElement, t: string): void { this.textContent = t; };
	els.setAttr = function (this: HTMLElement, k: string, v: string | number | boolean | null): void {
		if (v === null) this.removeAttribute(k);
		else this.setAttribute(k, String(v));
	};
	els.empty = function (this: HTMLElement): void { while (this.firstChild) this.removeChild(this.firstChild); };
	els.instanceOf = function (this: HTMLElement, type: { prototype: unknown }): boolean {
		return Object.prototype.isPrototypeOf.call(type.prototype, this);
	};
	// As in a browser: an element that is not rendered (tmr-hidden is display: none) or is disabled takes no focus.
	const notRendered = (el: Element): boolean => {
		for (let n: Element | null = el; n; n = n.parentElement) if (n.classList.contains("tmr-hidden")) return true;
		return false;
	};
	const unfocusable = (el: HTMLElement): boolean => notRendered(el) || el.hasAttribute("disabled");
	els.focus = function (this: HTMLElement): void { if (!unfocusable(this)) setActive(this); };
	els.blur = function (this: HTMLElement): void { if (active === this) active = null; };
	els.getBoundingClientRect = function (): DOMRect {
		const r = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
		return r;
	};
	Object.defineProperty(proto, "doc", { configurable: true, get: () => document });
	Object.defineProperty(proto, "win", { configurable: true, get: () => window });
	Object.defineProperty(document, "activeElement", { configurable: true, get: () => (active && active.isConnected && !notRendered(active) ? active : document.body) });
	(window as unknown as { getComputedStyle: () => unknown }).getComputedStyle = () => ({ visibility: "visible", display: "block" });

	return {
		window,
		document,
		root(cls = "tmr-root") {
			return make(document.body, "div", cls);
		},
	};
}
