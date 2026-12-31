// reader-aloud: Media Session (media keys, lock screen), the desktop media-key holder and the screen wake lock.
// No obsidian import at run time: every platform decision comes from env.platform and env.settings().

import type { EngineEnv, EngineKind, PlayerStatus } from "./types";
import { silentWav } from "./wav";

export interface MediaInfo {
	status: PlayerStatus;
	engine: EngineKind | null;
	title: string;
	chapter: string;
}

export interface MediaHandlers {
	toggle(): void;
	skip(direction: 1 | -1): void;
}

type Action = "play" | "pause" | "seekbackward" | "seekforward" | "previoustrack" | "nexttrack";
const ACTIONS: readonly Action[] = ["play", "pause", "seekbackward", "seekforward", "previoustrack", "nexttrack"];

interface Sentinel {
	released: boolean;
	release(): Promise<void>;
	addEventListener(type: "release", fn: () => void): void;
	removeEventListener(type: "release", fn: () => void): void;
}

interface WakeLockApi {
	request(type: "screen"): Promise<Sentinel>;
}

export class MediaControls {
	private info: MediaInfo = { status: "idle", engine: null, title: "", chapter: "" };
	private disposed = false;

	// Media Session
	private handlersSet = false;
	private metaKey: string | null = null;
	private stateSet: MediaSessionPlaybackState | null = null;

	// Desktop media-key holder
	private holder: HTMLAudioElement | null = null;
	private holderUrl: string | null = null;

	// Wake lock
	private lock: Sentinel | null = null;
	private lockPending = false;
	private readonly onLockReleased = (): void => {
		if (this.lock) this.lock.removeEventListener("release", this.onLockReleased);
		this.lock = null;
	};
	private readonly onVisibility = (): void => this.syncWakeLock();
	private listening = false;

	constructor(protected readonly env: EngineEnv, protected readonly handlers: MediaHandlers) {
		if (this.env.platform.mobile && wakeLockApi()) {
			document.addEventListener("visibilitychange", this.onVisibility);
			this.listening = true;
		}
	}

	update(info: MediaInfo): void {
		if (this.disposed) return;
		this.info = { status: info.status, engine: info.engine, title: info.title, chapter: info.chapter };
		this.syncSession();
		this.syncHolder();
		this.syncWakeLock();
	}

	dispose(): void {
		if (this.disposed) return;
		this.info = { status: "idle", engine: null, title: "", chapter: "" };
		this.clearSession(true);
		this.removeHolder();
		this.releaseWakeLock();
		if (this.listening) {
			document.removeEventListener("visibilitychange", this.onVisibility);
			this.listening = false;
		}
		this.disposed = true;
	}

	/* ── Media Session ─────────────────────────────────────────────────────── */

	private wantsSession(): boolean {
		const { status, engine } = this.info;
		if (status === "idle" || engine === null) return false;
		const p = this.env.platform;
		if (p.os === "android") return false;
		// System speech on iOS runs on a mixable audio session and cannot own Now Playing.
		if (p.os === "ios") return engine === "server";
		if (p.mobile) return false;
		// Desktop system voices only reach the keys through the holder, which the setting controls.
		if (engine === "system") return this.env.settings().mediaKeys;
		return true;
	}

	private syncSession(): void {
		const session = mediaSession();
		if (!session) return;
		if (!this.wantsSession()) {
			this.clearSession(false);
			return;
		}
		if (!this.handlersSet) {
			for (const action of ACTIONS) {
				try {
					session.setActionHandler(action, (details) => this.onAction(details.action as Action));
				} catch {
					// An action this browser does not know.
				}
			}
			this.handlersSet = true;
		}
		const key = this.info.title + "\u0000" + this.info.chapter;
		if (key !== this.metaKey) {
			const Meta = window.MediaMetadata as typeof MediaMetadata | undefined;
			if (Meta) {
				try {
					session.metadata = new Meta({ title: this.info.title, artist: this.info.chapter });
				} catch {
					// Metadata is cosmetic.
				}
			}
			this.metaKey = key;
		}
		const state: MediaSessionPlaybackState = this.info.status === "paused" ? "paused" : "playing";
		if (state !== this.stateSet) {
			session.playbackState = state;
			this.stateSet = state;
		}
	}

	private clearSession(force: boolean): void {
		const session = mediaSession();
		if (!session) return;
		if (!force && !this.handlersSet && this.metaKey === null && this.stateSet === null) return;
		for (const action of ACTIONS) {
			try {
				session.setActionHandler(action, null);
			} catch {
				// Same as above.
			}
		}
		session.metadata = null;
		session.playbackState = "none";
		this.handlersSet = false;
		this.metaKey = null;
		this.stateSet = null;
	}

	private onAction(action: Action): void {
		if (this.disposed) return;
		const running = this.info.status === "playing" || this.info.status === "loading";
		switch (action) {
			// Hardware play and pause keys follow playbackState; ignore one that would undo itself.
			case "play":
				if (!running) this.handlers.toggle();
				break;
			case "pause":
				if (running) this.handlers.toggle();
				break;
			case "seekbackward":
			case "previoustrack":
				this.handlers.skip(-1);
				break;
			case "seekforward":
			case "nexttrack":
				this.handlers.skip(1);
				break;
		}
	}

	/* ── Desktop media-key holder ──────────────────────────────────────────── */

	private syncHolder(): void {
		const { status, engine } = this.info;
		const wanted = !this.env.platform.mobile && engine === "system" && this.env.settings().mediaKeys
			&& (status === "playing" || status === "loading" || status === "paused");
		if (!wanted) {
			this.removeHolder();
			return;
		}
		if (!this.holder && !this.makeHolder()) return;
		const el = this.holder;
		if (!el) return;
		if (status === "paused") {
			if (!el.paused) el.pause();
		} else if (el.paused) {
			el.play().catch(() => {
				// No gesture yet or no audio device: the keys simply do not reach us.
			});
		}
	}

	private makeHolder(): boolean {
		// Obsidian's global createEl; absent under Node tests and in bare pages.
		if (typeof createEl !== "function") return false;
		try {
			// Chromium gives the media keys only to a page with audible media playing: digital
			// silence at normal volume counts, a muted element does not. Never attached to the page.
			const url = URL.createObjectURL(new Blob([silentWav(10)], { type: "audio/wav" }));
			const el = createEl("audio");
			el.loop = true;
			el.preload = "auto";
			el.src = url;
			this.holder = el;
			this.holderUrl = url;
			return true;
		} catch {
			return false;
		}
	}

	private removeHolder(): void {
		const el = this.holder;
		if (el) {
			el.pause();
			el.removeAttribute("src");
			el.load();
		}
		if (this.holderUrl) URL.revokeObjectURL(this.holderUrl);
		this.holder = null;
		this.holderUrl = null;
	}

	/* ── Wake lock ─────────────────────────────────────────────────────────── */

	private wantsWakeLock(): boolean {
		return !this.disposed && this.env.platform.mobile && this.env.settings().keepAwake
			&& this.info.status === "playing" && document.visibilityState === "visible";
	}

	private syncWakeLock(): void {
		const api = wakeLockApi();
		if (!api) return;
		if (!this.wantsWakeLock()) {
			this.releaseWakeLock();
			return;
		}
		if (this.lock || this.lockPending) return;
		this.lockPending = true;
		let request: Promise<Sentinel>;
		try {
			request = api.request("screen");
		} catch {
			this.lockPending = false;
			return;
		}
		request.then((sentinel) => {
			this.lockPending = false;
			if (!this.wantsWakeLock() || sentinel.released) {
				if (!sentinel.released) sentinel.release().catch(() => undefined);
				return;
			}
			this.lock = sentinel;
			sentinel.addEventListener("release", this.onLockReleased);
		}, () => {
			// Refused (hidden page, low battery, policy). Try again on the next change.
			this.lockPending = false;
		});
	}

	private releaseWakeLock(): void {
		const lock = this.lock;
		if (!lock) return;
		lock.removeEventListener("release", this.onLockReleased);
		this.lock = null;
		lock.release().catch(() => undefined);
	}
}

function mediaSession(): MediaSession | null {
	if (typeof window === "undefined") return null;
	const nav = window.navigator as Navigator & { mediaSession?: MediaSession };
	const session = nav.mediaSession;
	return session && typeof session.setActionHandler === "function" ? session : null;
}

function wakeLockApi(): WakeLockApi | null {
	if (typeof window === "undefined") return null;
	const nav = window.navigator as Navigator & { wakeLock?: WakeLockApi };
	const api = nav.wakeLock;
	return api && typeof api.request === "function" ? api : null;
}
