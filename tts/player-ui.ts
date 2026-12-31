// reader-aloud: the Listen toggle and the player pill.
// It only draws PlayerState and calls PlayerActions; the controller owns every decision.

import { Menu, Modal, Setting, getIconIds, setIcon } from "obsidian";
import type { App, Component } from "obsidian";
import { RATE_PRESETS, SLEEP_MINUTES } from "./types";
import type { PlayerActions, PlayerState, SleepChoice } from "./types";

interface PlayerEls {
	root: HTMLElement;
	toggle: HTMLButtonElement;
	pill: HTMLElement;
	back: HTMLButtonElement;
	ret: HTMLButtonElement;
	play: HTMLButtonElement;
	forward: HTMLButtonElement;
	here: HTMLButtonElement;
	speed: HTMLButtonElement;
	speedLabel: HTMLElement;
	flash: HTMLElement;
	more: HTMLButtonElement;
	close: HTMLButtonElement;
}

/** Below this gap, a click on the button whose menu just closed means "close it", not "open again". */
const MENU_REOPEN_MS = 300;

/** At or below this reader width the pill takes its narrow placement, whatever the window width. */
export const NARROW_PX = 550;

export class PlayerUi {
	private els: PlayerEls | null = null;
	private state: PlayerState | null = null;
	/** What the current DOM shows, so update() touches only what changed. Reset on every mount. */
	private drawn = new Map<string, string>();
	private menu: Menu | null = null;
	private menuOwner: HTMLElement | null = null;
	private menuClosed: { owner: HTMLElement; at: number } | null = null;
	/** The minutes last chosen here, so the sleep menu can tick it while that timer runs. */
	private chosenMinutes: number | null = null;

	constructor(readonly actions: PlayerActions, readonly app: App) {}

	/** Called from ReaderView.renderShell(): the old DOM is gone, build again inside `root`. */
	mount(root: HTMLElement, shell: Component): void {
		this.hideMenu();
		this.els = null;
		this.drawn = new Map();
		// A shell rebuilt without empty() must still end with one toggle and one pill.
		for (const old of Array.from(root.querySelectorAll(":scope > .tmr-tts-toggle, :scope > .tmr-tts-player"))) old.remove();

		const icons = iconSet();
		const toggle = createButton(root, "tmr-tts-toggle", "Listen");
		toggle.setAttribute("aria-pressed", "false");
		toggle.setAttribute("aria-keyshortcuts", "P");
		putIcon(toggle, icons, "headphones");
		// Drawn left of the bookmark, so it comes before it in Tab order too.
		const bookmark = root.querySelector(":scope > .tmr-bookmark-toggle");
		if (bookmark) bookmark.before(toggle);

		const pill = root.createDiv({ cls: "tmr-tts-player tmr-hidden" });
		pill.setAttribute("role", "group");
		pill.setAttribute("aria-label", "Read aloud");
		// The centred pill sits left of the toggle on screen: Tab reaches it first.
		toggle.before(pill);

		const back = createButton(pill, "tmr-tts-btn tmr-tts-back", "Skip back");
		back.setAttribute("aria-keyshortcuts", "Shift+ArrowLeft");
		putIcon(back, icons, "rewind");
		const ret = createButton(pill, "tmr-tts-btn tmr-tts-text tmr-tts-return tmr-hidden", "Return to the spoken text");
		ret.setText("Return");
		const play = createButton(pill, "tmr-tts-btn tmr-tts-play", "Play");
		play.setAttribute("aria-keyshortcuts", "P");
		const forward = createButton(pill, "tmr-tts-btn tmr-tts-forward", "Skip forward");
		forward.setAttribute("aria-keyshortcuts", "Shift+ArrowRight");
		putIcon(forward, icons, "fast-forward");
		// The accessible name starts with the visible words, for voice control (WCAG 2.5.3).
		const here = createButton(pill, "tmr-tts-btn tmr-tts-text tmr-tts-here tmr-hidden", "Read here, from this page");
		here.setText("Read here");
		const speed = createButton(pill, "tmr-tts-btn tmr-tts-speed", "Speed 1×");
		speed.setAttribute("aria-haspopup", "menu");
		speed.setAttribute("aria-expanded", "false");
		const speedLabel = speed.createSpan({ cls: "tmr-tts-speed-label", text: "1×" });
		const more = createButton(pill, "tmr-tts-btn tmr-tts-more", "More");
		more.setAttribute("aria-haspopup", "menu");
		more.setAttribute("aria-expanded", "false");
		putIcon(more, icons, "more-horizontal", "ellipsis");
		more.createSpan({ cls: "tmr-tts-dot" }).setAttribute("aria-hidden", "true");
		const close = createButton(pill, "tmr-tts-btn tmr-tts-close", "Stop");
		close.setAttribute("aria-keyshortcuts", "Shift+P");
		putIcon(close, icons, "x");
		// Volume and other short messages: outside the pill's flow, so no button moves while it shows.
		const flash = pill.createDiv({ cls: "tmr-tts-flash tmr-hidden", attr: { role: "status", "aria-live": "polite" } });

		const els: PlayerEls = { root, toggle, pill, back, ret, play, forward, here, speed, speedLabel, flash, more, close };

		// Taps on the pill, its gaps or its border never reach the reader's page-turn handlers.
		shell.registerDomEvent(pill, "click", (e) => e.stopPropagation());
		for (const button of [toggle, back, ret, play, forward, here, speed, more, close]) {
			// Keeps focus (and a desktop selection) where it was, so Space and the arrows still turn pages.
			shell.registerDomEvent(button, "mousedown", (e) => e.preventDefault());
		}
		// iOS has collapsed the selection by the time `click` runs.
		for (const button of [toggle, play]) {
			shell.registerDomEvent(button, "pointerdown", () => this.actions.captureSelection(), { capture: true });
		}
		shell.registerDomEvent(toggle, "click", () => this.actions.toggle());
		shell.registerDomEvent(play, "click", () => this.actions.toggle());
		shell.registerDomEvent(back, "click", () => this.actions.skip(-1));
		shell.registerDomEvent(forward, "click", () => this.actions.skip(1));
		shell.registerDomEvent(ret, "click", () => this.actions.returnToVoice());
		shell.registerDomEvent(here, "click", () => this.actions.readHere());
		shell.registerDomEvent(close, "click", () => this.actions.stop());
		shell.registerDomEvent(speed, "click", () => this.openMenu(speed, (menu) => this.fillSpeedMenu(menu)));
		shell.registerDomEvent(more, "click", () => this.openMenu(more, (menu) => this.fillMoreMenu(menu, more)));
		shell.register(() => {
			if (this.els !== els) return;
			this.hideMenu();
			this.els = null;
		});
		watchWidth(root, shell);

		this.els = els;
		if (this.state) this.draw(this.state);
	}

	update(state: PlayerState): void {
		this.state = state;
		if (this.els) this.draw(state);
	}

	/* ── Drawing ─────────────────────────────────────────────────────────── */

	private draw(state: PlayerState): void {
		const els = this.els;
		if (!els) return;
		const idle = state.status === "idle";
		const busy = state.status === "loading" || (state.status === "playing" && state.stalled);
		const sounding = state.status === "loading" || state.status === "playing";

		this.set("pressed", String(sounding), (v) => els.toggle.setAttribute("aria-pressed", v));

		this.set("idle", String(idle), () => {
			if (idle) {
				// Never strand focus on a control that is about to vanish.
				if (els.pill.contains(els.pill.doc.activeElement)) els.toggle.focus();
				els.pill.addClass("tmr-hidden");
			} else {
				els.pill.removeClass("tmr-hidden");
			}
		});

		this.set("busy", String(busy), () => {
			els.pill.toggleClass("tmr-tts-loading", busy);
			if (busy) els.play.setAttribute("aria-busy", "true");
			else els.play.removeAttribute("aria-busy");
		});

		this.set("playIcon", sounding ? "pause" : "play", (icon) => {
			els.play.empty();
			putIcon(els.play, iconSet(), icon);
			els.play.createSpan({ cls: "tmr-tts-spinner" }).setAttribute("aria-hidden", "true");
		});
		const playLabel = state.status === "loading" ? "Loading" : state.status === "playing" ? "Pause" : "Play";
		this.set("playLabel", playLabel, (v) => els.play.setAttribute("aria-label", v));

		this.set("away", String(state.away), () => {
			const away = state.away;
			// Hand focus to the replacement. A hidden button takes no focus, so show it first.
			const focused = els.pill.doc.activeElement;
			els.back.toggleClass("tmr-hidden", away);
			els.forward.toggleClass("tmr-hidden", away);
			els.ret.toggleClass("tmr-hidden", !away);
			els.here.toggleClass("tmr-hidden", !away);
			if (away && focused === els.back) els.ret.focus();
			if (away && focused === els.forward) els.here.focus();
			if (!away && focused === els.ret) els.back.focus();
			if (!away && focused === els.here) els.forward.focus();
			// A narrow pane or a phone hides Stop while away (styles.css).
			if (away && focused === els.close && bottomPlaced(els.root)) els.here.focus();
		});

		const rate = formatRate(state.rate);
		this.set("speedLabel", rate, (v) => els.speedLabel.setText(v));
		this.set("speedAria", `Speed ${rate}`, (v) => els.speed.setAttribute("aria-label", v));
		this.set("flash", state.flash ?? "", (v) => {
			els.flash.setText(v);
			els.flash.toggleClass("tmr-hidden", !v);
		});

		const sleeping = state.sleep.kind !== "off";
		this.set("sleeping", String(sleeping), () => {
			els.pill.toggleClass("tmr-tts-sleeping", sleeping);
			els.more.setAttribute("aria-label", sleeping ? "More, sleep timer on" : "More");
		});
	}

	/** Where the pill is on screen, or null while it is hidden. The controller keeps the spoken word out from under it. */
	pillRect(): DOMRect | null {
		const els = this.els;
		if (!els || !els.pill.isConnected || els.pill.hasClass("tmr-hidden")) return null;
		const r = els.pill.getBoundingClientRect();
		if (r.width <= 0 || r.height <= 0) return null;
		// Hidden by CSS (search, a pane, the GlossBar): it covers nothing.
		const style = els.pill.win.getComputedStyle(els.pill);
		if (style.visibility === "hidden" || style.display === "none") return null;
		// The bottom placements (B1 and B2 over the phone navbar, C in a narrow pane) are a little narrower than the
		// text: the whole line is covered. Placement A hangs in the top band (a phone turned sideways too) and keeps
		// its own box.
		if (!bottomPlaced(els.root)) return r;
		const root = els.root.getBoundingClientRect();
		return new DOMRect(root.left, r.top, root.width, r.height);
	}

	private set(key: string, value: string, apply: (value: string) => void): void {
		if (this.drawn.get(key) === value) return;
		this.drawn.set(key, value);
		apply(value);
	}

	/* ── Menus ───────────────────────────────────────────────────────────── */

	private openMenu(owner: HTMLElement, fill: (menu: Menu) => void): void {
		// The press that closed this button's menu should not open it again.
		const closed = this.menuClosed;
		if (closed && closed.owner === owner && Date.now() - closed.at < MENU_REOPEN_MS) {
			this.menuClosed = null;
			return;
		}
		if (this.menu && this.menuOwner === owner) {
			this.hideMenu();
			return;
		}
		this.hideMenu();
		const menu = new Menu();
		fill(menu);
		this.showMenu(menu, owner);
	}

	private showMenu(menu: Menu, owner: HTMLElement): void {
		this.menu = menu;
		this.menuOwner = owner;
		owner.setAttribute("aria-expanded", "true");
		menu.onHide(() => {
			if (this.menu !== menu) return;
			owner.setAttribute("aria-expanded", "false");
			this.menu = null;
			this.menuOwner = null;
			this.menuClosed = { owner, at: Date.now() };
		});
		const r = owner.getBoundingClientRect();
		const win = owner.win;
		// Open away from the screen edge the pill is on: below at the top, above at the bottom.
		const below = r.top + r.height / 2 < win.innerHeight / 2;
		menu.showAtPosition({ x: r.left, y: below ? r.bottom + 4 : r.top - 4 }, owner.doc);
	}

	private hideMenu(): void {
		const menu = this.menu;
		this.menuOwner?.setAttribute("aria-expanded", "false");
		this.menu = null;
		this.menuOwner = null;
		menu?.hide();
	}

	private fillSpeedMenu(menu: Menu): void {
		const state = this.state;
		if (!state) return;
		const { min, max } = state.rateRange;
		for (const preset of RATE_PRESETS) {
			menu.addItem((item) => item
				.setTitle(formatRate(preset))
				.setChecked(Math.abs(state.rate - preset) < 0.001)
				.setDisabled(preset > max + 1e-9 || preset < min - 1e-9)
				.onClick(() => this.actions.setRate(preset)));
		}
		menu.addSeparator();
		menu.addItem((item) => item
			.setTitle("More speeds…")
			.onClick(() => openSpeedModal(this.app, state.rate, state.rateRange, (rate) => this.actions.setRate(rate))));
	}

	private fillMoreMenu(menu: Menu, owner: HTMLElement): void {
		const state = this.state;
		if (!state) return;
		menu.addItem((item) => item.setTitle("Voice…").onClick(() => this.actions.openVoicePicker()));
		menu.addItem((item) => item
			.setTitle(sleepTitle(state.sleep))
			// After this menu has closed: a menu opened inside another's click handler is closed with it.
			.onClick(() => { window.setTimeout(() => this.openSleepMenu(owner), 0); }));
		menu.addItem((item) => item
			.setTitle("Turn pages automatically")
			.setChecked(state.autoTurn)
			.onClick(() => this.actions.toggleAutoTurn()));
		menu.addSeparator();
		menu.addItem((item) => item.setTitle("Stop").onClick(() => this.actions.stop()));
		menu.addItem((item) => item.setTitle("Read aloud settings…").onClick(() => this.actions.openSettings()));
	}

	private openSleepMenu(owner: HTMLElement): void {
		const state = this.state;
		if (!state || !this.els || !owner.isConnected) return;
		this.hideMenu();
		const sleep = state.sleep;
		const menu = new Menu();
		const add = (title: string, choice: SleepChoice, checked: boolean): void => {
			menu.addItem((item) => item.setTitle(title).setChecked(checked).onClick(() => {
				this.chosenMinutes = choice.kind === "minutes" ? choice.minutes : null;
				this.actions.setSleep(choice);
			}));
		};
		add("Off", { kind: "off" }, sleep.kind === "off");
		for (const minutes of SLEEP_MINUTES) {
			add(`${minutes} minutes`, { kind: "minutes", minutes }, sleep.kind === "minutes" && this.chosenMinutes === minutes);
		}
		add("End of chapter", { kind: "chapter" }, sleep.kind === "chapter");
		this.showMenu(menu, owner);
	}
}

/** A small modal with a speed slider (0.05 steps). `onChange` runs while the slider moves. */
export function openSpeedModal(app: App, rate: number, range: { min: number; max: number }, onChange: (rate: number) => void): void {
	new SpeedModal(app, rate, range, onChange).open();
}

class SpeedModal extends Modal {
	constructor(app: App, private rate: number, private range: { min: number; max: number }, private onChange: (rate: number) => void) {
		super(app);
	}

	onOpen(): void {
		const { min, max } = this.range;
		this.modalEl.addClass("tmr-tts-speed-modal");
		this.titleEl.setText("Speed");
		const start = clampRate(this.rate, min, max);
		const valueEl = createDiv({ cls: "tmr-tts-speed-value", text: formatRate(start) });
		const ref: { slider: HTMLInputElement | null } = { slider: null };
		const choose = (value: number): void => {
			const next = clampRate(value, min, max);
			valueEl.setText(formatRate(next));
			this.onChange(next);
		};
		const setting = new Setting(this.contentEl)
			.setName("Speed")
			.setDesc("Steps of 0.05. System voices on iPhone and iPad stop near 2×.")
			.addSlider((s) => {
				s.setLimits(min, max, 0.05).setValue(start);
				ref.slider = s.sliderEl;
				s.sliderEl.setAttribute("aria-label", "Speed");
				// "input" fires while dragging and for each arrow key; the controller debounces.
				s.sliderEl.addEventListener("input", () => choose(Number(s.sliderEl.value)));
			});
		setting.controlEl.prepend(valueEl);

		new Setting(this.contentEl).addButton((b) => b
			.setButtonText("Reset to 1×")
			.onClick(() => {
				if (ref.slider) ref.slider.value = String(clampRate(1, min, max));
				choose(1);
			}));
		ref.slider?.focus();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/* ── Helpers ─────────────────────────────────────────────────────────────── */

/** As styles.css places the pill: at the bottom in a window of 550px or less (B1, B2, C) and in a narrow pane (C). */
function bottomPlaced(root: HTMLElement): boolean {
	return root.hasClass("tmr-tts-narrow") || !!root.win.matchMedia?.(`(max-width: ${NARROW_PX}px)`).matches;
}

/** Window media queries cannot see a narrow reader pane in a wide window, so mark it on the root. */
function watchWidth(root: HTMLElement, shell: Component): void {
	const win = root.win as Window & { ResizeObserver?: typeof ResizeObserver };
	const Observer = win.ResizeObserver ?? (typeof ResizeObserver === "undefined" ? undefined : ResizeObserver);
	const apply = (width: number): void => {
		if (width > 0) root.toggleClass("tmr-tts-narrow", width <= NARROW_PX);
	};
	apply(root.getBoundingClientRect().width);
	if (!Observer) return;
	const observer = new Observer(() => apply(root.getBoundingClientRect().width));
	observer.observe(root);
	shell.register(() => observer.disconnect());
}

function createButton(parent: HTMLElement, cls: string, label: string): HTMLButtonElement {
	const button = parent.createEl("button", { cls });
	button.setAttribute("aria-label", label);
	return button;
}

/** Icon ids this Obsidian knows, or null when it cannot say (then the first choice is used). */
function iconSet(): Set<string> | null {
	const ids = getIconIds();
	return ids.length ? new Set(ids) : null;
}

/** Obsidian 1.13 may lack a newer Lucide name; an unknown id would leave an empty button. */
function putIcon(el: HTMLElement, known: Set<string> | null, ...ids: string[]): void {
	const id = known ? ids.find((name) => known.has(name) || known.has(`lucide-${name}`)) ?? ids[0] : ids[0];
	setIcon(el, id);
}

function formatRate(rate: number): string {
	return `${Math.round(rate * 100) / 100}×`;
}

function clampRate(rate: number, min: number, max: number): number {
	return Math.round(Math.min(max, Math.max(min, rate)) * 100) / 100;
}

/** The minutes are what is left, so the item says so. */
export function sleepTitle(sleep: SleepChoice): string {
	if (sleep.kind === "minutes") return `Sleep timer: ${sleep.minutes} ${sleep.minutes === 1 ? "minute" : "minutes"} left`;
	if (sleep.kind === "chapter") return "Sleep timer: end of chapter";
	return "Sleep timer…";
}
