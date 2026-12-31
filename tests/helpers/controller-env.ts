// reader-aloud: globals the controller reads under Node. Import this before tts/controller.
// The controller uses window.setTimeout/setInterval (mocked per test with node:test timers),
// document.hidden, document.body.querySelector and the visibilitychange event.

type Listener = () => void;

const listeners = new Map<string, Set<Listener>>();

export const fakeDocument = {
	hidden: false,
	/** What `document.body.querySelector` returns: set it to an object to simulate an open modal or menu. */
	overlay: null as unknown,
	body: {
		querySelector: (_selector: string): unknown => fakeDocument.overlay,
	},
	addEventListener(type: string, fn: Listener): void {
		let set = listeners.get(type);
		if (!set) {
			set = new Set();
			listeners.set(type, set);
		}
		set.add(fn);
	},
	removeEventListener(type: string, fn: Listener): void {
		listeners.get(type)?.delete(fn);
	},
	dispatch(type: string): void {
		for (const fn of Array.from(listeners.get(type) ?? [])) fn();
	},
	reset(): void {
		fakeDocument.hidden = false;
		fakeDocument.overlay = null;
	},
};

const g = globalThis as unknown as Record<string, unknown>;
g.window = globalThis;
g.document = fakeDocument;

/* ── Manual clock ─────────────────────────────────────────────────────── */

interface Timer {
	at: number;
	fn: () => void;
	every: number | null;
}

type TimerFns = Pick<typeof globalThis, "setTimeout" | "clearTimeout" | "setInterval" | "clearInterval">;

/** Replaces the global timers (window === globalThis) while installed. tick() runs due timers in time order. */
export class ManualClock {
	now = 0;
	private seq = 0;
	private timers = new Map<number, Timer>();
	private saved: TimerFns | null = null;

	install(): void {
		if (this.saved) return;
		this.now = 0;
		this.timers.clear();
		const g = globalThis as unknown as TimerFns;
		this.saved = { setTimeout: g.setTimeout, clearTimeout: g.clearTimeout, setInterval: g.setInterval, clearInterval: g.clearInterval };
		const add = (fn: () => void, ms: number | undefined, every: boolean): number => {
			const id = ++this.seq;
			const delay = Math.max(0, ms ?? 0);
			this.timers.set(id, { at: this.now + delay, fn, every: every ? Math.max(1, delay) : null });
			return id;
		};
		const remove = (id: unknown): void => { this.timers.delete(id as number); };
		const r = globalThis as unknown as Record<string, unknown>;
		r.setTimeout = (fn: () => void, ms?: number) => add(fn, ms, false);
		r.setInterval = (fn: () => void, ms?: number) => add(fn, ms, true);
		r.clearTimeout = remove;
		r.clearInterval = remove;
	}

	uninstall(): void {
		if (!this.saved) return;
		Object.assign(globalThis, this.saved);
		this.saved = null;
		this.timers.clear();
	}

	tick(ms: number): void {
		const end = this.now + ms;
		for (;;) {
			let id = -1;
			let next: Timer | null = null;
			for (const [k, v] of this.timers) {
				if (v.at <= end && (!next || v.at < next.at || (v.at === next.at && k < id))) {
					id = k;
					next = v;
				}
			}
			if (!next) break;
			this.now = next.at;
			if (next.every !== null) next.at += next.every;
			else this.timers.delete(id);
			next.fn();
		}
		this.now = end;
	}

	/** The window is throttled or the phone is locked for `ms`: the clock moves and no timer fires.
	 *  Each overdue timer fires once on the next tick, as a browser runs a late interval once. */
	sleep(ms: number): void {
		this.now += ms;
		for (const v of this.timers.values()) if (v.at < this.now) v.at = this.now;
	}

	get pending(): number {
		return this.timers.size;
	}
}

export const clock = new ManualClock();
