// reader-aloud: a minimal stand-in for the `obsidian` module in Node unit tests.
// scripts/test.mjs aliases `obsidian` to this file. Only what the tests need is here.

export const Platform = {
	isDesktop: true,
	isDesktopApp: true,
	isMobile: false,
	isMobileApp: false,
	isPhone: false,
	isTablet: false,
	isMacOS: true,
	isWin: false,
	isLinux: false,
	isIosApp: false,
	isAndroidApp: false,
	isSafari: false,
};

type Cleanup = () => void;

export class Component {
	private children: Component[] = [];
	private cleanups: Cleanup[] = [];
	private loaded = false;

	load(): void {
		if (this.loaded) return;
		this.loaded = true;
		this.onload();
		for (const child of this.children) child.load();
	}

	onload(): void {}

	unload(): void {
		if (!this.loaded) return;
		this.loaded = false;
		for (const child of this.children.splice(0)) child.unload();
		for (const cleanup of this.cleanups.splice(0).reverse()) cleanup();
		this.onunload();
	}

	onunload(): void {}

	addChild<T extends Component>(child: T): T {
		this.children.push(child);
		if (this.loaded) child.load();
		return child;
	}

	removeChild<T extends Component>(child: T): T {
		const at = this.children.indexOf(child);
		if (at >= 0) this.children.splice(at, 1);
		child.unload();
		return child;
	}

	register(cleanup: Cleanup): void {
		this.cleanups.push(cleanup);
	}

	registerEvent(_ref: unknown): void {}

	registerDomEvent(
		target: EventTarget,
		type: string,
		listener: (event: Event) => void,
		options?: boolean | AddEventListenerOptions,
	): void {
		target.addEventListener(type, listener, options);
		this.register(() => target.removeEventListener(type, listener, options));
	}

	registerInterval(id: number): number {
		this.register(() => globalThis.clearInterval(id));
		return id;
	}
}

/** Every Notice text shown so far, oldest first. Tests may clear it. */
export const noticeLog: string[] = [];

export class Notice {
	constructor(public message: string | DocumentFragment, public duration?: number) {
		noticeLog.push(typeof message === "string" ? message : (message.textContent ?? ""));
	}

	setMessage(message: string | DocumentFragment): this {
		this.message = message;
		return this;
	}

	hide(): void {}
}

/** Runs at once in tests: there is no need to wait for a real debounce. */
export function debounce<T extends unknown[]>(fn: (...args: T) => unknown, _wait?: number, _resetTimer?: boolean): (...args: T) => void {
	return (...args: T) => {
		fn(...args);
	};
}

export function setIcon(_el: unknown, _iconId: string): void {}

export function setTooltip(_el: unknown, _text: string): void {}

export function getIconIds(): string[] {
	return [];
}

export interface StubMenuItem {
	title: string;
	checked: boolean | null;
	disabled: boolean;
	click: (() => void) | null;
}

class MenuItem {
	readonly data: StubMenuItem = { title: "", checked: null, disabled: false, click: null };
	setTitle(title: string): this { this.data.title = title; return this; }
	setIcon(_icon: string | null): this { return this; }
	setChecked(checked: boolean | null): this { this.data.checked = checked; return this; }
	setDisabled(disabled: boolean): this { this.data.disabled = disabled; return this; }
	setSection(_section: string): this { return this; }
	onClick(click: () => void): this { this.data.click = click; return this; }
}

export class Menu {
	readonly items: StubMenuItem[] = [];
	addItem(build: (item: MenuItem) => unknown): this {
		const item = new MenuItem();
		build(item);
		this.items.push(item.data);
		return this;
	}
	addSeparator(): this { return this; }
	showAtMouseEvent(_event: unknown): this { return this; }
	showAtPosition(_position: unknown): this { return this; }
	hide(): this { return this; }
}

export class Modal {
	constructor(public app: unknown) {}
	open(): void {}
	close(): void {}
}

/** Every request handed to requestUrl, so a test can check what Obsidian's transport would send. */
export const requestUrlLog: unknown[] = [];

/** Tests that need HTTP inject their own transport; this default always fails. */
export function requestUrl(request: unknown): Promise<never> {
	requestUrlLog.push(request);
	return Promise.reject(new Error("requestUrl is not available in unit tests"));
}

/* ── Settings and picker stand-ins ────────────────────────────────────────────
 * They build no DOM: unit tests never draw the settings page or a picker. They
 * exist so that modules which import these names can be bundled for Node. */

type AnyFn = (...args: never[]) => unknown;

class StubControl {
	setValue(_value: unknown): this { return this; }
	getValue(): unknown { return undefined; }
	setDisabled(_disabled: boolean): this { return this; }
	onChange(_callback: AnyFn): this { return this; }
	onClick(_callback: AnyFn): this { return this; }
	setPlaceholder(_text: string): this { return this; }
	setButtonText(_text: string): this { return this; }
	setCta(): this { return this; }
	setWarning(): this { return this; }
	removeCta(): this { return this; }
	setIcon(_icon: string): this { return this; }
	setTooltip(_text: string, _options?: unknown): this { return this; }
	setClass(_cls: string): this { return this; }
	addOption(_value: string, _label: string): this { return this; }
	addOptions(_options: Record<string, string>): this { return this; }
	setLimits(_min: number | null, _max: number | null, _step: number | "any"): this { return this; }
	setDynamicTooltip(): this { return this; }
	setInstant(_instant: boolean): this { return this; }
}

export class ButtonComponent extends StubControl { constructor(_el?: unknown) { super(); } }
export class ExtraButtonComponent extends StubControl { constructor(_el?: unknown) { super(); } }
export class TextComponent extends StubControl { constructor(_el?: unknown) { super(); } }
export class TextAreaComponent extends StubControl { constructor(_el?: unknown) { super(); } }
export class DropdownComponent extends StubControl { constructor(_el?: unknown) { super(); } }
export class ToggleComponent extends StubControl { constructor(_el?: unknown) { super(); } }
export class SliderComponent extends StubControl { constructor(_el?: unknown) { super(); } }
export class SecretComponent extends StubControl { constructor(_app?: unknown, _el?: unknown) { super(); } }

export class Setting {
	constructor(_containerEl?: unknown) {}
	setName(_name: unknown): this { return this; }
	setDesc(_desc: unknown): this { return this; }
	setClass(_cls: string): this { return this; }
	setHeading(): this { return this; }
	setDisabled(_disabled: boolean): this { return this; }
	setTooltip(_text: string, _options?: unknown): this { return this; }
	clear(): this { return this; }
	addButton(build: (component: ButtonComponent) => unknown): this { build(new ButtonComponent()); return this; }
	addExtraButton(build: (component: ExtraButtonComponent) => unknown): this { build(new ExtraButtonComponent()); return this; }
	addText(build: (component: TextComponent) => unknown): this { build(new TextComponent()); return this; }
	addTextArea(build: (component: TextAreaComponent) => unknown): this { build(new TextAreaComponent()); return this; }
	addDropdown(build: (component: DropdownComponent) => unknown): this { build(new DropdownComponent()); return this; }
	addToggle(build: (component: ToggleComponent) => unknown): this { build(new ToggleComponent()); return this; }
	addSlider(build: (component: SliderComponent) => unknown): this { build(new SliderComponent()); return this; }
	addComponent<T>(build: (el: unknown) => T): this { build(undefined); return this; }
}

export class SuggestModal<T> extends Modal {
	limit = 100;
	emptyStateText = "";
	setPlaceholder(_text: string): void {}
	setInstructions(_instructions: unknown): void {}
	getSuggestions(_query: string): T[] | Promise<T[]> { return []; }
	renderSuggestion(_value: T, _el: unknown): void {}
	onChooseSuggestion(_item: T, _event: unknown): void {}
}

export class FuzzySuggestModal<T> extends SuggestModal<T> {}

/** Obsidian 1.11+ settings group. Builds no DOM, like Setting above. */
export class SettingGroup {
	constructor(_containerEl?: unknown) {}
	setHeading(_heading: unknown): this { return this; }
	addClass(_cls: string): this { return this; }
	addSetting(build: (setting: Setting) => unknown): this { build(new Setting()); return this; }
}

/* ── Modal machinery for tests that open a picker ─────────────────────────────
 * Correction to the note above: tests do open pickers (tests/sample.test.ts). These are the members of
 * Obsidian's modals that the pickers use, as no-ops, so no test has to patch the prototypes itself. */

const modalProto = Modal.prototype as unknown as Record<string, unknown>;
modalProto.onOpen = function (): void {};
modalProto.onClose = function (): void {};
modalProto.contentEl = { empty: (): void => undefined };
const suggestProto = SuggestModal.prototype as unknown as Record<string, unknown>;
suggestProto.scope = { register: (): void => undefined };
suggestProto.inputEl = { dispatchEvent: (): boolean => true };
