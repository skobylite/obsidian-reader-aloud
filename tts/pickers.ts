// reader-aloud: voice picker, OpenRouter model picker and the "set up a voice" modal.

import { Modal, Notice, SuggestModal, setIcon } from "obsidian";
import type { App } from "obsidian";
import {
	LOCAL_PRESETS, cachedOpenRouterModels, defaultVoiceFor, findModel, hourlyCostLabel, listLocalVoices,
	loadOpenRouterModels,
} from "./catalog";
import { systemVoiceList } from "./engines";
import { playSample, stopSample } from "./sample";
import { normaliseLang, primaryLang } from "./text";
import { obsidianTransport } from "./transport";
import type { DeviceSettings, DeviceStore, EngineEnv, ModelInfo, ReadAloudSettings, SetupReason, SystemVoiceRef } from "./types";
import { chooseSystemVoice, isNoveltyVoice, rankSystemVoices, type SystemVoiceInfo } from "./voices";

const SAMPLE_TEXT = "This is how your book will sound.";
const ODD_GROUP = "Less suited to books";

/* ── Shared helpers ───────────────────────────────────────────────────────── */

/** Settings key for a language: its primary subtag, or "*" when the language is unknown. */
function voiceKey(lang: string): string {
	const p = primaryLang(normaliseLang(lang));
	return !p || p === "und" ? "*" : p;
}

function safeRun(fn: () => void): void {
	try {
		fn();
	} catch (e) {
		console.error("Reader Aloud: settings callback failed", e);
	}
}

function matches(query: string, ...fields: string[]): boolean {
	const words = query.toLowerCase().split(/\s+/).filter((w) => w);
	if (!words.length) return true;
	const hay = fields.join(" ").toLowerCase();
	return words.every((w) => hay.includes(w));
}

/** A copy of `env` that reads one voice choice in place of the stored one, for a sample. */
function envWithVoice(env: EngineEnv, row: VoiceRow, key: string): EngineEnv {
	const real = env.device;
	const source = real.get().source;
	const device: DeviceStore = {
		get: (): DeviceSettings => {
			const d = real.get();
			if (source === "system" && row.system) {
				return { ...d, systemVoices: { ...d.systemVoices, [key]: refOf(row.system) } };
			}
			if (source === "local") return { ...d, local: { ...d.local, voices: { ...d.local.voices, [key]: row.id } } };
			return d;
		},
		update: (patch) => real.update(patch),
		lastStop: (path) => real.lastStop(path),
		setLastStop: (path, stop) => real.setLastStop(path, stop),
		readCache: (k, age) => real.readCache(k, age),
		writeCache: (k, v) => real.writeCache(k, v),
		onChange: (fn) => real.onChange(fn),
	};
	const settings = source === "openrouter"
		? (): ReadAloudSettings => {
			const s = env.settings();
			return { ...s, openrouterVoices: { ...s.openrouterVoices, [key]: row.id } };
		}
		: () => env.settings();
	return { app: env.app, platform: env.platform, device, settings };
}

function refOf(v: SystemVoiceInfo): SystemVoiceRef {
	const ref: SystemVoiceRef = { name: v.name, lang: v.lang };
	if (v.uri) ref.uri = v.uri;
	return ref;
}

function languageName(tag: string): string {
	if (!tag) return "";
	try {
		const names = new Intl.DisplayNames(undefined, { type: "language" });
		return names.of(tag.replace(/_/g, "-")) ?? tag;
	} catch {
		return tag;
	}
}

/** Windows that already stop a sample when they close. */
const watchedWindows = new WeakSet<Window>();

/** A picker can live in the separate settings window, which can close at any time. */
function watchWindow(el: HTMLElement): void {
	const win = el.win;
	if (win === window || watchedWindows.has(win)) return;
	watchedWindows.add(win);
	win.addEventListener("pagehide", () => stopSample(), { once: true });
}

/* ── Voice picker ─────────────────────────────────────────────────────────── */

interface VoiceRow {
	id: string;
	name: string;
	detail: string;
	/** Group label shown on the first row of each group. */
	group: string;
	/** A typed voice name, not one from a list. */
	free: boolean;
	system: SystemVoiceInfo | null;
	current: boolean;
}

class VoicePickerModal extends SuggestModal<VoiceRow> {
	private rows: VoiceRow[] = [];
	/** The last list handed to the chooser, so group labels follow the filter. */
	private shown: VoiceRow[] = [];
	/** The current voice was moved to the top of `shown`, out of its group. */
	private currentFirst = false;
	private loaded = false;
	private closed = false;
	private freeText: boolean;
	private readonly source: DeviceSettings["source"];
	private readonly key: string;
	private readonly rowOf = new WeakMap<HTMLElement, VoiceRow>();
	private sampleBtn: HTMLElement | null = null;

	constructor(app: App, private readonly env: EngineEnv, private readonly lang: string, private readonly onChanged: () => void) {
		super(app);
		this.source = env.device.get().source;
		this.key = voiceKey(lang);
		this.freeText = this.source !== "system";
		// A Mac has about 180 system voices; the default limit of 100 would hide some languages.
		this.limit = 1000;
		this.setPlaceholder("Search voices…");
		this.emptyStateText = "Loading voices…";
		this.setInstructions([
			{ command: "↑↓", purpose: "to move" },
			{ command: "↵", purpose: "to choose" },
			{ command: "tab", purpose: "to hear a sample" },
			{ command: "esc", purpose: "to close" },
		]);
		this.scope.register([], "Tab", (e) => {
			e.preventDefault();
			const row = this.selectedRow();
			if (row) this.sample(row, null);
			return false;
		});
	}

	onOpen(): void {
		void super.onOpen();
		void this.load();
	}

	onClose(): void {
		this.closed = true;
		stopSample();
		super.onClose();
	}

	private async load(): Promise<void> {
		try {
			this.rows = await this.buildRows();
		} catch (e) {
			console.error("Reader Aloud: loading voices failed", e);
			this.rows = [];
		}
		if (this.closed) return;
		this.loaded = true;
		this.emptyStateText = this.freeText ? "Type a voice name to use it." : "No voices found.";
		this.refresh();
	}

	/** SuggestModal has no public refresh: an input event makes it ask for suggestions again. */
	private refresh(): void {
		this.inputEl.dispatchEvent(new Event("input"));
	}

	private async buildRows(): Promise<VoiceRow[]> {
		if (this.source === "system") return this.systemRows();
		if (this.source === "openrouter") return this.openRouterRows();
		return this.localRows();
	}

	private async systemRows(): Promise<VoiceRow[]> {
		const voices = await systemVoiceList(this.env);
		const inUse = chooseSystemVoice(voices, this.lang, this.env.device.get().systemVoices, this.env.platform);
		const ranked = rankSystemVoices(voices, this.lang, this.env.platform);
		const inRanked = new Set(ranked);
		const others = voices.filter((v) => !inRanked.has(v));
		others.sort((a, b) => (Number(isNoveltyVoice(a.name)) - Number(isNoveltyVoice(b.name)))
			|| a.lang.localeCompare(b.lang) || a.name.localeCompare(b.name));
		const own = languageName(primaryLang(normaliseLang(this.lang))) || "System";
		const row = (v: SystemVoiceInfo, group: string): VoiceRow => ({
			id: v.uri || v.name,
			name: v.name,
			detail: [languageName(v.lang) || v.lang, v.local ? "" : "online"].filter((s) => s).join(" · "),
			group,
			free: false,
			system: v,
			current: v === inUse,
		});
		// Novelty voices (Bells, Bad News) speak the book language but are no way to hear a book.
		const odd = ranked.filter((v) => isNoveltyVoice(v.name));
		const mine = ranked.filter((v) => !isNoveltyVoice(v.name)).map((v) => row(v, this.key === "*" ? "System" : own));
		// With no voice for the book language, "Other languages" would label the whole list.
		return mine.concat(
			others.map((v) => row(v, mine.length ? "Other languages" : "")),
			odd.map((v) => row(v, ODD_GROUP)),
		);
	}

	private async openRouterRows(): Promise<VoiceRow[]> {
		const settings = this.env.settings();
		const id = settings.openrouterModel;
		let model = findModel(cachedOpenRouterModels(this.env.device), id);
		if (!model || !model.voices.length) {
			const live = await loadOpenRouterModels(obsidianTransport(), this.env.device);
			model = findModel(live, id) ?? model;
		}
		if (model?.voiceRule === "never") {
			this.freeText = false;
			this.emptyStateText = "This model has no voice choice.";
			return [];
		}
		this.freeText = !model || model.voiceRule === "optional" || !model.voices.length;
		const chosen = settings.openrouterVoices[this.key] ?? settings.openrouterVoices["*"]
			?? defaultVoiceFor(model, id, this.lang);
		const group = model?.name ?? id;
		return (model?.voices ?? []).map((v) => ({
			id: v.id,
			name: v.name || v.id,
			detail: [v.name && v.name !== v.id ? v.id : "", languageName(v.lang)].filter((s) => s).join(" · "),
			group,
			free: false,
			system: null,
			current: v.id === chosen,
		}));
	}

	private async localRows(): Promise<VoiceRow[]> {
		const device = this.env.device.get();
		const voices = await listLocalVoices(obsidianTransport(), this.env);
		const chosen = device.local.voices[this.key] ?? device.local.voices["*"] ?? LOCAL_PRESETS[device.local.preset].defaultVoice;
		const group = LOCAL_PRESETS[device.local.preset].label;
		return voices.map((v) => ({
			id: v.id,
			name: v.name || v.id,
			detail: [v.name && v.name !== v.id ? v.id : "", languageName(v.lang)].filter((s) => s).join(" · "),
			group,
			free: false,
			system: null,
			current: v.id === chosen,
		}));
	}

	getSuggestions(query: string): VoiceRow[] {
		const q = query.trim();
		const list = this.rows.filter((r) => matches(q, r.name, r.id, r.detail));
		// Selecting the current voice first makes Enter a no-op and Tab a sample of what is in use.
		this.currentFirst = false;
		if (!q) {
			const at = list.findIndex((r) => r.current);
			if (at > 0) {
				list.unshift(list.splice(at, 1)[0]);
				this.currentFirst = true;
			}
		}
		if (this.loaded && this.freeText && q && !this.rows.some((r) => r.id === q)) {
			list.push({ id: q, name: `Use “${q}” as the voice`, detail: "", group: "", free: true, system: null, current: false });
		}
		this.shown = list;
		return list;
	}

	renderSuggestion(row: VoiceRow, el: HTMLElement): void {
		this.rowOf.set(el, row);
		el.addClass("tmr-tts-pick-row");
		const heading = voiceGroupHeading(this.shown, this.shown.indexOf(row), this.currentFirst);
		// Visual only: the heading is inside the row, and would otherwise be read as part of its name.
		if (heading) el.createDiv({ cls: "tmr-tts-pick-group", text: heading, attr: { "aria-hidden": "true" } });
		const line = el.createDiv({ cls: "tmr-tts-pick-line" });
		const text = line.createDiv({ cls: "tmr-tts-pick-text" });
		const name = text.createDiv({ cls: "tmr-tts-pick-name", text: row.name });
		if (row.detail) text.createDiv({ cls: "tmr-tts-pick-detail", text: row.detail });
		if (row.current) {
			// Screen readers skip an aria-label on a plain span; real text is read with the name.
			name.createSpan({ cls: "tmr-tts-sr-only", text: " (current)" });
			const mark = line.createSpan({ cls: "tmr-tts-pick-current", attr: { "aria-hidden": "true" } });
			setIcon(mark, "check");
		}
		const btn = line.createEl("button", {
			cls: "clickable-icon tmr-tts-pick-sample",
			attr: { type: "button", "aria-label": "Play sample", tabindex: "-1" },
		});
		setIcon(btn, "play");
		// M2: the button must not choose the row, close the modal or blur the search field.
		const hold = (e: Event): void => {
			e.preventDefault();
			e.stopPropagation();
		};
		btn.addEventListener("pointerdown", hold);
		btn.addEventListener("mousedown", hold);
		btn.addEventListener("click", (e) => {
			hold(e);
			this.sample(row, btn);
		});
	}

	private selectedRow(): VoiceRow | null {
		const el = this.resultContainerEl.querySelector(".suggestion-item.is-selected");
		return el && el.instanceOf(HTMLElement) ? this.rowOf.get(el) ?? null : null;
	}

	private sample(row: VoiceRow, btn: HTMLElement | null): void {
		const was = this.sampleBtn;
		if (was) {
			was.removeClass("is-playing");
			this.sampleBtn = null;
			stopSample();
			// A second press on the playing row stops it.
			if (was === btn) return;
		}
		watchWindow(this.containerEl);
		if (btn) {
			btn.addClass("is-playing");
			this.sampleBtn = btn;
		}
		void playSample(envWithVoice(this.env, row, this.key), SAMPLE_TEXT, this.lang).then((message) => {
			if (btn && this.sampleBtn === btn) {
				btn.removeClass("is-playing");
				this.sampleBtn = null;
			}
			if (message && !this.closed) new Notice(message);
		});
	}

	onChooseSuggestion(row: VoiceRow): void {
		stopSample();
		const key = this.key;
		if (this.source === "system") {
			if (!row.system) return;
			const device = this.env.device.get();
			this.env.device.update({ systemVoices: { ...device.systemVoices, [key]: refOf(row.system) } });
		} else if (this.source === "openrouter") {
			const settings = this.env.settings();
			settings.openrouterVoices = { ...settings.openrouterVoices, [key]: row.id };
		} else {
			const local = this.env.device.get().local;
			this.env.device.update({ local: { ...local, voices: { ...local.voices, [key]: row.id } } });
		}
		safeRun(this.onChanged);
	}
}

/** The heading drawn above row `index`, or "" for none. A current voice moved to the top is labelled
 *  "Current voice", and the row after it starts its own group again. */
export function voiceGroupHeading(shown: readonly { group: string }[], index: number, currentFirst: boolean): string {
	const row = shown[index];
	if (!row) return "";
	if (currentFirst && index === 0) return "Current voice";
	const prev = index > 0 && !(currentFirst && index === 1) ? shown[index - 1] : null;
	return row.group && (!prev || prev.group !== row.group) ? row.group : "";
}

/** Choose a voice of the current voice source for this language. `onChanged` runs after a choice is stored;
 *  an OpenRouter voice lives in the synced settings, so the caller saves data.json there. */
export function openVoicePicker(env: EngineEnv, lang: string, onChanged: () => void): void {
	new VoicePickerModal(env.app, env, lang, onChanged).open();
}

/* ── Model picker ─────────────────────────────────────────────────────────── */

class ModelPickerModal extends SuggestModal<ModelInfo> {
	private models: ModelInfo[];
	private closed = false;

	constructor(app: App, private readonly env: EngineEnv, private readonly onChanged: () => void) {
		super(app);
		this.models = cachedOpenRouterModels(env.device);
		this.setPlaceholder("Search models…");
		this.emptyStateText = "No models found.";
		this.setInstructions([
			{ command: "↑↓", purpose: "to move" },
			{ command: "↵", purpose: "to choose" },
			{ command: "esc", purpose: "to close" },
		]);
	}

	onOpen(): void {
		void super.onOpen();
		void loadOpenRouterModels(obsidianTransport(), this.env.device).then((list) => {
			if (this.closed || !list.length) return;
			this.models = list;
			this.inputEl.dispatchEvent(new Event("input"));
		}, (e: unknown) => console.error("Reader Aloud: loading models failed", e));
	}

	onClose(): void {
		this.closed = true;
		super.onClose();
	}

	getSuggestions(query: string): ModelInfo[] {
		const list = this.models.filter((m) => matches(query.trim(), m.name, m.id));
		if (!query.trim()) {
			const at = list.findIndex((m) => m.id === this.env.settings().openrouterModel);
			if (at > 0) list.unshift(list.splice(at, 1)[0]);
		}
		return list;
	}

	renderSuggestion(model: ModelInfo, el: HTMLElement): void {
		el.addClass("tmr-tts-pick-row");
		const line = el.createDiv({ cls: "tmr-tts-pick-line" });
		const text = line.createDiv({ cls: "tmr-tts-pick-text" });
		const name = text.createDiv({ cls: "tmr-tts-pick-name", text: model.name || model.id });
		text.createDiv({ cls: "tmr-tts-pick-detail", text: `${model.id} · ${hourlyCostLabel(model)}` });
		const badges = text.createDiv({ cls: "tmr-tts-pick-badges" });
		if (model.wordTimestamps) badges.createSpan({ cls: "tmr-tts-badge", text: "Word timing" });
		if (model.pricing.free) badges.createSpan({ cls: "tmr-tts-badge", text: "Free" });
		if (model.expires) badges.createSpan({ cls: "tmr-tts-badge mod-warning", text: `Expires ${model.expires}` });
		if (!badges.childElementCount) badges.remove();
		if (model.id === this.env.settings().openrouterModel) {
			name.createSpan({ cls: "tmr-tts-sr-only", text: " (current)" });
			const mark = line.createSpan({ cls: "tmr-tts-pick-current", attr: { "aria-hidden": "true" } });
			setIcon(mark, "check");
		}
	}

	onChooseSuggestion(model: ModelInfo): void {
		const settings = this.env.settings();
		settings.openrouterModel = model.id;
		// Keep only voices the new model offers; a model with no list takes any voice name.
		const kept: Record<string, string> = {};
		if (model.voiceRule !== "never") {
			for (const key of Object.keys(settings.openrouterVoices)) {
				const id = settings.openrouterVoices[key];
				if (!model.voices.length || model.voices.some((v) => v.id === id)) kept[key] = id;
			}
		}
		settings.openrouterVoices = kept;
		safeRun(this.onChanged);
	}
}

/** Choose the OpenRouter model. `onChanged` runs after a choice is stored; the caller saves data.json there. */
export function openModelPicker(env: EngineEnv, onChanged: () => void): void {
	new ModelPickerModal(env.app, env, onChanged).open();
}

/* ── Setup modal ──────────────────────────────────────────────────────────── */

class SetupModal extends Modal {
	constructor(
		app: App,
		private readonly env: EngineEnv,
		private readonly problem: { reason: SetupReason; message: string },
		private readonly actions: { openSettings(): void; useSystemVoices(): void },
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle("Set up a voice");
		const { contentEl } = this;
		contentEl.addClass("tmr-tts-setup");
		contentEl.createEl("p", { text: this.problem.message || "This voice is not set up yet." });
		const buttons = contentEl.createDiv({ cls: "modal-button-container" });
		const open = buttons.createEl("button", { cls: "mod-cta", text: "Open settings", attr: { type: "button" } });
		open.addEventListener("click", () => {
			this.close();
			safeRun(() => this.actions.openSettings());
		});
		// Android has no system voices; with system voices already chosen the button would change nothing.
		if (this.env.platform.os !== "android" && this.env.device.get().source !== "system") {
			const sys = buttons.createEl("button", { text: "Use system voices", attr: { type: "button" } });
			sys.addEventListener("click", () => {
				this.close();
				safeRun(() => this.actions.useSystemVoices());
			});
		}
		open.focus();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

export function openSetupModal(
	env: EngineEnv,
	problem: { reason: SetupReason; message: string },
	actions: { openSettings(): void; useSystemVoices(): void },
): void {
	new SetupModal(env.app, env, problem, actions).open();
}
