#!/usr/bin/env node
// verify-oa: launch / doctor / drive / sql / cleanup an isolated OA web instance.
// Usage: node .agents/skills/verify-oa/scripts/oa-verify.mjs <command> [--slot N] [...]
// Run from anywhere; paths resolve from this file. Requires Node 22+ and the repo's node_modules.
// Contract: stdout carries exactly one JSON document per run; progress, child output and stacks go to stderr or log files.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { listProcesses, findProcess, ownedPids, listenersOwned, listenerPids, portFree, killOwnedTree, forceKillTree, sleep } from "./lib/proc.mjs";
import { REPO, ARTIFACTS, INSTANCES, layout, parseSlot, readState, writeState, stamp, codeVersion, query, openDbReadonly, repoRequire, instanceEnv } from "./lib/instance.mjs";
import { launchBrowser, Page, REDACTED } from "./lib/cdp.mjs";
import { beginRepoFiles, recordTypegen, endRepoFiles, markOwnedDir, readOwner, removeOwnedDir } from "./lib/repo-files.mjs";
import { acquireLock } from "./lib/lock.mjs";

const out = (obj) => process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
const log = (...a) => console.error("[verify-oa]", ...a);

function fail(msg, extra = {}, code = 1) {
  out({ ok: false, error: msg, ...extra });
  process.exit(code);
}

const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[i + 1] : true) : dflt;
};
let slot, L;
try {
  slot = parseSlot(opt("slot", process.env.OA_VERIFY_SLOT ?? "0"));
  L = layout(slot);
} catch (e) {
  fail(e.message, { usage: "oa-verify.mjs <command> [--slot N]" }, 2);
}
const BIN = {
  prisma: path.join(REPO, "node_modules/prisma/build/index.js"),
  tsx: path.join(REPO, "node_modules/tsx/dist/cli.mjs"),
  next: path.join(REPO, "node_modules/next/dist/bin/next"),
};
const DEMO = { email: "admin@demo.com", password: "123456" };

// ───────────────────────── launch ─────────────────────────

function runStep(name, args, env, logFile, timeoutMs) {
  fs.appendFileSync(logFile, `\n===== ${new Date().toISOString()} ${name}: node ${args.map((a) => path.relative(REPO, a) || a).join(" ")}\n`);
  const t0 = Date.now();
  const r = spawnSync(process.execPath, args, { cwd: REPO, env, encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  fs.appendFileSync(logFile, (r.stdout ?? "") + (r.stderr ?? "") + `\n----- exit ${r.status} in ${Date.now() - t0}ms\n`);
  if (r.status !== 0) throw new Error(`${name} failed (exit ${r.status}${r.error ? ", " + r.error.message : ""}); see ${logFile}`);
  return Date.now() - t0;
}

/** Spawn a detached server and record its PID with the OS start fingerprint (null when the OS would not tell us). */
async function spawnServer(role, args, env, logDir) {
  const fd = fs.openSync(path.join(logDir, `${role}.log`), "a");
  const child = spawn(process.execPath, args, { cwd: REPO, env, stdio: ["ignore", fd, fd], detached: true, windowsHide: true });
  child.unref();
  let start = null;
  for (let i = 0; i < 20 && !start; i++) {
    start = findProcess(child.pid)?.start ?? null;
    if (!start) await sleep(150);
  }
  return { pid: child.pid, start, role };
}

function noteFingerprint(state, rec) {
  if (rec.start) return;
  state.warnings.push(`no start fingerprint for ${rec.role} pid ${rec.pid}; cleanup will refuse to kill it, so stop it by hand`);
}

async function httpOk(url, { timeout = 3000, cookie } = {}) {
  try {
    const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(timeout), headers: cookie ? { cookie } : {} });
    return { status: r.status, body: await r.text(), location: r.headers.get("location") };
  } catch (e) {
    return { status: 0, body: "", error: String(e.cause?.code || e.message) };
  }
}

async function waitHttp(url, pred, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await httpOk(url, { timeout: 60_000 });
    try {
      if (pred(last)) return last;
    } catch {}
    await sleep(1000);
  }
  throw new Error(`${what} not ready after ${timeoutMs / 1000}s (last: ${last?.status} ${last?.error ?? last?.body?.slice(0, 120)})`);
}

/** Every PID listening on the web/collab/realtime ports must belong to a process tree we spawned and fingerprinted. */
function portOwnership(state, procs = listProcesses()) {
  const ours = new Set();
  for (const k of ["web", "collab", "realtime"]) {
    const rec = state.pids[k];
    if (!rec) continue;
    const { status, pids } = ownedPids(rec, procs);
    if (status === "owned") for (const p of pids) ours.add(p);
  }
  const res = {};
  for (const k of ["web", "collab", "realtime"]) {
    const port = state.ports[k];
    const pids = listenerPids(port);
    res[k] = { port, listeners: pids, ours: pids.length > 0 && pids.every((p) => ours.has(p)) };
  }
  return res;
}

function seedChecks() {
  const db = openDbReadonly(L);
  try {
    const one = (sql) => Object.values(db.prepare(sql).get())[0];
    return {
      users: one(`SELECT COUNT(*) FROM "User"`),
      adminActive: one(`SELECT COUNT(*) FROM "User" WHERE email='admin@demo.com' AND active=1`),
      approvalFlows: one(`SELECT COUNT(*) FROM "ApprovalFlow"`),
      groupConversations: one(`SELECT COUNT(*) FROM "Conversation" WHERE type='GROUP'`),
      projects: one(`SELECT COUNT(*) FROM "Project"`),
      documents: one(`SELECT COUNT(*) FROM "Document"`),
    };
  } finally {
    db.close();
  }
}

/** Start this slot's browser; its record lands in state before anything can fail, so cleanup can always find it. */
async function startBrowser(state, { profileDir, headless = true }) {
  try {
    const b = await launchBrowser({ port: state.ports.cdp, profileDir, logFile: path.join(state.evidenceDir, "logs", "browser.log"), headless });
    state.pids.browser = { pid: b.pid, start: b.start, role: "browser" };
    noteFingerprint(state, state.pids.browser);
    writeState(L, state);
    return b;
  } catch (e) {
    if (e.rec) {
      state.pids.browser = e.rec;
      writeState(L, state);
    }
    throw e;
  }
}

/** Refuse to talk CDP unless every listener on the CDP port is our recorded browser. */
function assertCdpOwned(state) {
  const own = listenersOwned(state.ports.cdp, state.pids.browser);
  if (!own.ok) throw new Error(`CDP port ${state.ports.cdp}: listener ${JSON.stringify(own.listeners)} is not our recorded browser (${own.why}); refusing to connect`);
}

/** Log in through the real /login form in a private browser and keep the session cookie for doctor. */
async function browserLogin(state, evidenceDir) {
  const b = await startBrowser(state, { profileDir: L.profileDir });
  let page;
  try {
    assertCdpOwned(state);
    page = await Page.connect({ cdpPort: state.ports.cdp, baseUrl: state.baseUrl, evidenceDir });
    await loginAs(page, DEMO.email, DEMO.password);
    const cookie = (await page.cookies()).find((c) => c.name === state.cookieName);
    if (!cookie) throw new Error(`no ${state.cookieName} cookie after login`);
    fs.writeFileSync(L.sessionFile, JSON.stringify({ email: DEMO.email, cookie: `${cookie.name}=${cookie.value}`, at: new Date().toISOString() }));
    return { browser: b.version, landed: await page.url() };
  } finally {
    if (page) await page.close();
    await closeBrowser(state);
  }
}

async function closeBrowser(state) {
  const rec = state.pids.browser;
  if (!rec) return;
  for (let i = 0; i < 20 && findProcess(rec.pid)?.start === rec.start; i++) await sleep(250);
  const r = findProcess(rec.pid) ? killOwnedTree(rec) : { action: "exited" };
  if (r.action === "refused-no-fingerprint" || r.action === "skipped-pid-reused") return; // keep the record: cleanup reports it
  delete state.pids.browser;
  writeState(L, state);
}

export async function loginAs(page, email, password) {
  await page.goto("/login");
  await page.fill("css=input[name=email]", email);
  await page.fill("css=input[name=password]", password, { secret: true });
  await page.click("css=form button[type=submit]");
  await page.waitForUrl(/\/(messages|work|oa|pms|docs|settings)/, { timeout: 120_000 });
}

function healthJson(r) {
  try {
    return JSON.parse(r.body);
  } catch {
    return {};
  }
}

async function launch() {
  const existing = readState(L);
  if (existing || fs.existsSync(L.stateDir)) fail(`slot ${slot} already has state at ${L.stateDir}. Run doctor (if it should be running) or cleanup first.`, { state: existing });
  const distAbs = path.join(REPO, L.distDir);
  if (fs.existsSync(distAbs)) fail(`${L.distDir} already exists and this launch did not create it; run cleanup, or remove it by hand if it is not in use`, { owner: readOwner(distAbs) });
  for (const [k, f] of Object.entries(BIN)) if (!fs.existsSync(f)) fail(`missing ${k} at ${f}: install dependencies first (see SKILL.md "Prerequisites").`);
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 22) fail(`Node ${process.versions.node} too old; need 22+ (global WebSocket/fetch)`);
  const busy = [];
  for (const [k, p] of Object.entries(L.ports)) if (!(await portFree(p))) busy.push({ k, port: p, listeners: listenerPids(p) });
  if (busy.length) fail(`ports busy for slot ${slot}; pick another --slot. Not touching foreign processes.`, { busy });

  const t0 = Date.now();
  const launchId = `${stamp()}-${crypto.randomBytes(4).toString("hex")}`;
  const evidenceDir = path.join(ARTIFACTS, `${L.name}-${stamp()}`);
  const logDir = path.join(evidenceDir, "logs");
  fs.mkdirSync(logDir, { recursive: true });
  markOwnedDir(L.stateDir, { slot, launchId });
  markOwnedDir(distAbs, { slot, launchId });
  const secret = crypto.randomBytes(32).toString("hex");
  const env = instanceEnv(L, secret);
  fs.writeFileSync(path.join(L.stateDir, "auth-secret"), secret);
  const state = {
    slot,
    name: L.name,
    launchId,
    status: "starting",
    baseUrl: `http://127.0.0.1:${L.ports.web}`,
    ports: L.ports,
    cookieName: env.SESSION_COOKIE_NAME,
    databaseUrl: env.DATABASE_URL,
    distDir: L.distDir,
    stateDir: L.stateDir,
    evidenceDir,
    code: codeVersion(),
    node: process.version,
    launchedAt: new Date().toISOString(),
    pids: {},
    timings: {},
    warnings: [],
  };
  writeState(L, state);
  log(`evidence → ${evidenceDir}`);
  // next dev's typegen rewrites tsconfig.json / next-env.d.ts for our distDir: register, and hold the checkout's
  // typegen lock until the server is ready and what it wrote is recorded
  beginRepoFiles({ repo: REPO, registryDir: INSTANCES, slot, launchId });
  let typegenOpen = true;
  const closeTypegen = () => {
    if (!typegenOpen) return;
    typegenOpen = false;
    recordTypegen({ repo: REPO, registryDir: INSTANCES, slot, warnings: state.warnings });
  };

  try {
    const setupLog = path.join(logDir, "setup.log");
    if (!fs.existsSync(path.join(REPO, "src/generated/prisma/client.ts"))) state.timings.generate = runStep("prisma generate", [BIN.prisma, "generate"], env, setupLog, 300_000);
    log("db push (schema → empty sqlite)…");
    state.timings.dbPush = runStep("db push", [BIN.prisma, "db", "push"], env, setupLog, 300_000);
    log("seed (pnpm db:seed equivalent)…");
    state.timings.seed = runStep("db:seed", [BIN.tsx, "prisma/seed/index.ts"], env, setupLog, 600_000);
    log("seed IM (pnpm db:seed:im equivalent)…");
    state.timings.seedIm = runStep("db:seed:im", [BIN.tsx, "prisma/seed/im.ts"], env, setupLog, 300_000);
    state.seed = seedChecks();
    if (!(state.seed.users >= 10 && state.seed.adminActive === 1 && state.seed.approvalFlows >= 4 && state.seed.groupConversations >= 3))
      throw new Error(`seed incomplete: ${JSON.stringify(state.seed)}`);
    writeState(L, state);

    log("starting collab, realtime, web…");
    for (const [role, args] of [
      ["collab", [BIN.tsx, "server/collab.ts"]],
      ["realtime", [BIN.tsx, "server/realtime.ts"]],
      ["web", [BIN.next, "dev", "--port", String(L.ports.web), "--hostname", "127.0.0.1"]],
    ]) {
      state.pids[role] = await spawnServer(role, args, env, logDir);
      noteFingerprint(state, state.pids[role]);
      writeState(L, state);
    }

    const t1 = Date.now();
    const collabHealth = healthJson(await waitHttp(`http://127.0.0.1:${L.ports.collab}/health`, (r) => r.status === 200 && JSON.parse(r.body).ok === true, 90_000, "collab /health"));
    const rtHealth = healthJson(await waitHttp(`http://127.0.0.1:${L.ports.realtime}/health`, (r) => r.status === 200 && JSON.parse(r.body).ok === true, 90_000, "realtime /health"));
    state.health = { collab: collabHealth, realtime: rtHealth };
    if (collabHealth.redis !== false || rtHealth.redis !== false)
      throw new Error(`a sidecar joined Redis (collab redis=${collabHealth.redis}, realtime redis=${rtHealth.redis}); the instance would share a bus with other servers`);
    const login = await waitHttp(`${state.baseUrl}/login`, (r) => r.status === 200 && r.body.includes("登录协作空间"), 300_000, "web /login");
    if (!login.body.includes("admin@demo.com")) throw new Error("web /login lacks the demo-account hint: web is not reading this instance's seeded DB");
    const anon = await httpOk(`${state.baseUrl}/api/realtime-token`);
    if (anon.status !== 401) throw new Error(`anonymous /api/realtime-token returned ${anon.status}, expected 401 (proxy auth not active)`);
    state.timings.serversReady = Date.now() - t1;

    state.ownership = portOwnership(state);
    const foreign = Object.entries(state.ownership).filter(([, v]) => !v.ours);
    if (foreign.length) throw new Error(`ports not owned by our processes: ${JSON.stringify(foreign)}`);

    log("browser login probe as admin@demo.com…");
    const t2 = Date.now();
    state.loginProbe = await browserLogin(state, path.join(evidenceDir, "launch-login"));
    state.timings.loginProbe = Date.now() - t2;
    closeTypegen();
    if (!readOwner(distAbs)) state.warnings.push(`${L.distDir} lost its ownership marker while next dev ran; cleanup will leave it in place`);
    state.status = "ready";
    state.timings.total = Date.now() - t0;
    writeState(L, state);
    fs.writeFileSync(path.join(evidenceDir, "launch.json"), JSON.stringify({ ...state, authSecret: "(in state dir)" }, null, 2));
    out({ ok: true, status: "ready", slot, baseUrl: state.baseUrl, ports: state.ports, evidenceDir, seed: state.seed, health: state.health, timings: state.timings, warnings: state.warnings, login: { email: DEMO.email, password: REDACTED } });
  } catch (e) {
    try {
      closeTypegen();
    } catch (e2) {
      log(`recording typegen failed: ${e2.message}`);
    }
    state.status = "failed";
    state.error = String(e.message || e);
    writeState(L, state);
    fs.writeFileSync(path.join(evidenceDir, "launch.json"), JSON.stringify(state, null, 2));
    log(`launch failed: ${state.error}`);
    log("tearing down what we started (evidence kept)…");
    const report = await cleanup({ quiet: true });
    fail(state.error, { evidenceDir, cleanup: report });
  }
}

// ───────────────────────── doctor ─────────────────────────

async function doctor() {
  const state = readState(L);
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  if (!state) fail(`no instance state at ${L.stateFile}; run launch`, { verdict: "not-drivable", slot, checks: [{ name: "state", ok: false }] });
  add("status", state.status === "ready", state.status + (state.error ? `: ${state.error}` : ""));
  const procs = listProcesses();
  for (const k of ["web", "collab", "realtime"]) {
    const rec = state.pids[k];
    const live = rec && findProcess(rec.pid, procs);
    const same = !!live && !!rec.start && !!live.start && live.start === rec.start;
    add(`process:${k}`, same, !live ? `pid ${rec?.pid} gone` : !rec.start || !live.start ? `pid ${rec.pid} has no start fingerprint; ownership unknown` : same ? `pid ${rec.pid} alive` : `pid ${rec.pid} reused by another process`);
  }
  if (state.pids.browser && findProcess(state.pids.browser.pid, procs)) add("browser:leftover", true, `browser pid ${state.pids.browser.pid} still running (a drive is active or crashed); cleanup kills it`);
  const own = portOwnership(state, procs);
  for (const [k, v] of Object.entries(own)) add(`port:${k}`, v.ours, `${v.port} listeners ${JSON.stringify(v.listeners)}${v.ours ? " (ours)" : " NOT OURS"}`);

  const collab = await httpOk(`http://127.0.0.1:${state.ports.collab}/health`);
  const rt = await httpOk(`http://127.0.0.1:${state.ports.realtime}/health`);
  const collabJ = healthJson(collab);
  const rtJ = healthJson(rt);
  add("collab:health", collab.status === 200 && collabJ.ok === true && collabJ.redis === false, collab.body || collab.error);
  add("realtime:health", rt.status === 200 && rtJ.ok === true && rtJ.redis === false, rt.body || rt.error);
  const login = await httpOk(`${state.baseUrl}/login`, { timeout: 60_000 });
  add("web:/login", login.status === 200 && login.body.includes("登录协作空间") && login.body.includes("admin@demo.com"), `HTTP ${login.status}${login.error ? " " + login.error : ""}`);

  const now = codeVersion();
  add("code:head", now.head === state.code.head, now.head === state.code.head ? `launched at ${state.code.head.slice(0, 10)} (${state.code.branch})` : `HEAD moved ${state.code.head.slice(0, 10)} → ${now.head.slice(0, 10)}; relaunch`);
  const before = state.code.dirty ?? {};
  const changed = ["files", "staged", "unstaged", "untracked"].filter((k) => JSON.stringify(now.dirty[k]) !== JSON.stringify(before[k]));
  add(
    "code:worktree",
    changed.length === 0,
    changed.length === 0 ? "no uncommitted change since launch (content hashes match)" : `uncommitted ${changed.join(", ")} changed since launch; web hot-reloads but collab/realtime do not — relaunch if server/ or src/lib changed`,
  );

  try {
    const db = openDbReadonly(L);
    const admin = db.prepare(`SELECT passwordHash, active FROM "User" WHERE email=?`).get(DEMO.email);
    db.close();
    const bcrypt = repoRequire("bcryptjs");
    add("db:admin", !!admin && admin.active === 1 && bcrypt.compareSync(DEMO.password, admin.passwordHash), admin ? `active=${admin.active}` : "admin@demo.com missing");
  } catch (e) {
    add("db:admin", false, String(e.message));
  }

  let session = null;
  try {
    session = JSON.parse(fs.readFileSync(L.sessionFile, "utf8"));
  } catch {}
  if (!session) add("auth:session", false, "no saved session (launch login probe did not finish)");
  else {
    const tok = await httpOk(`${state.baseUrl}/api/realtime-token`, { cookie: session.cookie, timeout: 60_000 });
    const tj = healthJson(tok);
    const urlOk = typeof tj.url === "string" && tj.url.includes(`:${state.ports.realtime}`);
    add("auth:session", tok.status === 200 && !!tj.token && urlOk, `GET /api/realtime-token → ${tok.status}${urlOk ? ", points at our realtime port" : `, url=${tj.url}`}`);
    if (tj.token) {
      const wsOk = await new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${state.ports.realtime}/?token=${encodeURIComponent(tj.token)}&client=web`);
        const t = setTimeout(() => {
          try {
            ws.close();
          } catch {}
          resolve("timeout");
        }, 5000);
        ws.onmessage = () => {
          clearTimeout(t);
          ws.close();
          resolve("message");
        };
        ws.onerror = () => {
          clearTimeout(t);
          resolve("error");
        };
        ws.onclose = (ev) => {
          clearTimeout(t);
          resolve(`closed ${ev.code}`);
        };
      });
      add("auth:realtime-ws", wsOk === "message", `realtime accepted the token: ${wsOk}`);
    }
  }
  const verdict = checks.every((c) => c.ok) ? "drivable" : "not-drivable";
  const report = { ok: verdict === "drivable", verdict, slot, baseUrl: state.baseUrl, at: new Date().toISOString(), warnings: state.warnings ?? [], checks };
  if (state.evidenceDir && fs.existsSync(state.evidenceDir)) fs.writeFileSync(path.join(state.evidenceDir, `doctor-${stamp()}.json`), JSON.stringify(report, null, 2));
  out(report);
  process.exit(verdict === "drivable" ? 0 : 1);
}

// ───────────────────────── drive ─────────────────────────

async function drive() {
  const journeyArg = argv[1];
  if (!journeyArg || journeyArg.startsWith("--")) fail("usage: drive <journey-name|path.mjs> [--slot N] [--headed]", {}, 2);
  const file = fs.existsSync(journeyArg) ? path.resolve(journeyArg) : path.join(path.dirname(fileURLToPath(import.meta.url)), "journeys", `${journeyArg}.mjs`);
  if (!fs.existsSync(file)) fail(`journey not found: ${file}`, {}, 2);
  const state0 = readState(L);
  if (!state0 || state0.status !== "ready") fail(`slot ${slot} not ready (status ${state0?.status}); launch, then doctor`);
  // one driver per instance: the lock is held for the whole drive
  let releaseDrive;
  try {
    releaseDrive = acquireLock(path.join(L.stateDir, "drive.lock"), { timeoutMs: 0, what: `slot ${slot}'s driver lock` });
  } catch (e) {
    fail(`${e.message}; one driver per instance — wait for it to finish`);
  }
  const state = readState(L);
  if (state.pids.browser && findProcess(state.pids.browser.pid)) {
    releaseDrive();
    fail(`a browser for slot ${slot} is still recorded and running (pid ${state.pids.browser.pid}); run cleanup`);
  }
  const name = path.basename(file, ".mjs");
  const dir = path.join(state.evidenceDir, "journeys", `${stamp()}-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  const result = { journey: name, slot, baseUrl: state.baseUrl, code: codeVersion(), startedAt: new Date().toISOString(), status: "running", facts: {} };
  // fresh profile per run: no cookies or storage carried over from an earlier drive
  const profileDir = path.join(L.stateDir, `browser-${stamp()}-${name}`);
  const actors = [];
  let page;
  try {
    const b = await startBrowser(state, { profileDir, headless: !opt("headed", false) });
    result.browser = b.version;
    assertCdpOwned(state);
    page = await Page.connect({ cdpPort: state.ports.cdp, baseUrl: state.baseUrl, evidenceDir: dir });
    const ctx = {
      page,
      baseUrl: state.baseUrl,
      ports: state.ports,
      evidenceDir: dir,
      login: (email = DEMO.email, password = DEMO.password) => loginAs(page, email, password),
      /** Second user in an isolated browser context, logged in through /login. Evidence under actor-<name>/. */
      actor: async (actorName, email, password = DEMO.password) => {
        assertCdpOwned(state);
        const p = await Page.openIsolated({ cdpPort: state.ports.cdp, baseUrl: state.baseUrl, evidenceDir: path.join(dir, `actor-${actorName}`) });
        actors.push(p);
        await loginAs(p, email, password);
        return p;
      },
      sql: (s, params) => query(L, s, params),
      save: (fname, data) => fs.writeFileSync(path.join(dir, fname), typeof data === "string" ? data : JSON.stringify(data, null, 2)),
      fact: (k, v) => {
        result.facts[k] = v;
        page.step("fact", { [k]: v });
      },
      assert: (cond, msg) => {
        if (!cond) throw new Error(`assertion failed: ${msg}`);
        page.step("assert", { ok: true, msg });
      },
    };
    const mod = await import(pathToFileURL(file).href);
    await mod.default(ctx);
    result.status = "pass";
  } catch (e) {
    result.status = "fail";
    result.error = String(e.message || e);
    log(e.stack || e);
    try {
      if (page) await page.shot("failure");
    } catch {}
  } finally {
    result.finishedAt = new Date().toISOString();
    for (const a of actors) await a.close();
    if (page) await page.close();
    await closeBrowser(state);
    fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result, null, 2));
    releaseDrive();
  }
  out({ ok: result.status === "pass", ...result, evidence: dir });
  process.exit(result.status === "pass" ? 0 : 1);
}

// ───────────────────────── cleanup ─────────────────────────

async function cleanup({ quiet = false } = {}) {
  const state = readState(L);
  const report = { slot, at: new Date().toISOString(), killed: [], refused: [], restored: [], removed: [], warnings: [...(state?.warnings ?? [])] };
  if (state) {
    const recs = Object.values(state.pids ?? {}).filter(Boolean);
    const kill = (force) => {
      const procs = listProcesses();
      for (const rec of recs) {
        const r = force ? forceKillTree(rec, procs) : killOwnedTree(rec, procs);
        if (!r) continue;
        if (r.action === "refused-no-fingerprint" || r.action === "skipped-pid-reused") {
          if (!report.refused.some((x) => x.pid === rec.pid)) report.refused.push({ role: rec.role, ...r });
        } else report.killed.push({ role: rec.role, ...r });
      }
    };
    kill(false);
    const listening = () => Object.entries(state.ports).filter(([, p]) => listenerPids(p).length > 0);
    const deadline = Date.now() + 20_000;
    let still = listening();
    while (still.length && Date.now() < deadline) {
      await sleep(500);
      still = listening();
    }
    if (still.length) {
      kill(true);
      await sleep(1000);
      still = listening();
    }
    report.portsStillListening = still.map(([k, p]) => ({ k, port: p, listeners: listenerPids(p) }));
    if (report.refused.length) report.warnings.push(`refused to kill pid(s) ${report.refused.map((r) => `${r.pid} (${r.role}, ${r.action})`).join(", ")}: ownership cannot be proven; stop them by hand`);
    if (report.portsStillListening.length) report.warnings.push("some ports still have listeners we could not attribute to our recorded PIDs; nothing else was killed");
  }
  endRepoFiles({ repo: REPO, registryDir: INSTANCES, slot, report });
  const launchId = state?.launchId ?? readOwner(L.stateDir)?.launchId ?? null;
  if (report.refused.length || report.portsStillListening?.length) report.warnings.push("instance directories kept because processes may still use them; run cleanup again after stopping them");
  else for (const d of [path.join(REPO, L.distDir), L.stateDir]) await removeOwnedDir(d, { repo: REPO, launchId, report });
  if (state?.evidenceDir) {
    report.evidenceDir = state.evidenceDir;
    report.evidenceKept = fs.existsSync(state.evidenceDir);
    if (report.evidenceKept) fs.writeFileSync(path.join(state.evidenceDir, "cleanup.json"), JSON.stringify(report, null, 2));
    else report.warnings.push("EVIDENCE DIR MISSING after cleanup");
  }
  if (!quiet) out({ ok: !report.warnings.length, ...report });
  return report;
}

// ───────────────────────── prereq ─────────────────────────

/** Can this checkout run an instance? --fix repairs what `pnpm install --ignore-scripts` leaves out (native sqlite binaries, generated Prisma client). */
async function prereq() {
  const fix = !!opt("fix", false);
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  const toStderr = { stdio: ["ignore", 2, 2], windowsHide: true };
  add("node>=22", Number(process.versions.node.split(".")[0]) >= 22, process.version);
  const nm = path.join(REPO, "node_modules");
  add("node_modules", fs.existsSync(path.join(nm, ".pnpm")), fs.existsSync(nm) ? "present" : "missing: pnpm install --frozen-lockfile --ignore-scripts, then prereq --fix");
  if (fs.existsSync(path.join(nm, ".pnpm"))) {
    const pnpmDir = path.join(nm, ".pnpm");
    const prebuild = fs.readdirSync(pnpmDir).filter((d) => d.startsWith("prebuild-install@")).map((d) => path.join(pnpmDir, d, "node_modules/prebuild-install/bin.js"))[0];
    for (const d of fs.readdirSync(pnpmDir).filter((x) => x.startsWith("better-sqlite3@"))) {
      const dir = path.join(pnpmDir, d, "node_modules/better-sqlite3");
      const probe = () => spawnSync(process.execPath, ["-e", `const D=require(${JSON.stringify(dir)});new D(':memory:').close()`], { encoding: "utf8", windowsHide: true });
      let r = probe();
      if (r.status !== 0 && fix && prebuild) {
        log(`fetching the prebuilt binary for ${d}…`);
        spawnSync(process.execPath, [prebuild], { cwd: dir, ...toStderr });
        r = probe();
      }
      add(`native:${d}`, r.status === 0, r.status === 0 ? "loads" : `does not load${fix ? "" : " (run prereq --fix)"}: ${(r.stderr || "").split("\n")[0]}`);
    }
  }
  const gen = path.join(REPO, "src/generated/prisma/client.ts");
  if (!fs.existsSync(gen) && fix && fs.existsSync(BIN.prisma)) {
    log("prisma generate (with a placeholder DATABASE_URL; generate never opens it)…");
    spawnSync(process.execPath, [BIN.prisma, "generate"], { cwd: REPO, env: { ...process.env, DATABASE_URL: "file:./prisma/unused-by-generate.db" }, ...toStderr });
  }
  add("prisma-client", fs.existsSync(gen), fs.existsSync(gen) ? "generated" : "missing (run prereq --fix)");
  try {
    const { findBrowser } = await import("./lib/cdp.mjs");
    add("browser", true, findBrowser());
  } catch (e) {
    add("browser", false, e.message);
  }
  const ok = checks.every((c) => c.ok);
  out({ ok, checks });
  process.exit(ok ? 0 : 1);
}

// ───────────────────────── misc ─────────────────────────

async function main() {
  switch (cmd) {
    case "launch":
      return launch();
    case "doctor":
      return doctor();
    case "drive":
      return drive();
    case "cleanup": {
      const r = await cleanup();
      process.exit(r.warnings.length ? 1 : 0);
      return;
    }
    case "sql":
      if (!argv[1] || argv[1].startsWith("--")) fail('usage: sql "SELECT …" [--slot N]', {}, 2);
      return out(query(L, argv[1]));
    case "prereq":
      return prereq();
    case "selftest": {
      const { selftest } = await import("./lib/selftest.mjs");
      const r = await selftest();
      out(r);
      process.exit(r.ok ? 0 : 1);
      return;
    }
    case "status":
      return out(readState(L) ?? { slot, status: "absent" });
    default:
      fail(`unknown command ${JSON.stringify(cmd ?? "")}`, { usage: 'oa-verify.mjs prereq [--fix] | launch | doctor | drive <journey> [--headed] | sql "SELECT …" | status | cleanup | selftest  [--slot N]' }, 2);
  }
}

main().catch((e) => {
  log(e.stack || e);
  fail(String(e.message || e));
});
