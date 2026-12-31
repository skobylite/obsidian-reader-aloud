// reader-aloud: Media Session (media keys, lock screen), the desktop media-key holder and the screen wake lock.

import type { EngineEnv, EngineKind, PlayerStatus } from "./types";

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

export class MediaControls {
	constructor(protected readonly env: EngineEnv, protected readonly handlers: MediaHandlers) {}
	update(_info: MediaInfo): void {}
	dispose(): void {}
}
