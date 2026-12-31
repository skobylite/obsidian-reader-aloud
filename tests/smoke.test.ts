import assert from "node:assert/strict";
import { test } from "node:test";
import { Platform } from "obsidian";
import { DEFAULT_DEVICE, DEFAULT_READ_ALOUD, RATE_MAX, RATE_MIN } from "../tts/types";

test("the obsidian stand-in loads under Node", () => {
	assert.equal(Platform.isDesktopApp, true);
});

test("defaults are inside their limits", () => {
	assert.ok(DEFAULT_DEVICE.rate >= RATE_MIN && DEFAULT_DEVICE.rate <= RATE_MAX);
	assert.ok(DEFAULT_READ_ALOUD.skipSeconds > 0);
});
