// Instance layout, state file and read-only DB access for the verify-oa skill.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const here = path.dirname(fileURLToPath(import.meta.url));
/** repo root = four levels up from .agents/skills/verify-oa/scripts/lib */
export const REPO = path.resolve(here, "../../../../..");
export const ARTIFACTS = path.join(REPO, ".verify-artifacts");
export const INSTANCES = path.join(REPO, ".verify-instances");

const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
if (pkg.name !== "oa-suite") throw new Error(`verify-oa: ${REPO} is not the OA repo (package name ${pkg.name})`);

/** Port block per slot: web, collab, realtime, browser CDP. Slot 0 = 3400-3403, slot 1 = 3410-3413 … */
export function layout(slot) {
  const base = 3400 + slot * 10;
  const name = `slot${slot}`;
  const stateDir = path.join(INSTANCES, name);
  return {
    slot,
    name,
    ports: { web: base, collab: base + 1, realtime: base + 2, cdp: base + 3 },
    stateDir,
    stateFile: path.join(stateDir, "instance.json"),
    dbRel: `./.verify-instances/${name}/oa.db`,
    dbFile: path.join(stateDir, "oa.db"),
    distDir: `.next-verify-${name}`,
    profileDir: path.join(stateDir, "browser-profile"),
    sessionFile: path.join(stateDir, "session.json"),
  };
}

export function readState(L) {
  if (!fs.existsSync(L.stateFile)) return null;
  return JSON.parse(fs.readFileSync(L.stateFile, "utf8"));
}

export function writeState(L, state) {
  fs.mkdirSync(L.stateDir, { recursive: true });
  fs.writeFileSync(L.stateFile, JSON.stringify(state, null, 2));
}

export function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function git(...args) {
  const r = spawnSync("git", args, { cwd: REPO, encoding: "utf8", windowsHide: true });
  return (r.stdout ?? "").trim();
}

/** HEAD plus a fingerprint of uncommitted changes outside the verify dirs. */
export function codeVersion() {
  const status = git("status", "--porcelain", "--untracked-files=all")
    .split("\n")
    .filter((l) => l && !/\.verify-|\.next-verify-|tsconfig\.json$|next-env\.d\.ts$/.test(l))
    .join("\n");
  return { head: git("rev-parse", "HEAD"), branch: git("rev-parse", "--abbrev-ref", "HEAD"), dirty: status };
}

const repoRequire = createRequire(path.join(REPO, "package.json"));

/** Read-only handle on the instance database (better-sqlite3 from the repo's node_modules). */
export function openDbReadonly(L) {
  const Database = repoRequire("better-sqlite3");
  return new Database(L.dbFile, { readonly: true, fileMustExist: true });
}

export function query(L, sql, params = []) {
  if (!/^\s*(select|with|pragma)\b/i.test(sql)) throw new Error("verify-oa sql is read-only: SELECT / WITH / PRAGMA only");
  const db = openDbReadonly(L);
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

export { repoRequire };

/** Environment for every process of this instance: everything isolated, nothing inherited that could join a shared bus. */
export function instanceEnv(L, secret) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(REDIS_URL|S3_|LIVEKIT_|DATABASE_URL|NEXT_PUBLIC_|REALTIME_|COLLAB_|SESSION_COOKIE|ATTACHMENT_DIR|STORAGE_|NEXT_DIST_DIR|PORT$|OA_)/.test(k)) delete env[k];
  }
  const { web, collab, realtime } = L.ports;
  Object.assign(env, {
    DATABASE_URL: `file:${L.dbRel}`,
    AUTH_SECRET: secret,
    SESSION_COOKIE_NAME: `oa_session_verify${L.slot}`,
    NEXT_DIST_DIR: L.distDir,
    NEXT_TELEMETRY_DISABLED: "1",
    COLLAB_PORT: String(collab),
    COLLAB_HOST: "127.0.0.1",
    NEXT_PUBLIC_COLLAB_URL: `ws://127.0.0.1:${collab}`,
    REALTIME_PORT: String(realtime),
    REALTIME_HOST: "127.0.0.1",
    NEXT_PUBLIC_REALTIME_URL: `ws://127.0.0.1:${realtime}`,
    REALTIME_INTERNAL_URL: `http://127.0.0.1:${realtime}`,
    ATTACHMENT_DIR: path.join(L.stateDir, "attachments"),
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: path.join(L.stateDir, "uploads"),
    OA_PUBLIC_BASE_URL: `http://127.0.0.1:${web}`,
  });
  return env;
}
