// reader-aloud: checks on main.ts hooks that the unit tests cannot load (main.ts needs a real Obsidian).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");

function body(signature: string): string {
	const at = main.indexOf(signature);
	assert.ok(at >= 0, `${signature} is in main.ts`);
	return main.slice(at, main.indexOf("\n\t}\n", at));
}

test("RS-2: after onload stops for Third Mind Reader, onunload returns before touching the page", () => {
	const load = body("\tasync onload(): Promise<void> {");
	const notice = load.indexOf("Turn off Third Mind Reader");
	assert.ok(notice >= 0);
	const afterNotice = load.slice(notice, load.indexOf("return;", notice));
	assert.match(afterNotice, /this\.blockedByUpstream = true;/);
	const unload = body("\tonunload(): void {");
	const guard = unload.indexOf("if (this.blockedByUpstream) return;");
	assert.ok(guard >= 0, "onunload has the guard");
	assert.ok(guard < unload.indexOf("removeClass"), "the guard comes before the body class is removed");
	assert.ok(guard < unload.indexOf("disposeReadAloud"), "and before the module disposals");
});

test("RS-1: the voice position is only stored for the book that is open", () => {
	const record = body("\tprivate recordVoicePosition(");
	assert.match(record, /path !== this\.currentFile\?\.path/);
});
