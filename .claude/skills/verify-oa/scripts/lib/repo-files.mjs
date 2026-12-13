// Shared checkout files that `next dev` typegen rewrites (tsconfig.json, next-env.d.ts), and the directories an instance creates.
import fs from "node:fs";
import path from "node:path";
import { sleep } from "./proc.mjs";

export const REPO_FILES = ["tsconfig.json", "next-env.d.ts"];

/** Before the dev server starts: remember the checkout's files so cleanup can undo typegen. */
export function beginRepoFiles({ repo, stateDir }) {
  const snap = {};
  for (const f of REPO_FILES) {
    const p = path.join(repo, f);
    snap[f] = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
  }
  fs.writeFileSync(path.join(stateDir, "repo-files.snapshot.json"), JSON.stringify(snap));
}

/** After the dev server is ready: record what typegen wrote. */
export function recordTypegen() {}

/** On cleanup: undo what our dev server did to the checkout's files. */
export function endRepoFiles({ repo, stateDir, distDir, report }) {
  const snapFile = path.join(stateDir, "repo-files.snapshot.json");
  if (!fs.existsSync(snapFile)) return;
  const snap = JSON.parse(fs.readFileSync(snapFile, "utf8"));
  for (const [f, before] of Object.entries(snap)) {
    const p = path.join(repo, f);
    const now = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
    if (now === before) continue;
    // only undo what our dev server did: the file must differ solely by lines mentioning our distDir
    const strip = (s) => (s ?? "").split(/\r?\n/).filter((l) => !l.includes(distDir)).join("\n").replace(/,(\s*[\]}])/g, "$1").replace(/\s+/g, "");
    if (f === "next-env.d.ts" || strip(now) === strip(before)) {
      if (before === null) fs.rmSync(p, { force: true });
      else fs.writeFileSync(p, before);
      report.restored.push(f);
    } else report.warnings.push(`${f} changed by someone else since launch; left as is`);
  }
}

/** Mark a directory this launch created. */
export function markOwnedDir() {}

/** Remove an instance directory. */
export async function removeOwnedDir(dir, { repo, report }) {
  if (!fs.existsSync(dir)) return;
  for (let i = 0; i < 10; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      break;
    } catch (e) {
      if (i === 9) report.warnings.push(`could not remove ${dir}: ${e.message}`);
      await sleep(500);
    }
  }
  if (!fs.existsSync(dir)) report.removed.push(path.relative(repo, dir));
}
