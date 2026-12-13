// Instance layout, state file and read-only DB access for the verify-oa skill.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";

const here = path.dirname(fileURLToPath(import.meta.url));
/** repo root = four levels up from .agents/skills/verify-oa/scripts/lib */
export const REPO = path.resolve(here, "../../../../..");
export const ARTIFACTS = path.join(REPO, ".verify-artifacts");
export const INSTANCES = path.join(REPO, ".verify-instances");

const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
if (pkg.name !== "oa-suite") throw new Error(`verify-oa: ${REPO} is not the OA repo (package name ${pkg.name})`);

export const MAX_SLOT = Math.floor((65535 - 3 - 3400) / 10);

/** Parse a slot from the CLI or OA_VERIFY_SLOT: a non-negative integer whose port block fits below 65536. */
export function parseSlot(raw) {
  const s = String(raw ?? "").trim();
  if (!/^\d+$/.test(s)) throw new Error(`--slot must be a non-negative integer, got ${JSON.stringify(raw === true ? "(no value)" : raw)}`);
  const n = Number(s);
  if (n > MAX_SLOT) throw new Error(`--slot ${n} is out of range: slots 0-${MAX_SLOT} map to ports 3400-${3400 + MAX_SLOT * 10 + 3}`);
  return n;
}

/** Port block per slot: web, collab, realtime, browser CDP. Slot 0 = 3400-3403, slot 1 = 3410-3413 … */
export function layout(slot) {
  slot = parseSlot(slot);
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
  const r = spawnSync("git", args, { cwd: REPO, encoding: "utf8", windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  return (r.stdout ?? "").trim();
}

function gitRaw(...args) {
  const r = spawnSync("git", args, { cwd: REPO, windowsHide: true, maxBuffer: 1024 * 1024 * 1024 });
  return r.stdout ?? Buffer.alloc(0);
}

// files the skill itself churns: its own state and evidence, and the typegen it restores
const IGNORED = /(^|\/)(\.verify-artifacts|\.verify-instances|\.next-verify-slot\d+)(\/|$)|^tsconfig\.json$|^next-env\.d\.ts$/;
const EXCLUDE = [":(exclude).verify-artifacts", ":(exclude).verify-instances", ":(exclude).next-verify-slot*", ":(exclude)tsconfig.json", ":(exclude)next-env.d.ts"];
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

/**
 * HEAD plus a content fingerprint of every uncommitted change outside the skill's own dirs: the staged diff, the
 * unstaged diff, and each untracked file's path and bytes are hashed separately, so a second edit to an already-dirty
 * file changes the fingerprint even when `git status` looks the same.
 */
export function codeVersion() {
  const files = gitRaw("status", "--porcelain", "--untracked-files=all")
    .toString("utf8")
    .split(/\r?\n/)
    .filter((l) => l && !IGNORED.test(l.slice(3).replace(/^"|"$/g, "")));
  const untracked = gitRaw("ls-files", "--others", "--exclude-standard", "-z")
    .toString("utf8")
    .split("\0")
    .filter((p) => p && !IGNORED.test(p))
    .sort();
  const u = crypto.createHash("sha256");
  for (const p of untracked) {
    u.update(p + "\0");
    try {
      u.update(fs.readFileSync(path.join(REPO, p)));
    } catch (e) {
      u.update(`unreadable:${e.code}`);
    }
    u.update("\0");
  }
  return {
    head: git("rev-parse", "HEAD"),
    branch: git("rev-parse", "--abbrev-ref", "HEAD"),
    dirty: {
      files,
      staged: sha(gitRaw("diff", "--cached", "--binary", "--", ".", ...EXCLUDE)),
      unstaged: sha(gitRaw("diff", "--binary", "--", ".", ...EXCLUDE)),
      untracked: sha(u.digest()),
    },
  };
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

const SHARED = /^(REDIS_|S3_|LIVEKIT_|ICE_SERVERS$|DATABASE_URL$|NEXT_PUBLIC_|REALTIME_|COLLAB_|SESSION_COOKIE|ATTACHMENT_DIR$|STORAGE_|NEXT_DIST_DIR$|PORT$|OA_)/;
const DOTENV_FILES = [".env", ".env.local", ".env.development", ".env.development.local"];

/** Keys assigned in the checkout's .env files (the files dotenv/config and Next load). Values are never read out. */
export function dotenvKeys(dir = REPO) {
  const keys = new Set();
  for (const f of DOTENV_FILES) {
    let text;
    try {
      text = fs.readFileSync(path.join(dir, f), "utf8");
    } catch {
      continue;
    }
    for (const m of text.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*[=:]/gm)) keys.add(m[1]);
  }
  return keys;
}

/**
 * Environment for every process of this instance. dotenv/config (collab, realtime, seeds, prisma.config.ts) and
 * Next's env loader never override a variable that is already set, even to "", so every shared setting is set
 * explicitly here: isolated values for this slot, and "" (which the app reads as "not configured") for shared
 * services. Shared-looking keys found in the checkout's .env files that are not listed are blanked too.
 */
export function instanceEnv(L, secret) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (SHARED.test(k)) delete env[k];
  const { web, collab, realtime } = L.ports;
  const disabled = {
    REDIS_URL: "", // server/collab.ts `|| null`, server/realtime.ts and src/lib/realtime/publish.ts truthiness
    S3_ENDPOINT: "",
    S3_BUCKET: "", // src/lib/storage: STORAGE_DRIVER=local below wins anyway
    S3_ACCESS_KEY_ID: "",
    S3_SECRET_ACCESS_KEY: "",
    S3_REGION: "",
    S3_FORCE_PATH_STYLE: "",
    LIVEKIT_URL: "", // src/lib/rtc/provider.ts: all three must be truthy
    LIVEKIT_API_KEY: "",
    LIVEKIT_API_SECRET: "",
    ICE_SERVERS: "", // falsy → built-in defaults
    NEXT_PUBLIC_ICE_SERVERS: "",
    SESSION_COOKIE_SECURE: "",
    OA_DATA_DIR: "", // desktop / standalone only
    OA_PORT: "",
    OA_BIND: "",
    OA_MIGRATIONS_DIR: "",
    OA_CONTROL_TOKEN: "",
  };
  for (const k of dotenvKeys()) if (SHARED.test(k)) disabled[k] = "";
  Object.assign(env, disabled, {
    DATABASE_URL: `file:${L.dbRel}`,
    AUTH_SECRET: secret,
    SESSION_COOKIE_NAME: `oa_session_verify${L.slot}`,
    NEXT_DIST_DIR: L.distDir,
    NEXT_TELEMETRY_DISABLED: "1",
    COLLAB_PORT: String(collab),
    COLLAB_HOST: "127.0.0.1",
    NEXT_PUBLIC_COLLAB_URL: `ws://127.0.0.1:${collab}`,
    COLLAB_PUBLIC_URL: `ws://127.0.0.1:${collab}`, // read first by /api/collab-token
    COLLAB_HTTP_URL: `http://127.0.0.1:${collab}`,
    REALTIME_PORT: String(realtime),
    REALTIME_HOST: "127.0.0.1",
    NEXT_PUBLIC_REALTIME_URL: `ws://127.0.0.1:${realtime}`,
    REALTIME_PUBLIC_URL: `ws://127.0.0.1:${realtime}`, // read first by /api/realtime-token
    REALTIME_INTERNAL_URL: `http://127.0.0.1:${realtime}`,
    ATTACHMENT_DIR: path.join(L.stateDir, "attachments"),
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: path.join(L.stateDir, "uploads"),
    OA_PUBLIC_BASE_URL: `http://127.0.0.1:${web}`,
  });
  return env;
}
