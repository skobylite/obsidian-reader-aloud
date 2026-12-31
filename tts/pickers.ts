// reader-aloud: voice picker, OpenRouter model picker and the "set up a voice" modal.

import type { EngineEnv, SetupReason } from "./types";

/** Choose a voice of the current voice source for this language. `onChanged` runs after a choice is stored. */
export function openVoicePicker(_env: EngineEnv, _lang: string, _onChanged: () => void): void {}

/** Choose the OpenRouter model. `onChanged` runs after a choice is stored. */
export function openModelPicker(_env: EngineEnv, _onChanged: () => void): void {}

export function openSetupModal(
	_env: EngineEnv,
	_problem: { reason: SetupReason; message: string },
	_actions: { openSettings(): void; useSystemVoices(): void },
): void {}
