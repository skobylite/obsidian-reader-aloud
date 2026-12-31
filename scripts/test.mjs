// reader-aloud: bundles tests/*.test.ts with esbuild, then runs them with node:test.
// Usage: node scripts/test.mjs [tests/name.test.ts ...]
// The `obsidian` package has no runtime under Node, so it is aliased to the small
// stand-in in tests/stubs/obsidian.ts.
import esbuild from "esbuild";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const testsDir = join(root, "tests");
const outDir = join(root, ".test-out");

const wanted = process.argv.slice(2).map((p) => basename(p));
const all = existsSync(testsDir) ? readdirSync(testsDir).filter((f) => f.endsWith(".test.ts")).sort() : [];
const files = wanted.length ? all.filter((f) => wanted.includes(f)) : all;

if (wanted.length && files.length !== wanted.length) {
  const missing = wanted.filter((f) => !all.includes(f));
  console.error(`No such test file: ${missing.join(", ")}`);
  process.exit(1);
}
if (!files.length) {
  console.log("No tests found in tests/*.test.ts");
  process.exit(0);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: files.map((f) => join(testsDir, f)),
  outdir: outDir,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  sourcemap: "inline",
  alias: { obsidian: join(testsDir, "stubs", "obsidian.ts") },
  external: ["electron"],
  logLevel: "warning",
});

const outputs = files.map((f) => join(outDir, f.replace(/\.ts$/, ".mjs")));
const run = spawnSync(process.execPath, ["--test", ...outputs], { stdio: "inherit" });
process.exit(run.status ?? 1);
