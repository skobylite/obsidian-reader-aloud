import tsparser from "@typescript-eslint/parser";
import { defineConfig } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";
import { DEFAULT_ACRONYMS } from "eslint-plugin-obsidianmd/dist/lib/rules/ui/acronyms.js";
import { DEFAULT_BRANDS } from "eslint-plugin-obsidianmd/dist/lib/rules/ui/brands.js";

export default defineConfig([
	// `scripts/` holds build tooling that runs under Node, not plugin code that
	// ships to users — console output there is the point, so the Obsidian plugin
	// rules (no-console chief among them) don't apply. Same reasoning as
	// esbuild.config.mjs above it.
	// shims/ replaces third-party modules at build time, so it's CommonJS written
	// against their APIs rather than plugin source the Obsidian rules apply to.
	{ ignores: ["main.js", "node_modules/**", "esbuild.config.mjs", "scripts/**", "fonts/**", "shims/**", "initials/**", ".test-out/**"] },
	...obsidianmd.configs.recommended,
	{
		files: ["**/*.ts"],
		languageOptions: {
			parser: tsparser,
			parserOptions: { project: "./tsconfig.json" },
		},
		rules: {
			// Each list replaces the rule's built-in one rather than extending it,
			// so the defaults must be spread back in.
			"obsidianmd/ui/sentence-case": ["warn", {
				brands: [...DEFAULT_BRANDS, "Third Mind Reader", "Reader Aloud", "LM Studio", "Ollama", "OpenRouter", "Apple Books", "Kokoro", "Kokoro-FastAPI"],
				acronyms: [...DEFAULT_ACRONYMS, "3C", "TTS", "MP3", "WAV", "PCM"],
				ignoreWords: ["EPUBs", "PDFs"],
				// Literal model IDs contain brand names the rule would capitalise.
				ignoreRegex: ["claude-haiku-4-5-20251001"],
			}],
		},
	},
	// reader-aloud: unit tests run under Node (node:test), not inside Obsidian.
	{
		files: ["tests/**/*.ts"],
		rules: {
			"obsidianmd/no-nodejs-modules": "off",
			"import/no-nodejs-modules": "off",
			// node:test's test() and describe() return promises that the runner collects.
			"@typescript-eslint/no-floating-promises": "off",
			// There is no `window` under Node.
			"obsidianmd/no-global-this": "off",
		},
	},
]);
