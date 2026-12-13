#!/usr/bin/env node
// Mirror the canonical skill (.agents/skills/verify-oa) into the Claude Code copy (.claude/skills/verify-oa).
// Usage (from anywhere):
//   node .agents/skills/verify-oa/scripts/sync-claude-copy.mjs          mirror: copy every file, delete extras in the copy
//   node .agents/skills/verify-oa/scripts/sync-claude-copy.mjs --check  compare sha256 per file and check both SKILL.md
//                                                                       frontmatters; print MATCH (exit 0) or the problems (exit 1)
// Exit 2: refused (a symlink or junction on the way, a path that resolves outside the repo, or a bad source frontmatter).
// Every guard runs before the first write or delete. Zero dependencies; works on Windows, macOS and Linux.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.resolve(SOURCE, "..", "..", "..");
const TARGET = path.join(REPO, ".claude", "skills", "verify-oa");

const rel = (p) => path.relative(REPO, p).split(path.sep).join("/") || ".";
const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

function fail(msg) {
  console.error(`sync-claude-copy: ${msg}`);
  process.exit(2);
}

/**
 * Walk from the repo root down to `dir`, one component at a time, with lstat: refuse any symlink or junction, and
 * require each existing component's real path to sit at the same place under the repo's real path.
 */
function guardPath(dir, label) {
  const realRepo = fs.realpathSync.native(REPO);
  const parts = path.relative(REPO, dir).split(path.sep).filter(Boolean);
  if (parts[0] === ".." || path.isAbsolute(path.relative(REPO, dir))) fail(`${label} ${dir} is outside the repo ${REPO}`);
  let cur = REPO;
  for (const part of parts) {
    cur = path.join(cur, part);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (e) {
      if (e.code === "ENOENT") return; // the rest does not exist yet; mkdir will create real directories
      throw e;
    }
    if (st.isSymbolicLink()) fail(`${rel(cur)} is a symlink or junction; refusing to read or write the ${label} through it`);
    if (!st.isDirectory()) fail(`${rel(cur)} exists but is not a directory (a git symlink checked out as a text file?); delete it and re-run without --check`);
    const real = fs.realpathSync.native(cur);
    const expected = path.join(realRepo, path.relative(REPO, cur));
    if (!same(real, expected)) fail(`${rel(cur)} resolves to ${real}, not to its place in the repo (${expected}); refusing`);
  }
}

/** Map of "a/b.md" → absolute path for every regular file under dir. Symlinks are refused: both trees must be plain files. */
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

/**
 * Frontmatter every harness can parse: the file starts with "---", has `name: verify-oa`, and `description:` is one
 * double-quoted scalar on a single line (plain scalars break on ": " and Devin then skips the skill).
 */
export function frontmatterProblems(file) {
  if (!fs.existsSync(file)) return ["SKILL.md is missing"];
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  const problems = [];
  if (lines[0] !== "---") problems.push('does not start with "---"');
  const end = lines.indexOf("---", 1);
  if (end < 0) return [...problems, 'frontmatter is not closed by "---"'];
  const fm = lines.slice(1, end);
  if (!fm.includes("name: verify-oa")) problems.push('no "name: verify-oa" line');
  const d = fm.findIndex((l) => /^description\s*:/.test(l));
  if (d < 0) problems.push("no description");
  else {
    if (!/^description: "(?:[^"\\\u0000-\u001f]|\\["\\/bfnrtu])*"$/.test(fm[d])) problems.push("description is not a single-line double-quoted scalar");
    if (d + 1 < fm.length && /^\s/.test(fm[d + 1])) problems.push("description continues on the next line");
  }
  for (const l of fm) if (l.trim() && !/^[A-Za-z_][\w-]*:( |$)/.test(l) && !/^\s/.test(l)) problems.push(`not a "key: value" line: ${JSON.stringify(l)}`);
  return problems;
}

function removeEmptyDirs(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory()) removeEmptyDirs(path.join(dir, ent.name));
  }
  if (dir !== TARGET && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
}

// ── guards: all of them run before anything is written or deleted ──
if (rel(SOURCE) !== ".agents/skills/verify-oa") fail(`expected to live in .agents/skills/verify-oa/scripts, found ${SOURCE}`);
guardPath(SOURCE, "source");
guardPath(TARGET, "copy");

const check = process.argv.includes("--check");
const { src, missing, extra, changed } = diff();
const fmSource = frontmatterProblems(path.join(SOURCE, "SKILL.md"));

if (check) {
  const fmCopy = frontmatterProblems(path.join(TARGET, "SKILL.md"));
  const clean = !missing.length && !extra.length && !changed.length && !fmSource.length && !fmCopy.length;
  if (clean) {
    console.log(`MATCH ${src.size} files: ${rel(TARGET)} == ${rel(SOURCE)}; frontmatter ok in both`);
    process.exit(0);
  }
  for (const k of missing) console.log(`missing in copy: ${k}`);
  for (const k of extra) console.log(`extra in copy:   ${k}`);
  for (const k of changed) console.log(`content differs: ${k}`);
  for (const p of fmSource) console.log(`frontmatter ${rel(SOURCE)}/SKILL.md: ${p}`);
  for (const p of fmCopy) console.log(`frontmatter ${rel(TARGET)}/SKILL.md: ${p}`);
  console.log(
    `DRIFT: ${missing.length} missing, ${extra.length} extra, ${changed.length} differ, ${fmSource.length + fmCopy.length} frontmatter problem(s). Edit only ${rel(SOURCE)}, then run: node ${rel(SOURCE)}/scripts/sync-claude-copy.mjs`,
  );
  process.exit(1);
}

if (fmSource.length) fail(`${rel(SOURCE)}/SKILL.md frontmatter: ${fmSource.join("; ")}. Fix the source; nothing was copied`);
fs.mkdirSync(TARGET, { recursive: true });
guardPath(TARGET, "copy"); // the directories mkdir just created are real ones under the repo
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
