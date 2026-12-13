// Shared checkout files that `next dev` typegen rewrites (tsconfig.json, next-env.d.ts), and the directories an instance creates.
//
// Every slot of one checkout shares one registry, <registryDir>/repo-files.json:
//   pristine  the files before any verify slot started (null = file absent)
//   expected  the files exactly as our typegen left them, recorded after each launch is ready
//   foreign   files someone else changed; never restored
//   slots     the slots that still run
// The lock <registryDir>/repo-files.lock is held from the snapshot until typegen is recorded, and during restore, so two
// launches never interleave typegen. Cleanup restores a file only when it is byte-for-byte what our typegen wrote and the
// last slot is leaving; any other content is the user's and stays, with a warning.
import fs from "node:fs";
import path from "node:path";
import { sleep } from "./proc.mjs";
import { acquireLock, releaseLock } from "./lock.mjs";

export const REPO_FILES = ["tsconfig.json", "next-env.d.ts"];
const VERIFY_DIST = /\.next-verify-slot\d+/;
const MARKER = ".verify-owner.json";

const lockFile = (registryDir) => path.join(registryDir, "repo-files.lock");
const regFile = (registryDir) => path.join(registryDir, "repo-files.json");
const readFile = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null);

function readReg(registryDir) {
  const f = regFile(registryDir);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
}

function writeAtomic(p, content) {
  const tmp = `${p}.verify-tmp-${process.pid}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, p);
}

function writeReg(registryDir, reg) {
  fs.mkdirSync(registryDir, { recursive: true });
  writeAtomic(regFile(registryDir), JSON.stringify(reg, null, 2));
}

/** Does `now` differ from `before` only by what verify-slot typegen writes? */
export function onlyTypegenChanges(file, before, now) {
  if (now === before) return true;
  if (now === null) return false;
  if (file === "tsconfig.json") {
    let a, b;
    try {
      a = JSON.parse(before ?? "null");
      b = JSON.parse(now);
    } catch {
      return false;
    }
    if (!a || !b) return false;
    const strip = (cfg) => ({ ...cfg, include: (cfg.include ?? []).filter((x) => !VERIFY_DIST.test(x)) });
    return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
  }
  if (file === "next-env.d.ts") {
    if (!VERIFY_DIST.test(now)) return false;
    if (before === null) return true; // created by our typegen (the file is generated and git-ignored)
    // typegen adds or replaces the line that imports a dist dir's route types; everything else must be unchanged
    const rest = (s) => s.split(/\r?\n/).filter((l) => !/\.\/\.next[\w.-]*\//.test(l)).join("\n");
    return rest(before) === rest(now);
  }
  return false;
}

/** Before the dev server starts: register the slot and hold the typegen lock until recordTypegen. */
export function beginRepoFiles({ repo, registryDir, slot, launchId }) {
  acquireLock(lockFile(registryDir), { what: "the checkout's typegen lock (another verify launch or cleanup)" });
  const reg = readReg(registryDir) ?? { pristine: Object.fromEntries(REPO_FILES.map((f) => [f, readFile(path.join(repo, f))])), expected: {}, foreign: {}, slots: {} };
  reg.slots[String(slot)] = launchId;
  writeReg(registryDir, reg);
}

/** After the dev server is ready: record what typegen wrote, check it is only typegen, release the lock. */
export function recordTypegen({ repo, registryDir, slot, warnings = [] }) {
  try {
    const reg = readReg(registryDir);
    if (!reg) return;
    for (const f of REPO_FILES) {
      const now = readFile(path.join(repo, f));
      if (now === reg.pristine[f]) continue;
      if (onlyTypegenChanges(f, reg.pristine[f], now)) reg.expected[f] = now;
      else {
        reg.foreign[f] = true;
        warnings.push(`${f} differs from the snapshot by more than verify typegen (slot ${slot}); cleanup will leave it as is`);
      }
    }
    writeReg(registryDir, reg);
  } finally {
    releaseLock(lockFile(registryDir));
  }
}

/** On cleanup: unregister the slot; the last slot out restores files that are exactly what our typegen wrote. */
export function endRepoFiles({ repo, registryDir, slot, report }) {
  acquireLock(lockFile(registryDir), { what: "the checkout's typegen lock (another verify launch or cleanup)" });
  try {
    const reg = readReg(registryDir);
    if (!reg) return;
    delete reg.slots[String(slot)];
    const others = Object.keys(reg.slots);
    for (const f of REPO_FILES) {
      const p = path.join(repo, f);
      const now = readFile(p);
      if (now === reg.pristine[f]) continue;
      if (reg.foreign[f]) {
        report.warnings.push(`${f} was changed outside verify typegen; left as is`);
        continue;
      }
      if (!(f in reg.expected) || now !== reg.expected[f]) {
        reg.foreign[f] = true;
        report.warnings.push(`${f} changed after verify typegen (someone edited it); kept the current content, not restored`);
        continue;
      }
      if (others.length) {
        report.notes = [...(report.notes ?? []), `${f} left for slot(s) ${others.join(", ")}, still running; the last cleanup restores it`];
        continue;
      }
      if (reg.pristine[f] === null) fs.rmSync(p, { force: true });
      else writeAtomic(p, reg.pristine[f]);
      report.restored.push(f);
    }
    if (others.length) writeReg(registryDir, reg);
    else fs.rmSync(regFile(registryDir), { force: true });
  } finally {
    releaseLock(lockFile(registryDir));
  }
}

/** Mark a directory this launch created. Only directories carrying this launch's marker are ever deleted. */
export function markOwnedDir(dir, { slot, launchId }) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ tool: "verify-oa", slot, launchId, pid: process.pid, createdAt: new Date().toISOString() }));
}

export function readOwner(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, MARKER), "utf8"));
  } catch {
    return null;
  }
}

/** Remove dir only if it is a real directory carrying this launch's marker; otherwise leave it and warn. */
export async function removeOwnedDir(dir, { repo, launchId, report }) {
  if (!fs.existsSync(dir)) return;
  const rel = path.relative(repo, dir);
  if (fs.lstatSync(dir).isSymbolicLink()) return void report.warnings.push(`${rel} is a link; left in place`);
  const owner = readOwner(dir);
  if (!owner) return void report.warnings.push(`${rel} has no verify-oa ownership marker; left in place (remove it by hand if it is yours)`);
  if (!launchId || owner.launchId !== launchId) return void report.warnings.push(`${rel} belongs to launch ${owner.launchId}, not ${launchId ?? "(unknown)"}; left in place`);
  for (let i = 0; i < 10; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      break;
    } catch (e) {
      if (i === 9) report.warnings.push(`could not remove ${rel}: ${e.message}`);
      await sleep(500);
    }
  }
  if (!fs.existsSync(dir)) report.removed.push(rel);
}
