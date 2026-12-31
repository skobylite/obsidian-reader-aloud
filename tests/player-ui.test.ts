import assert from "node:assert/strict";
import { test } from "node:test";
import { sleepTitle } from "../tts/player-ui";
import { onThisPage } from "../tts/settings-page";

test("the sleep timer item says how many minutes are left", () => {
	assert.equal(sleepTitle({ kind: "minutes", minutes: 15 }), "Sleep timer: 15 minutes left");
	assert.equal(sleepTitle({ kind: "minutes", minutes: 1 }), "Sleep timer: 1 minute left");
	assert.equal(sleepTitle({ kind: "chapter" }), "Sleep timer: end of chapter");
	assert.equal(sleepTitle({ kind: "off" }), "Sleep timer…");
});

test("on the settings page a sample error points up, not to the page it is on", () => {
	assert.equal(onThisPage("OpenRouter did not accept this API key. Check the key in Read aloud settings."),
		"OpenRouter did not accept this API key. Check the key above.");
	assert.equal(onThisPage("Add an OpenRouter API key in Read aloud settings."), "Add an OpenRouter API key above.");
	assert.equal(onThisPage("The speech server had a problem."), "The speech server had a problem.");
});
