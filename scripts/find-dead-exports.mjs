// Lists exported names that appear only once in the whole code base (so nothing uses them), and source files that
// nothing imports. No dependencies: run it from the repo root with `node scripts/find-dead-exports.mjs`.
// It is a pointer, not a verdict: public types and scripts you run by hand show up too, so check before deleting.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, basename, extname } from "node:path";

const SKIP_DIRS = new Set(["node_modules", ".venv", "dist", ".next", ".turbo"]);
const files = [];
function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(join(dir, e.name));
    } else if (/\.(ts|tsx|mjs|js)$/.test(e.name) && !e.name.endsWith(".d.ts")) files.push(join(dir, e.name));
  }
}
walk("apps");
walk("packages");

const text = new Map(files.map((f) => [f, readFileSync(f, "utf8")]));
const all = [...text.values()].join("\n");
const SPECIAL = /(page|layout|route|loading|error|middleware)\.tsx?$|next\.config|\.test\./;

console.log("Exported names used nowhere else:");
for (const [f, t] of text) {
  if (SPECIAL.test(f)) continue;
  for (const m of t.matchAll(/^export\s+(?:async\s+)?(?:const|function|class|type|interface|enum)\s+([A-Za-z0-9_]+)/gm)) {
    const uses = all.match(new RegExp(`\\b${m[1]}\\b`, "g"))?.length ?? 0;
    if (uses <= 1) console.log("  ", relative(".", f), m[1]);
  }
}

console.log("\nFiles nothing imports:");
for (const f of files) {
  const rel = relative(".", f);
  if (SPECIAL.test(rel) || /index\.ts$|server\.ts$|worker|tsconfig|eslint|postcss|tailwind|vitest/.test(rel)) continue;
  const stem = basename(f, extname(f)).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pat = new RegExp(`(?:from\\s+|import\\()["'][^"']*/${stem}(?:\\.js)?["']`);
  if (![...text].some(([g, t]) => g !== f && pat.test(t))) console.log("  ", rel);
}
