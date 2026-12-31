// reader-aloud: the "Read aloud" settings page.

import type { App } from "obsidian";
import type { DeviceStore, EngineEnv, ReadAloudSettings } from "./types";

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

/** Draw the whole page into `el`. Re-draws itself when the voice source or server preset changes. */
export function renderReadAloudSettings(_el: HTMLElement, _host: ReadAloudSettingsHost): void {}
