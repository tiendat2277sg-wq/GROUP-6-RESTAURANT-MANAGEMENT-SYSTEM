#!/usr/bin/env node
/**
 * Lists frontend source files that are NOT reachable from the app entry point.
 * Read-only: it never deletes anything. Review the list, then move candidates to
 * _to_delete/ and run `npm run build` + click through the app before deleting.
 *
 * Usage (from phurai-ui/):  node scripts/find-unused-frontend.mjs [--src frontend/src] [--entry main.jsx]
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const SRC = path.resolve(opt("--src", "frontend/src"));
const ENTRY = path.join(SRC, opt("--entry", "main.jsx"));
const EXTS = [".js", ".jsx", ".mjs", ".ts", ".tsx", ".json", ".css"];
const CODE = /\.(jsx?|mjs|tsx?)$/;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

function resolveImport(from, spec) {
  let base;
  if (spec.startsWith("@/")) base = path.join(SRC, spec.slice(2));
  else if (spec.startsWith(".")) base = path.resolve(path.dirname(from), spec);
  else return null; // bare package
  const tries = [base, ...EXTS.map((x) => base + x), ...EXTS.map((x) => path.join(base, "index" + x))];
  return tries.find((p) => fs.existsSync(p) && fs.statSync(p).isFile()) || null;
}

const IMPORT_RE = /(?:import|export)\s+(?:[^'"()]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|import\.meta\.glob\(\s*["']([^"']+)["']/g;

export function reachable(entry) {
  const seen = new Set();
  const stack = [entry];
  while (stack.length) {
    const file = stack.pop();
    if (!file || seen.has(file)) continue;
    seen.add(file);
    if (!CODE.test(file) && !file.endsWith(".css")) continue;
    const text = fs.readFileSync(file, "utf8");
    // CSS @import
    if (file.endsWith(".css")) {
      for (const m of text.matchAll(/@import\s+(?:url\()?["']([^"']+)["']/g)) stack.push(resolveImport(file, m[1]));
      continue;
    }
    for (const m of text.matchAll(IMPORT_RE)) {
      const spec = m[1] || m[2];
      if (spec) stack.push(resolveImport(file, spec));
    }
  }
  return seen;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  if (!fs.existsSync(ENTRY)) { console.error(`Entry not found: ${ENTRY}`); process.exit(1); }
  const live = reachable(ENTRY);
  const all = walk(SRC).filter((f) => CODE.test(f) && !/(\.test\.|__tests__|test_)/.test(f));
  const dead = all.filter((f) => !live.has(f)).sort();
  const kb = (f) => (fs.statSync(f).size / 1024).toFixed(1);
  console.log(`Reachable from ${path.relative(SRC, ENTRY)}: ${all.length - dead.length}/${all.length} source files\n`);
  console.log(`Possibly unused (${dead.length}) — verify before removing (dynamic string imports are not detected):`);
  for (const f of dead) console.log(`  ${path.relative(SRC, f).replaceAll("\\", "/")}  (${kb(f)} KB)`);
}
