// reader-aloud: placeholder for the Listen toggle and the player pill.
// It keeps the controller's contract stable until the real interface replaces it.

import type { Component } from "obsidian";
import type { PlayerActions, PlayerState } from "./types";

export class PlayerUi {
	constructor(readonly actions: PlayerActions) {}

	/** Called from ReaderView.renderShell(): the old DOM is gone, build again inside `root`. */
	mount(_root: HTMLElement, _shell: Component): void {}

	update(_state: PlayerState): void {}
}
