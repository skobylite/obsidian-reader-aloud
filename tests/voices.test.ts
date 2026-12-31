import assert from "node:assert/strict";
import { test } from "node:test";
import type { PlatformInfo } from "../tts/types";
import { chooseSystemVoice, findStoredVoice, isNoveltyVoice, rankSystemVoices, toVoiceInfo, type SystemVoiceInfo } from "../tts/voices";

const MAC: PlatformInfo = { os: "mac", mobile: false, phone: false };
const IOS: PlatformInfo = { os: "ios", mobile: true, phone: true };

function v(name: string, lang: string, isDefault = false, uri = name): SystemVoiceInfo {
	return { name, lang, uri, local: true, isDefault };
}

// Chromium order on macOS: default first, then by name.
const MAC_VOICES: SystemVoiceInfo[] = [
	v("Daniel (English (UK))", "en-GB", true),
	v("Albert", "en-US"),
	v("Amélie", "fr-CA"),
	v("Bad News", "en-US"),
	v("Daniel (English (UK))", "en-GB"),
	v("Eddy (English (United Kingdom))", "en-GB"),
	v("Eddy (English (United States))", "en-US"),
	v("Karen", "en-AU"),
	v("Samantha (English (US))", "en-US"),
	v("Samantha (English (US))", "en-US"),
	v("Thomas", "fr-FR"),
	v("Zarvox", "en-US"),
];

test("deny list covers novelty, legacy and Eloquence voices, with or without the suffix", () => {
	for (const name of ["Albert", "Bad News", "Zarvox", "Fred", "Kathy", "Eddy (English (United Kingdom))", "Grandma (French (France))", "Shelley"]) {
		assert.equal(isNoveltyVoice(name), true, name);
	}
	for (const name of ["Daniel (English (UK))", "Samantha", "Karen", "Voice 1", "Microsoft David - English (United States)"]) {
		assert.equal(isNoveltyVoice(name), false, name);
	}
});

test("toVoiceInfo copies the fields", () => {
	const raw = { name: "Daniel", lang: "en-GB", voiceURI: "Daniel", localService: true, default: true } as SpeechSynthesisVoice;
	assert.deepEqual(toVoiceInfo(raw), { name: "Daniel", lang: "en-GB", uri: "Daniel", local: true, isDefault: true });
});

test("ranking: exact region first, then other regions, novelty voices last, other languages left out", () => {
	const ranked = rankSystemVoices(MAC_VOICES.filter((x) => !x.isDefault), "en-US", MAC).map((x) => `${x.name}|${x.lang}`);
	assert.deepEqual(ranked, [
		"Samantha (English (US))|en-US",
		"Samantha (English (US))|en-US",
		"Daniel (English (UK))|en-GB",
		"Karen|en-AU",
		"Albert|en-US",
		"Bad News|en-US",
		"Eddy (English (United States))|en-US",
		"Zarvox|en-US",
		"Eddy (English (United Kingdom))|en-GB",
	]);
});

test("desktop: the platform default wins when its language matches", () => {
	assert.equal(rankSystemVoices(MAC_VOICES, "en-US", MAC)[0], MAC_VOICES[0]);
	assert.equal(chooseSystemVoice(MAC_VOICES, "en-US", {}, MAC), MAC_VOICES[0]);
	// Not for French.
	assert.equal(chooseSystemVoice(MAC_VOICES, "fr-FR", {}, MAC)?.name, "Thomas");
	assert.equal(chooseSystemVoice(MAC_VOICES, "fr", {}, MAC)?.name, "Amélie");
});

test("iOS ignores isDefault (every voice claims it)", () => {
	const ios = [v("Albert", "en-US", true, "com.apple.speech.synthesis.voice.Albert"),
		v("Daniel", "en-GB", true, "com.apple.voice.compact.en-GB.Daniel"),
		v("Samantha", "en-US", true, "com.apple.voice.compact.en-US.Samantha")];
	assert.equal(chooseSystemVoice(ios, "en-US", {}, IOS)?.name, "Samantha");
	assert.equal(chooseSystemVoice(ios, "en-GB", {}, IOS)?.name, "Daniel");
	// No voice for the language and no stored fallback: leave the platform default.
	assert.equal(chooseSystemVoice(ios, "de-DE", {}, IOS), null);
});

test("only novelty voices left: they are still used", () => {
	const voices = [v("Albert", "en-US"), v("Zarvox", "en-US")];
	assert.equal(chooseSystemVoice(voices, "en-US", {}, MAC)?.name, "Albert");
});

test("stored voice: exact name and language", () => {
	const ref = { name: "Daniel (English (UK))", lang: "en-GB" };
	assert.equal(findStoredVoice(MAC_VOICES, ref), MAC_VOICES[0]);
	assert.equal(findStoredVoice(MAC_VOICES, { name: "Daniel (English (UK))", lang: "en-US" })?.lang, "en-GB"); // base-name fallback, same primary
	assert.equal(findStoredVoice(MAC_VOICES, { name: "Daniel", lang: "fr-FR" }), null);
	assert.equal(findStoredVoice(MAC_VOICES, { name: "Moira", lang: "en-IE" }), null);
});

test("stored voice: the duplicate-name suffix may come and go", () => {
	// Stored before a second Daniel was installed; now Chromium adds a suffix.
	assert.equal(findStoredVoice(MAC_VOICES, { name: "Daniel", lang: "en-GB" }), MAC_VOICES[0]);
	// Stored with the suffix; now the duplicate is gone.
	const plain = [v("Daniel", "en-GB"), v("Samantha", "en-US")];
	assert.equal(findStoredVoice(plain, { name: "Samantha (English (US))", lang: "en-US" }), plain[1]);
});

test("stored voice: uri first (iOS)", () => {
	const ios = [v("Daniel", "en-GB", true, "com.apple.voice.compact.en-GB.Daniel"),
		v("Daniel", "en-GB", true, "com.apple.voice.enhanced.en-GB.Daniel")];
	assert.equal(findStoredVoice(ios, { name: "Daniel", lang: "en-GB", uri: "com.apple.voice.enhanced.en-GB.Daniel" }), ios[1]);
	assert.equal(findStoredVoice(ios, { name: "Daniel", lang: "en-GB", uri: "gone" }), ios[0]);
});

test("Android-style tags with underscores match", () => {
	const voices = [v("English UK", "en_GB"), v("English US", "en_US")];
	assert.equal(chooseSystemVoice(voices, "en-US", {}, { os: "android", mobile: true, phone: true })?.name, "English US");
	assert.equal(findStoredVoice(voices, { name: "English UK", lang: "en-GB" }), voices[0]);
});

test("choice order: stored for the language, then stored '*', then the ranking", () => {
	const karen = { name: "Karen", lang: "en-AU" };
	const thomas = { name: "Thomas", lang: "fr-FR" };
	assert.equal(chooseSystemVoice(MAC_VOICES, "en-GB", { en: karen }, MAC)?.name, "Karen");
	assert.equal(chooseSystemVoice(MAC_VOICES, "en-GB", { "*": karen }, MAC)?.name, "Karen");
	// "*" of another language does not beat a voice of the book's language.
	assert.equal(chooseSystemVoice(MAC_VOICES, "en-GB", { "*": thomas }, MAC), MAC_VOICES[0]);
	// A stored voice that is gone falls through.
	assert.equal(chooseSystemVoice(MAC_VOICES, "fr-FR", { fr: { name: "Audrey", lang: "fr-FR" } }, MAC)?.name, "Thomas");
	// No voice for the language: stored "*", else the desktop default.
	assert.equal(chooseSystemVoice(MAC_VOICES, "de-DE", { "*": thomas }, MAC)?.name, "Thomas");
	assert.equal(chooseSystemVoice(MAC_VOICES, "de-DE", {}, MAC), MAC_VOICES[0]);
	assert.equal(chooseSystemVoice([], "en-GB", { en: karen }, MAC), null);
});

test("desktop: a deny-listed default voice ranks below every normal voice", () => {
	const voices = [v("Eddy (English (United States))", "en-US", true), v("Samantha", "en-US")];
	assert.equal(rankSystemVoices(voices, "en-US", MAC)[0].name, "Samantha");
	assert.equal(chooseSystemVoice(voices, "en-US", {}, MAC)?.name, "Samantha");
	// Still used when nothing else exists.
	assert.equal(chooseSystemVoice([voices[0]], "en-US", {}, MAC)?.name, "Eddy (English (United States))");
});

test("TXT-7: three-letter language codes (eng, fre, ger) match voices and store under the two-letter key", () => {
	assert.equal(rankSystemVoices(MAC_VOICES, "eng", MAC)[0].lang.slice(0, 2), "en");
	assert.equal(rankSystemVoices(MAC_VOICES, "fre", MAC)[0].name, "Amélie");
	const stored = { en: { name: "Karen", lang: "en-AU", uri: "Karen" } };
	assert.equal(chooseSystemVoice(MAC_VOICES, "eng", stored, MAC)?.name, "Karen");
	assert.equal(chooseSystemVoice([v("Anna", "de-DE")], "ger", {}, IOS)?.name, "Anna");
});
