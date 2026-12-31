// reader-aloud: system voice ranking and stored-voice matching. Pure: no DOM, no runtime obsidian.

import type { PlatformInfo, SystemVoiceRef } from "./types";

export interface SystemVoiceInfo {
	name: string;
	lang: string;
	uri: string;
	local: boolean;
	isDefault: boolean;
}

export function toVoiceInfo(v: SpeechSynthesisVoice): SystemVoiceInfo {
	return {
		name: v.name,
		lang: v.lang,
		uri: v.voiceURI,
		local: v.localService,
		isDefault: v.default,
	};
}

// macOS novelty, legacy and Eloquence voices (SPE-4). They read books badly.
const DENIED = [
	"albert", "bad news", "bahh", "bells", "boing", "bubbles", "cellos", "good news", "jester",
	"organ", "superstar", "trinoids", "whisper", "wobble", "zarvox",
	"fred", "junior", "kathy", "ralph",
	"eddy", "flo", "grandma", "grandpa", "reed", "rocko", "sandy", "shelley",
];

/** Chromium appends " (Language (Region))" to macOS names that occur twice. */
function baseName(name: string): string {
	const trimmed = name.trim();
	const at = trimmed.indexOf(" (");
	if (at > 0 && trimmed.charAt(trimmed.length - 1) === ")") return trimmed.slice(0, at);
	return trimmed;
}

export function isNoveltyVoice(name: string): boolean {
	return DENIED.indexOf(baseName(name).toLowerCase()) >= 0;
}

/** Android reports "en_US"; compare tags in one form. */
function normTag(tag: string): string {
	return tag.trim().replace(/_/g, "-").toLowerCase();
}

/** ISO 639-2 codes (B and T forms) that have a two-letter code. Older EPUB 2 files use them. */
const THREE_TO_TWO: Record<string, string> = {
	eng: "en", fre: "fr", fra: "fr", ger: "de", deu: "de", spa: "es", ita: "it", por: "pt", rus: "ru",
	jpn: "ja", chi: "zh", zho: "zh", dut: "nl", nld: "nl", ara: "ar", kor: "ko", pol: "pl", swe: "sv",
	tur: "tr", dan: "da", nor: "no", nob: "nb", nno: "nn", fin: "fi", gre: "el", ell: "el", heb: "he",
	hin: "hi", hun: "hu", cze: "cs", ces: "cs", slo: "sk", slk: "sk", rum: "ro", ron: "ro", ukr: "uk",
	bul: "bg", hrv: "hr", srp: "sr", cat: "ca", wel: "cy", cym: "cy", gle: "ga", ice: "is", isl: "is",
	ind: "id", may: "ms", msa: "ms", tha: "th", vie: "vi", per: "fa", fas: "fa", lat: "la", baq: "eu",
	eus: "eu", glg: "gl", est: "et", lav: "lv", lit: "lt", slv: "sl", afr: "af",
};

/** The primary language subtag, with a three-letter code mapped to its two-letter form ("eng" is "en"). */
export function primaryLanguage(tag: string): string {
	const t = normTag(tag);
	const at = t.indexOf("-");
	const p = at < 0 ? t : t.slice(0, at);
	return THREE_TO_TWO[p] ?? p;
}

// Private copy of text.primaryLang so this module has no runtime dependency.
function primary(tag: string): string {
	return primaryLanguage(tag);
}

function sameLang(a: string, b: string): boolean {
	return normTag(a) === normTag(b);
}

function samePrimary(a: string, b: string): boolean {
	const pa = primary(a);
	return pa !== "" && pa === primary(b);
}

/** Voices for this language, best first. Voices of other languages are left out. */
export function rankSystemVoices(voices: readonly SystemVoiceInfo[], lang: string, platform: PlatformInfo): SystemVoiceInfo[] {
	// Every voice says isDefault on iOS, so it carries no signal there.
	const useDefault = platform.os !== "ios";
	const scored: { v: SystemVoiceInfo; score: number; i: number }[] = [];
	voices.forEach((v, i) => {
		if (!samePrimary(v.lang, lang)) return;
		let score = sameLang(v.lang, lang) ? 2 : 1;
		if (useDefault && v.isDefault) score = 4;
		// Below every normal voice, even when it is the platform default.
		if (isNoveltyVoice(v.name)) score -= 5;
		scored.push({ v, score, i });
	});
	scored.sort((a, b) => (b.score - a.score) || (a.i - b.i));
	return scored.map((s) => s.v);
}

export function findStoredVoice(voices: readonly SystemVoiceInfo[], ref: SystemVoiceRef): SystemVoiceInfo | null {
	if (ref.uri) {
		for (const v of voices) if (v.uri === ref.uri) return v;
	}
	for (const v of voices) if (v.name === ref.name && sameLang(v.lang, ref.lang)) return v;
	// The duplicate-name suffix comes and goes with other installed voices and the system language.
	const base = baseName(ref.name);
	for (const v of voices) if (baseName(v.name) === base && samePrimary(v.lang, ref.lang)) return v;
	return null;
}

/** The voice that reads this language now. May be a voice of another language when none matches;
 *  null means "leave the voice unset" (the platform default). */
export function chooseSystemVoice(voices: readonly SystemVoiceInfo[], lang: string,
	stored: Record<string, SystemVoiceRef>, platform: PlatformInfo): SystemVoiceInfo | null {
	if (!voices.length) return null;
	const own = stored[primary(lang)];
	if (own) {
		const v = findStoredVoice(voices, own);
		if (v) return v;
	}
	const any = stored["*"];
	const fallback = any ? findStoredVoice(voices, any) : null;
	if (fallback && samePrimary(fallback.lang, lang)) return fallback;
	const ranked = rankSystemVoices(voices, lang, platform);
	if (ranked.length) return ranked[0];
	if (fallback) return fallback;
	if (platform.os !== "ios") {
		for (const v of voices) if (v.isDefault) return v;
	}
	return null;
}
