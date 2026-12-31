// reader-aloud: the "Read aloud" settings page.
// The page may live in Obsidian's separate settings window: build DOM only from `el`,
// use el.doc / el.win for the page, and check el.isConnected after every await.

import { DropdownComponent, SecretComponent, Setting, SettingGroup, SliderComponent } from "obsidian";
import type { App } from "obsidian";
import {
	LOCAL_PRESETS, cachedOpenRouterModels, defaultVoiceFor, endpointProblem, findModel, hourlyCostLabel,
	listLocalVoices, normaliseEndpoint,
} from "./catalog";
import { systemVoiceList } from "./engines";
import { openModelPicker, openVoicePicker } from "./pickers";
import { playSample, stopSample } from "./sample";
import { normaliseLang, primaryLang } from "./text";
import { obsidianTransport } from "./transport";
import type { DeviceStore, EngineEnv, HighlightMode, LocalPreset, LocalServerSettings, ReadAloudSettings, VoiceSource } from "./types";
import { DEFAULT_DEVICE, RATE_MAX, RATE_MIN } from "./types";
import { chooseSystemVoice } from "./voices";

export interface ReadAloudSettingsHost {
	app: App;
	settings(): ReadAloudSettings;
	/** Write the synced settings (data.json). */
	persist(): void;
	device: DeviceStore;
	env: EngineEnv;
	/** Language of the book in the active reader, for voice lists and samples. */
	bookLanguage(): string | null;
	/** Call after any change that a running read-aloud session must pick up. */
	changed(): void;
}

/** Sample errors point at Read aloud settings; here the user is already on that page. */
export function onThisPage(message: string): string {
	return message.replace(/ in Read aloud settings\./g, " above.");
}

const TEXT = {
	sourceDesc: "System voices are free and work offline. A local server runs on your own computer or network. "
		+ "OpenRouter is a paid cloud service and receives the text that is read.",
	sourceDescAndroid: "Android has no system voices, so books are read by a server voice. A local server runs on your own "
		+ "computer or network. OpenRouter is a paid cloud service and receives the text that is read.",
	systemVoiceDesc: "Used for books in this voice's language. Applies to this device only.",
	keyDesc: "OpenRouter needs one. Create a key at openrouter.ai/keys. It is kept in Obsidian's secret storage, never in the plugin's data file.",
	localKeyDesc: "Optional. Kept in Obsidian's secret storage, never in the plugin's data file. A local server usually doesn't need one.",
	modelDesc: "An hour of listening is about 54,000 characters.",
	voiceDesc: "Voices this model offers. Some models take any voice name.",
	privacy: "OpenRouter is a paid cloud service. The text being read is sent to OpenRouter and to the model's provider.",
	presetDesc: "Kokoro-FastAPI and Ollama run on your own computer or network and work offline. Custom is any OpenAI-compatible speech server.",
	endpointDesc: "Base address ending in /v1, such as http://localhost:8880/v1.",
	endpointDescMobile: "Base address ending in /v1. On a phone or tablet, localhost means this device, so use your computer's "
		+ "address on the network, such as http://192.168.1.20:8880/v1.",
	// iPhone and iPad refuse plain http to a numeric address (endpointProblem), so suggest a .local name there.
	endpointDescIos: "Base address ending in /v1. On iPhone and iPad, localhost means this device, so use your computer's "
		+ "name on the network, such as http://my-mac.local:8880/v1.",
	localModelDesc: "Model name the server expects.",
	localVoiceDesc: "Voice name the server expects. Leave empty for the default.",
	formatDesc: "Auto asks for MP3.",
	testDesc: "Hear the voice and speed you've chosen.",
	speedDesc: "0.5× to 3×. System voices on iPhone and iPad stop near 2×.",
	autoTurnDesc: "Pages follow the voice. If you turn a page yourself, they follow again when the voice reaches your page, or when you choose Return.",
	highlightDesc: "What is marked on the page while it is read.",
	footnoteDesc: "Leave out footnote and endnote text. Note numbers in the text are always skipped.",
	skipDesc: "How far skip back and skip forward move.",
	mediaDesc: "Let the play, pause and skip keys on your keyboard or headphones control system voices. Keeps a silent audio track open while reading.",
	awakeDesc: "Stops the screen from locking while a book is read aloud.",
	streamDesc: "Plays server voices as one continuous stream. Turn this off if server voices stutter or stay silent.",
};

const SOURCE_LABEL: Record<VoiceSource, string> = { system: "System voices", openrouter: "OpenRouter", local: "Local server" };
const HIGHLIGHT_LABEL: Record<HighlightMode, string> = { both: "Words and sentences", sentence: "Sentences", off: "Off" };
const FORMAT_LABEL: Record<LocalServerSettings["format"], string> = { auto: "Auto", mp3: "MP3", wav: "WAV", pcm: "PCM" };
const PRESETS: readonly LocalPreset[] = ["kokoro", "ollama", "custom"];
const MOBILE_ENDPOINT_EXAMPLE = "http://192.168.1.20:8880/v1";
const IOS_ENDPOINT_EXAMPLE = "http://my-mac.local:8880/v1";

/** The help text and placeholder for the server address on this platform. */
export function endpointHint(platform: EngineEnv["platform"], presetEndpoint: string): { desc: string; placeholder: string } {
	if (platform.os === "ios") return { desc: TEXT.endpointDescIos, placeholder: IOS_ENDPOINT_EXAMPLE };
	if (platform.mobile) return { desc: TEXT.endpointDescMobile, placeholder: MOBILE_ENDPOINT_EXAMPLE };
	return { desc: TEXT.endpointDesc, placeholder: presetEndpoint || DEFAULT_DEVICE.local.endpoint };
}

/** playSample with a start callback. A sample.ts without the fourth argument ignores it. */
const playSampleWithStart: (env: EngineEnv, text: string, lang: string, onStart?: () => void) => Promise<string | null> = playSample;
/** True once sample.ts calls the start callback (it then declares a fourth parameter). */
const SAMPLE_REPORTS_START = playSample.length >= 4;

/** Windows that already stop a sample when they close. */
const watchedWindows = new WeakSet<Window>();

function fmtRate(n: number): string {
	return `${Number(n.toFixed(2))}×`;
}

function voiceKey(lang: string): string {
	const p = primaryLang(normaliseLang(lang));
	return !p || p === "und" ? "*" : p;
}

/** Draw the whole page into `el`. Re-draws itself when the voice source or server preset changes. */
export function renderReadAloudSettings(el: HTMLElement, host: ReadAloudSettingsHost): void {
	new ReadAloudPage(el, host).draw(null);
}

/** Read at click time: the page can be drawn before Obsidian moves it into its own window. */
function watchWindow(el: HTMLElement): void {
	const win = el.win;
	if (win === window || watchedWindows.has(win)) return;
	watchedWindows.add(win);
	// The separate settings window can close at any time; its sample must not outlive it.
	win.addEventListener("pagehide", () => stopSample(), { once: true });
}

class ReadAloudPage {
	constructor(private readonly el: HTMLElement, private readonly host: ReadAloudSettingsHost) {}

	private get env(): EngineEnv {
		return this.host.env;
	}

	private lang(): string {
		return normaliseLang(this.host.bookLanguage());
	}

	/** Synced field changed. */
	private saveSynced(): void {
		this.host.persist();
		this.host.changed();
	}

	/** Device field changed. The controller listens to the device store itself. */
	private saveDevice(patch: Parameters<DeviceStore["update"]>[0]): void {
		this.host.device.update(patch);
		this.host.changed();
	}

	private saveLocal(patch: Partial<LocalServerSettings>): void {
		const local = this.host.device.get().local;
		this.saveDevice({ local: { ...local, voices: { ...local.voices }, ...patch } });
	}

	/** Re-draw the page and put focus back on the control that caused it. */
	draw(focusKey: string | null): void {
		const el = this.el;
		if (!el.isConnected && focusKey !== null) return;
		// A re-draw follows a voice change. A sample still loading belongs to the old voice.
		if (focusKey !== null) stopSample();
		el.empty();
		el.addClass("tmr-tts-settings");
		this.pendingFocus = focusKey;
		this.voiceGroup();
		this.listeningGroup();
		if (focusKey) this.focus(focusKey);
	}

	/** Controls that arrive after an await (the local voice button) take focus when they appear. */
	private pendingFocus: string | null = null;

	private focus(key: string): boolean {
		const target = this.el.querySelector(`[data-tts-focus="${key}"]`);
		if (!target || !target.instanceOf(HTMLElement)) return false;
		target.focus();
		this.pendingFocus = null;
		return true;
	}

	private group(heading: string): (name: string, desc?: string) => Setting {
		const group = new SettingGroup(this.el).setHeading(heading);
		return (name, desc) => {
			let setting!: Setting;
			group.addSetting((s) => { setting = s; });
			setting.setName(name);
			if (desc) setting.setDesc(desc);
			return setting;
		};
	}

	/* ── Voice ─────────────────────────────────────────────────────────── */

	private voiceGroup(): void {
		const row = this.group("Voice");
		const device = this.host.device.get();
		const android = this.env.platform.os === "android";
		row("Voice source", android ? TEXT.sourceDescAndroid : TEXT.sourceDesc).addDropdown((d) => {
			for (const source of ["system", "openrouter", "local"] as const) {
				if (source === "system" && android) continue;
				d.addOption(source, SOURCE_LABEL[source]);
			}
			d.setValue(device.source);
			d.selectEl.setAttr("data-tts-focus", "source");
			d.onChange((v) => {
				this.saveDevice({ source: v as VoiceSource });
				this.draw("source");
			});
		});
		if (device.source === "system") this.systemRows(row);
		else if (device.source === "openrouter") this.openRouterRows(row);
		else this.localRows(row);
		this.testRow(row);
	}

	private systemRows(row: (name: string, desc?: string) => Setting): void {
		const lang = this.lang();
		const setting = row("System voice", TEXT.systemVoiceDesc);
		const label = setting.controlEl.createSpan({ cls: "tmr-tts-settings-value" });
		const stored = this.host.device.get().systemVoices[voiceKey(lang)] ?? this.host.device.get().systemVoices["*"];
		label.setText(stored ? stored.name : "Default voice");
		setting.addButton((b) => {
			b.setButtonText("Choose…");
			b.buttonEl.setAttr("data-tts-focus", "system-voice");
			b.onClick(() => openVoicePicker(this.env, lang, () => {
				this.host.changed();
				this.draw("system-voice");
			}));
		});
		// The voice that will really read, once the list has arrived.
		void systemVoiceList(this.env).then((voices) => {
			if (!label.isConnected) return;
			const v = chooseSystemVoice(voices, lang, this.host.device.get().systemVoices, this.env.platform);
			if (v) label.setText(v.name);
			else if (!voices.length) label.setText("No system voices");
		}, () => undefined);
	}

	private openRouterRows(row: (name: string, desc?: string) => Setting): void {
		const env = this.env;
		const settings = this.host.settings();
		const lang = this.lang();
		row("API key", TEXT.keyDesc).addComponent((controlEl) => {
			const secret = new SecretComponent(this.host.app, controlEl);
			let id = this.host.device.get().openrouterKeyId;
			if (!id) {
				id = existingOpenRouterKeyId(this.host.app, settings);
				if (id) this.saveDevice({ openrouterKeyId: id });
			}
			secret.setValue(id);
			secret.onChange((value) => this.saveDevice({ openrouterKeyId: value }));
			return secret;
		});

		const model = findModel(cachedOpenRouterModels(this.host.device), settings.openrouterModel);
		const modelRow = row("Model");
		modelRow.setDesc(createFragment((f) => {
			f.createDiv({ cls: "tmr-tts-settings-strong", text: `${model?.name ?? settings.openrouterModel} · ${hourlyCostLabel(model)}` });
			f.createDiv({ text: TEXT.modelDesc });
		}));
		modelRow.addButton((b) => {
			b.setButtonText("Choose…");
			b.buttonEl.setAttr("data-tts-focus", "model");
			b.onClick(() => openModelPicker(env, () => {
				this.saveSynced();
				this.draw("model");
			}));
		});

		const key = voiceKey(lang);
		const voice = settings.openrouterVoices[key] ?? settings.openrouterVoices["*"]
			?? defaultVoiceFor(model, settings.openrouterModel, lang);
		const voiceRow = row("Voice");
		voiceRow.setDesc(createFragment((f) => {
			f.createDiv({ cls: "tmr-tts-settings-strong", text: model?.voiceRule === "never" ? "This model has one voice" : voiceLabel(model, voice) });
			f.createDiv({ text: TEXT.voiceDesc });
		}));
		if (model?.voiceRule !== "never") {
			voiceRow.addButton((b) => {
				b.setButtonText("Choose…");
				b.buttonEl.setAttr("data-tts-focus", "or-voice");
				b.onClick(() => openVoicePicker(env, lang, () => {
					this.saveSynced();
					this.draw("or-voice");
				}));
			});
		}
		const privacy = row("Privacy", TEXT.privacy);
		privacy.settingEl.addClass("tmr-tts-settings-note");
	}

	private localRows(row: (name: string, desc?: string) => Setting): void {
		const platform = this.env.platform;
		const local = this.host.device.get().local;
		const preset = LOCAL_PRESETS[local.preset];

		row("Server", preset.note ? `${TEXT.presetDesc} ${preset.note}` : TEXT.presetDesc).addDropdown((d) => {
			for (const p of PRESETS) d.addOption(p, LOCAL_PRESETS[p].label);
			d.setValue(local.preset);
			d.selectEl.setAttr("data-tts-focus", "preset");
			d.onChange((v) => {
				this.saveLocal(presetPatch(this.host.device.get().local, v as LocalPreset, platform.mobile));
				this.draw("preset");
			});
		});

		const hint = endpointHint(platform, preset.endpoint);
		const endpointRow = row("Server address", hint.desc);
		const problemEl = endpointRow.descEl.createDiv({ cls: "tmr-tts-settings-problem", attr: { role: "status", "aria-live": "polite" } });
		const showProblem = (value: string): void => {
			const msg = value.trim() ? endpointProblem(normaliseEndpoint(value), platform, !!this.host.device.get().local.apiKeyId) : null;
			problemEl.setText(msg ?? "");
			problemEl.toggleClass("tmr-hidden", !msg);
		};
		endpointRow.addText((t) => {
			t.setPlaceholder(hint.placeholder);
			t.setValue(local.endpoint);
			t.inputEl.setAttr("data-tts-focus", "endpoint");
			t.inputEl.setAttr("spellcheck", "false");
			t.inputEl.setAttr("autocapitalize", "off");
			t.inputEl.addClass("tmr-tts-settings-wide");
			t.onChange((v) => showProblem(v));
			// Saved on blur or Enter only, so a live session does not restart on every key.
			t.inputEl.addEventListener("change", () => {
				const value = t.getValue().trim();
				if (value === this.host.device.get().local.endpoint) return;
				this.saveLocal({ endpoint: value });
				showProblem(value);
				void this.refreshLocalVoices();
			});
		});
		showProblem(local.endpoint);

		row("API key", TEXT.localKeyDesc).addComponent((controlEl) => {
			const secret = new SecretComponent(this.host.app, controlEl);
			secret.setValue(local.apiKeyId);
			secret.onChange((value) => {
				this.saveLocal({ apiKeyId: value });
				showProblem(this.host.device.get().local.endpoint);
			});
			return secret;
		});

		row("Model", TEXT.localModelDesc).addText((t) => {
			t.setPlaceholder(preset.model);
			t.setValue(local.model);
			t.inputEl.setAttr("data-tts-focus", "local-model");
			t.inputEl.setAttr("spellcheck", "false");
			t.inputEl.setAttr("autocapitalize", "off");
			t.inputEl.addEventListener("change", () => {
				const value = t.getValue().trim();
				if (value !== this.host.device.get().local.model) this.saveLocal({ model: value });
			});
		});

		const lang = this.lang();
		const key = voiceKey(lang);
		const voiceRow = row("Voice", TEXT.localVoiceDesc);
		this.localVoiceRow = voiceRow;
		voiceRow.addText((t) => {
			t.setPlaceholder(preset.defaultVoice);
			t.setValue(local.voices[key] ?? local.voices["*"] ?? "");
			t.inputEl.setAttr("data-tts-focus", "local-voice");
			t.inputEl.setAttr("spellcheck", "false");
			t.inputEl.setAttr("autocapitalize", "off");
			t.inputEl.addEventListener("change", () => {
				const value = t.getValue().trim();
				const voices = { ...this.host.device.get().local.voices };
				if (value) voices[key] = value;
				else delete voices[key];
				this.saveLocal({ voices });
			});
		});
		void this.refreshLocalVoices();

		if (local.preset === "custom") {
			row("Audio format", TEXT.formatDesc).addDropdown((d) => {
				for (const f of Object.keys(FORMAT_LABEL) as LocalServerSettings["format"][]) d.addOption(f, FORMAT_LABEL[f]);
				d.setValue(local.format);
				d.selectEl.setAttr("data-tts-focus", "format");
				d.onChange((v) => this.saveLocal({ format: v as LocalServerSettings["format"] }));
			});
		}
	}

	private localVoiceRow: Setting | null = null;
	private localVoiceButton: HTMLElement | null = null;
	private voiceListSeq = 0;

	/** Add "Choose…" to the voice row when the server lists its voices. */
	private async refreshLocalVoices(): Promise<void> {
		const setting = this.localVoiceRow;
		if (!setting) return;
		const seq = ++this.voiceListSeq;
		const local = this.host.device.get().local;
		const endpoint = normaliseEndpoint(local.endpoint);
		const usable = !!endpoint && endpointProblem(endpoint, this.env.platform, !!local.apiKeyId) === null;
		const voices = usable ? await listLocalVoices(obsidianTransport(), this.env) : [];
		if (seq !== this.voiceListSeq || !setting.settingEl.isConnected) return;
		if (!voices.length) {
			this.localVoiceButton?.remove();
			this.localVoiceButton = null;
			if (this.pendingFocus === "local-voice-choose") this.focus("local-voice");
			return;
		}
		if (this.localVoiceButton?.isConnected) return;
		setting.addButton((b) => {
			b.setButtonText("Choose…");
			b.buttonEl.setAttr("data-tts-focus", "local-voice-choose");
			this.localVoiceButton = b.buttonEl;
			if (this.pendingFocus === "local-voice-choose") this.el.win.setTimeout(() => this.focus("local-voice-choose"), 0);
			b.onClick(() => openVoicePicker(this.env, this.lang(), () => {
				this.host.changed();
				this.draw("local-voice-choose");
			}));
		});
	}

	private testRow(row: (name: string, desc?: string) => Setting): void {
		const setting = row("Test voice", TEXT.testDesc);
		const resultEl = setting.descEl.createDiv({ cls: "tmr-tts-settings-problem tmr-hidden", attr: { role: "status", "aria-live": "polite" } });
		let playing = false;
		setting.addButton((b) => {
			b.setButtonText("Play sample");
			b.buttonEl.setAttr("data-tts-focus", "sample");
			b.onClick(() => {
				if (playing) {
					stopSample();
					return;
				}
				playing = true;
				watchWindow(b.buttonEl);
				resultEl.addClass("tmr-hidden");
				// A server voice can take many seconds before the first sound. Without a start
				// callback in sample.ts there is no way to tell, so say what a press does.
				b.setButtonText(SAMPLE_REPORTS_START ? "Loading…" : "Stop sample");
				const onStart = (): void => {
					if (playing && b.buttonEl.isConnected) b.setButtonText("Stop sample");
				};
				void playSampleWithStart(this.env, "", this.lang(), onStart).then((message) => {
					playing = false;
					if (!b.buttonEl.isConnected) return;
					b.setButtonText("Play sample");
					resultEl.setText(message ? onThisPage(message) : "");
					resultEl.toggleClass("tmr-hidden", !message);
				});
			});
		});
	}

	/* ── Listening ─────────────────────────────────────────────────────── */

	private listeningGroup(): void {
		const row = this.group("Listening");
		const settings = this.host.settings();
		const platform = this.env.platform;

		const speed = row("Speed", TEXT.speedDesc);
		let slider: SliderComponent | null = null;
		speed.addExtraButton((b) => b
			.setIcon("rotate-ccw")
			.setTooltip("Restore default")
			.onClick(() => {
				slider?.setValue(1);
				this.saveDevice({ rate: 1 });
			}));
		speed.addSlider((s) => {
			slider = s;
			s.setLimits(RATE_MIN, RATE_MAX, 0.05)
				.setDisplayFormat(fmtRate)
				.setValue(this.host.device.get().rate)
				.setInstant(false)
				.onChange((n) => {
					if (n !== this.host.device.get().rate) this.saveDevice({ rate: n });
				});
			s.sliderEl.setAttr("data-tts-focus", "speed");
			s.sliderEl.setAttr("aria-label", "Speed");
		});

		row("Turn pages automatically", TEXT.autoTurnDesc).addToggle((t) => t
			.setValue(settings.autoTurn)
			.onChange((v) => { this.host.settings().autoTurn = v; this.saveSynced(); }));

		row("Highlight", TEXT.highlightDesc).addDropdown((d: DropdownComponent) => {
			for (const mode of Object.keys(HIGHLIGHT_LABEL) as HighlightMode[]) d.addOption(mode, HIGHLIGHT_LABEL[mode]);
			d.setValue(settings.highlight);
			d.onChange((v) => { this.host.settings().highlight = v as HighlightMode; this.saveSynced(); });
		});

		row("Skip footnotes", TEXT.footnoteDesc).addToggle((t) => t
			.setValue(settings.skipFootnotes)
			.onChange((v) => { this.host.settings().skipFootnotes = v; this.saveSynced(); }));

		row("Skip distance", TEXT.skipDesc).addSlider((s) => {
			s.setLimits(5, 60, 5)
				.setDisplayFormat((n) => `${n} s`)
				.setValue(settings.skipSeconds)
				.setInstant(false)
				.onChange((n) => {
					this.host.settings().skipSeconds = n;
					this.saveSynced();
				});
			s.sliderEl.setAttr("aria-label", "Skip distance in seconds");
		});

		if (!platform.mobile) {
			row("Media keys", TEXT.mediaDesc).addToggle((t) => t
				.setValue(settings.mediaKeys)
				.onChange((v) => { this.host.settings().mediaKeys = v; this.saveSynced(); }));
		} else {
			row("Keep screen awake", TEXT.awakeDesc).addToggle((t) => t
				.setValue(settings.keepAwake)
				.onChange((v) => { this.host.settings().keepAwake = v; this.saveSynced(); }));
		}

		row("Continuous audio stream", TEXT.streamDesc).addToggle((t) => t
			.setValue(this.host.device.get().useStream)
			.onChange((v) => this.saveDevice({ useStream: v })));
	}
}

/** The fields a preset fills: only those that are empty or still hold another preset's default. */
function presetPatch(local: LocalServerSettings, next: LocalPreset, mobile: boolean): Partial<LocalServerSettings> {
	const target = LOCAL_PRESETS[next];
	const defaults = (pick: (p: (typeof LOCAL_PRESETS)[LocalPreset]) => string): string[] => PRESETS.map((p) => pick(LOCAL_PRESETS[p]));
	const patch: Partial<LocalServerSettings> = { preset: next };
	const endpoint = local.endpoint.trim();
	if (!endpoint || defaults((p) => p.endpoint).indexOf(endpoint) >= 0) {
		// On a phone, localhost is the phone itself: leave the address for the user to enter.
		patch.endpoint = mobile ? "" : target.endpoint;
	}
	const model = local.model.trim();
	if (!model || defaults((p) => p.model).indexOf(model) >= 0) patch.model = target.model;
	if (local.format === "auto" || defaults((p) => p.format).indexOf(local.format) >= 0) {
		patch.format = next === "custom" ? "auto" : target.format;
	}
	return patch;
}

interface ProviderLike {
	endpoint?: unknown;
	apiKeyId?: unknown;
}

/** True only for an https address on openrouter.ai itself, not a look-alike host or a path. */
function isOpenRouterHost(endpoint: string): boolean {
	try {
		const url = new URL(endpoint);
		return url.protocol === "https:" && url.hostname.toLowerCase() === "openrouter.ai";
	} catch {
		return false;
	}
}

/** The key id of an OpenRouter AI provider in the same plugin's settings, if there is one. */
export function existingOpenRouterKeyId(app: App, readAloud: ReadAloudSettings): string {
	const plugins = (app as unknown as { plugins?: { plugins?: Record<string, { settings?: { readAloud?: unknown; aiProviders?: unknown } }> } }).plugins?.plugins;
	if (!plugins) return "";
	for (const id of Object.keys(plugins)) {
		const s = plugins[id]?.settings;
		if (!s || s.readAloud !== readAloud || !Array.isArray(s.aiProviders)) continue;
		for (const p of s.aiProviders as ProviderLike[]) {
			if (typeof p?.endpoint === "string" && isOpenRouterHost(p.endpoint)
				&& typeof p.apiKeyId === "string" && p.apiKeyId) return p.apiKeyId;
		}
	}
	return "";
}

/** The catalogue name of the chosen voice, or its id when it was typed or the list lacks it. */
export function voiceLabel(model: { voices: readonly { id: string; name: string }[] } | null | undefined, voice: string | null | undefined): string {
	if (!voice) return "No voice chosen";
	return model?.voices.find((v) => v.id === voice)?.name || voice;
}
