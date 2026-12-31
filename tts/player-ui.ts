// reader-aloud: placeholder for the Listen toggle and the player pill.
// It keeps the controller's contract stable until the real interface replaces it.

import type { App, Component } from "obsidian";
import type { PlayerActions, PlayerState } from "./types";

export class PlayerUi {
	constructor(readonly actions: PlayerActions, readonly app: App) {}

	/** Called from ReaderView.renderShell(): the old DOM is gone, build again inside `root`. */
	mount(_root: HTMLElement, _shell: Component): void {}

	update(_state: PlayerState): void {}
}

/** A small modal with a speed slider (0.05 steps). `onChange` runs while the slider moves. */
export function openSpeedModal(_app: App, _rate: number, _range: { min: number; max: number }, _onChange: (rate: number) => void): void {}
