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

/** Tests that need HTTP inject their own transport; this default always fails. */
export function requestUrl(_request: unknown): Promise<never> {
	return Promise.reject(new Error("requestUrl is not available in unit tests"));
}
