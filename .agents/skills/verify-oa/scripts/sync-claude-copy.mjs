#!/usr/bin/env node
// Mirror the canonical skill (.agents/skills/verify-oa) into the Claude Code copy (.claude/skills/verify-oa).
// Usage (from anywhere):
//   node .agents/skills/verify-oa/scripts/sync-claude-copy.mjs          mirror: copy every file, delete extras in the copy
//   node .agents/skills/verify-oa/scripts/sync-claude-copy.mjs --check  compare sha256 per file; print MATCH (exit 0) or the differences (exit 1)
// Zero dependencies; works on Windows, macOS and Linux.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.resolve(SOURCE, "..", "..", "..");
const TARGET = path.join(REPO, ".claude", "skills", "verify-oa");

const rel = (p) => path.relative(REPO, p).split(path.sep).join("/");

function fail(msg) {
  console.error(`sync-claude-copy: ${msg}`);
  process.exit(2);
}

/** Map of "a/b.md" → absolute path for every regular file under dir. Symlinks are refused: the copy must be real files. */
function listFiles(dir) {
  const out = new Map();
  if (!fs.existsSync(dir)) return out;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, ent.name);
      if (ent.isSymbolicLink()) fail(`${rel(abs)} is a symlink; both trees must hold plain files`);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile()) out.set(path.relative(dir, abs).split(path.sep).join("/"), abs);
      else fail(`${rel(abs)} is not a regular file`);
    }
  };
  walk(dir);
  return out;
}

const sha256 = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function diff() {
  const src = listFiles(SOURCE);
  const dst = listFiles(TARGET);
  const missing = [...src.keys()].filter((k) => !dst.has(k)).sort();
  const extra = [...dst.keys()].filter((k) => !src.has(k)).sort();
  const changed = [...src.keys()].filter((k) => dst.has(k) && sha256(src.get(k)) !== sha256(dst.get(k))).sort();
  return { src, dst, missing, extra, changed };
}

function removeEmptyDirs(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory()) removeEmptyDirs(path.join(dir, ent.name));
  }
  if (dir !== TARGET && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
}

// Guard: only ever run from the canonical location, and only ever write inside .claude/skills/verify-oa.
if (rel(SOURCE) !== ".agents/skills/verify-oa") fail(`expected to live in .agents/skills/verify-oa/scripts, found ${SOURCE}`);
if (fs.existsSync(TARGET) && !fs.lstatSync(TARGET).isDirectory()) {
  fail(`${rel(TARGET)} exists but is not a directory (a git symlink checked out as a text file?); delete it and re-run without --check`);
}

const check = process.argv.includes("--check");
const { src, missing, extra, changed } = diff();

if (check) {
  if (!missing.length && !extra.length && !changed.length) {
    console.log(`MATCH ${src.size} files: ${rel(TARGET)} == ${rel(SOURCE)}`);
    process.exit(0);
  }
  for (const k of missing) console.log(`missing in copy: ${k}`);
  for (const k of extra) console.log(`extra in copy:   ${k}`);
  for (const k of changed) console.log(`content differs: ${k}`);
  console.log(`DRIFT: ${missing.length} missing, ${extra.length} extra, ${changed.length} differ. Edit only ${rel(SOURCE)}, then run: node ${rel(SOURCE)}/scripts/sync-claude-copy.mjs`);
  process.exit(1);
}

fs.mkdirSync(TARGET, { recursive: true });
for (const k of extra) fs.rmSync(path.join(TARGET, ...k.split("/")));
for (const k of [...missing, ...changed]) {
  const to = path.join(TARGET, ...k.split("/"));
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(src.get(k), to);
}
removeEmptyDirs(TARGET);
const after = diff();
if (after.missing.length || after.extra.length || after.changed.length) fail("copy still differs after sync");
console.log(`synced ${src.size} files into ${rel(TARGET)} (${missing.length} added, ${changed.length} updated, ${extra.length} removed)`);
