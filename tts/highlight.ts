// reader-aloud: paints the spoken sentence and word with the CSS Custom Highlight API.
// Highlights never touch the book DOM, so pagination and selection stay intact.

import { HL_SENTENCE, HL_WORD } from "./types";
import type { HighlightMode } from "./types";

type HlWindow = Window & {
	Highlight: typeof Highlight;
	CSS: typeof CSS;
	CSSStyleSheet: typeof CSSStyleSheet;
};

const FALLBACK_SENTENCE = "rgba(110,167,147,0.14)";
const FALLBACK_WORD = "rgba(110,167,147,0.34)";

/** A computed colour that is safe inside a rule, or null. */
function safeColour(value: string | null | undefined): string | null {
	if (!value) return null;
	const v = value.trim();
	if (!v || /[;{}<>]/.test(v)) return null;
	return v;
}

function isClear(v: string): boolean {
	const compact = v.replace(/\s+/g, "").toLowerCase();
	return compact === "transparent" || compact === "rgba(0,0,0,0)";
}

/** A colour that would paint nothing, or that is not safe inside a rule, gives null. */
function usableColour(value: string | null | undefined): string | null {
	const v = safeColour(value);
	return v && !isClear(v) ? v : null;
}

/** The fallback only when the token did not resolve; a token set to transparent means "no wash". */
function backgroundOf(style: CSSStyleDeclaration, token: string, fallback: string): string {
	const v = safeColour(style.backgroundColor);
	if (!v) return fallback;
	if (!isClear(v)) return v;
	return style.getPropertyValue(token).trim() ? "transparent" : fallback;
}

export class HighlightPainter {
	static supported(win: Window): boolean {
		const w = win as HlWindow;
		return typeof w.Highlight === "function"
			&& !!w.CSS && "highlights" in w.CSS
			&& !!w.document && "adoptedStyleSheets" in w.document;
	}

	private readonly win: HlWindow;
	private readonly ok: boolean;
	private disposed = false;
	private mode: HighlightMode = "both";
	private owner: object | null = null;
	private sentence: Range | null = null;
	private word: Range | null = null;
	private sentenceHl: Highlight | null = null;
	private wordHl: Highlight | null = null;
	private sheet: CSSStyleSheet | null = null;
	private colours = { sentence: FALLBACK_SENTENCE, word: FALLBACK_WORD, wordText: null as string | null };

	constructor(win: Window) {
		this.win = win as HlWindow;
		this.ok = HighlightPainter.supported(win);
	}

	setMode(mode: HighlightMode): void {
		if (!this.live()) return;
		this.mode = mode;
		if (this.owner) this.apply();
	}

	setColours(root: HTMLElement): void {
		if (!this.live()) return;
		const view = root.ownerDocument.defaultView ?? this.win;
		const probe = root.createSpan({ cls: "tmr-tts-probe tmr-tts-probe-sentence" });
		try {
			const sentence = backgroundOf(view.getComputedStyle(probe), "--tmr-tts-sentence-bg", FALLBACK_SENTENCE);
			probe.className = "tmr-tts-probe tmr-tts-probe-word";
			const style = view.getComputedStyle(probe);
			const word = backgroundOf(style, "--tmr-tts-word-bg", FALLBACK_WORD);
			const wordText = usableColour(style.color);
			this.colours = { sentence, word, wordText };
		} finally {
			probe.remove();
		}
		this.ensureSheet();
		this.writeRules();
	}

	paint(owner: object, sentence: Range | null, word: Range | null): void {
		if (!this.live()) return;
		this.owner = owner;
		this.sentence = sentence;
		this.word = word;
		this.apply();
	}

	clear(owner: object): void {
		if (!this.live() || this.owner !== owner) return;
		this.owner = null;
		this.sentence = null;
		this.word = null;
		this.apply();
	}

	dispose(): void {
		if (!this.ok || this.disposed) return;
		this.disposed = true;
		this.owner = null;
		this.sentence = null;
		this.word = null;
		const registry = this.win.CSS.highlights;
		if (this.sentenceHl && registry.get(HL_SENTENCE) === this.sentenceHl) registry.delete(HL_SENTENCE);
		if (this.wordHl && registry.get(HL_WORD) === this.wordHl) registry.delete(HL_WORD);
		this.sentenceHl?.clear();
		this.wordHl?.clear();
		this.sentenceHl = null;
		this.wordHl = null;
		const sheet = this.sheet;
		if (sheet) {
			const doc = this.win.document;
			doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter((s) => s !== sheet);
			this.sheet = null;
		}
	}

	private live(): boolean {
		return this.ok && !this.disposed;
	}

	private apply(): void {
		this.ensureSheet();
		const sentenceHl = this.sentenceHl ?? this.makeHighlight(HL_SENTENCE, 2);
		const wordHl = this.wordHl ?? this.makeHighlight(HL_WORD, 3);
		this.sentenceHl = sentenceHl;
		this.wordHl = wordHl;
		// Something else may have replaced our entries; keep the registry pointing at ours.
		const registry = this.win.CSS.highlights;
		if (registry.get(HL_SENTENCE) !== sentenceHl) registry.set(HL_SENTENCE, sentenceHl);
		if (registry.get(HL_WORD) !== wordHl) registry.set(HL_WORD, wordHl);
		sentenceHl.clear();
		wordHl.clear();
		if (this.mode === "off") return;
		if (this.sentence) sentenceHl.add(this.sentence);
		if (this.mode === "both" && this.word) wordHl.add(this.word);
	}

	private makeHighlight(name: string, priority: number): Highlight {
		const hl = new this.win.Highlight();
		hl.priority = priority;
		this.win.CSS.highlights.set(name, hl);
		return hl;
	}

	private ensureSheet(): void {
		if (this.sheet) return;
		const sheet = new this.win.CSSStyleSheet();
		this.sheet = sheet;
		this.writeRules();
		const doc = this.win.document;
		doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
	}

	private writeRules(): void {
		if (!this.sheet) return;
		const c = this.colours;
		// Literal colours only: var() inside ::highlight() resolves differently across engines.
		const word = c.wordText ? `background-color:${c.word};color:${c.wordText}` : `background-color:${c.word}`;
		this.sheet.replaceSync(
			`::highlight(${HL_SENTENCE}){background-color:${c.sentence}}\n::highlight(${HL_WORD}){${word}}`,
		);
	}
}

let mainPainter: HighlightPainter | null = null;

/** The painter for the main window. */
export function highlightPainter(): HighlightPainter {
	if (!mainPainter) mainPainter = new HighlightPainter(window);
	return mainPainter;
}

export function disposeHighlightPainter(): void {
	mainPainter?.dispose();
	mainPainter = null;
}
