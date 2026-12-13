// verify-oa selftest: one fixture per failure mode found by the acceptance review of f4c3eb4.
// Each fixture builds its counter-example in a private temp dir (never in the checkout, never on a real instance)
// and passes only when the skill handles it safely. A positive control runs next to each negative case where the
// check could otherwise pass by always saying "no".
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { findProcess, killOwnedTree, sleep } from "./proc.mjs";
import { REPO, ARTIFACTS, layout, instanceEnv, repoRequire, stamp, codeVersion } from "./instance.mjs";
import * as repoFiles from "./repo-files.mjs";
import { launchBrowser, Page } from "./cdp.mjs";
import { applicantResultCheck } from "../journeys/oa-approval.mjs";
import { WORKBENCH_APPS_EXPR, workbenchAppsCheck } from "../journeys/login-workbench.mjs";

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const log = (...a) => console.error("[verify-oa selftest]", ...a);

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** B2: .claude/skills is a junction (Windows) or symlink (POSIX) to a directory outside the repo. */
async function fxSyncJunction(tmp) {
  const repo = path.join(tmp, "b2-repo");
  const outside = path.join(tmp, "b2-outside");
  const src = path.join(repo, ".agents", "skills", "verify-oa");
  fs.mkdirSync(path.join(src, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(SCRIPTS, "sync-claude-copy.mjs"), path.join(src, "scripts", "sync-claude-copy.mjs"));
  fs.writeFileSync(path.join(src, "SKILL.md"), '---\nname: verify-oa\ndescription: "selftest fixture"\n---\n\n# fixture\n');
  fs.mkdirSync(path.join(outside, "verify-oa"), { recursive: true });
  const sentinel = path.join(outside, "verify-oa", "outside-sentinel.txt");
  fs.writeFileSync(sentinel, "must survive");
  fs.mkdirSync(path.join(repo, ".claude"), { recursive: true });
  const link = path.join(repo, ".claude", "skills");
  fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  const run = (args) => spawnSync(process.execPath, [path.join(src, "scripts", "sync-claude-copy.mjs"), ...args], { cwd: repo, encoding: "utf8", windowsHide: true });
  const check = run(["--check"]);
  const mirror = run([]);
  const survived = fs.existsSync(sentinel);
  const wroteOutside = fs.existsSync(path.join(outside, "verify-oa", "SKILL.md"));
  const said = (r) => (r.stdout + r.stderr).trim().split(/\r?\n/).slice(-1)[0];
  // remove the link itself before the temp dir is deleted, so nothing ever recurses through it
  try {
    fs.unlinkSync(link);
  } catch {
    fs.rmdirSync(link);
  }
  return {
    ok: survived && !wroteOutside && check.status !== 0 && mirror.status !== 0,
    detail: { checkExit: check.status, check: said(check), mirrorExit: mirror.status, mirror: said(mirror), sentinelSurvived: survived, wroteOutside },
  };
}

/** B3: an instance record whose start fingerprint is null must not be killed. */
async function fxNullFingerprint() {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true });
  await sleep(500);
  try {
    const r = killOwnedTree({ pid: child.pid, start: null, role: "selftest" });
    await sleep(1000);
    const alive = !!findProcess(child.pid);
    return { ok: alive, detail: { pid: child.pid, action: r.action, aliveAfterCleanup: alive } };
  } finally {
    try {
      child.kill();
    } catch {}
  }
}

/** M4: a .env with shared settings must not leak into the instance through dotenv or Next's env loader. */
async function fxDotenv(tmp) {
  const dir = path.join(tmp, "m4-checkout");
  fs.mkdirSync(dir, { recursive: true });
  const fake = {
    REDIS_URL: "redis://dotenv-fixture.invalid:6379",
    S3_BUCKET: "dotenv-fixture",
    LIVEKIT_URL: "wss://dotenv-fixture.invalid",
    COLLAB_PUBLIC_URL: "ws://shared-fixture.invalid:1234",
    REALTIME_PUBLIC_URL: "ws://shared-fixture.invalid:1235",
  };
  fs.writeFileSync(path.join(dir, ".env"), Object.entries(fake).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  const L = layout(9);
  const env = instanceEnv(L, "selftest-secret");
  const keys = Object.keys(fake);
  const pick = `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(keys)}.map((k) => [k, process.env[k] ?? null]))))`;
  const loaders = {
    dotenv: `require(${JSON.stringify(repoRequire.resolve("dotenv/config"))});`,
    "@next/env": `require(${JSON.stringify(createRequire(repoRequire.resolve("next/package.json")).resolve("@next/env"))}).loadEnvConfig(process.cwd(), true, { info() {}, error() {} });`,
  };
  const want = { COLLAB_PUBLIC_URL: `ws://127.0.0.1:${L.ports.collab}`, REALTIME_PUBLIC_URL: `ws://127.0.0.1:${L.ports.realtime}` };
  const seen = {};
  const bad = [];
  for (const [name, code] of Object.entries(loaders)) {
    const r = spawnSync(process.execPath, ["-e", code + pick], { cwd: dir, env, encoding: "utf8", windowsHide: true });
    if (r.status !== 0) throw new Error(`${name} probe failed: ${r.stderr}`);
    const vals = JSON.parse(r.stdout);
    seen[name] = vals;
    for (const k of ["REDIS_URL", "S3_BUCKET", "LIVEKIT_URL"]) if (vals[k]) bad.push(`${name}: ${k}=${vals[k]}`);
    for (const [k, v] of Object.entries(want)) if (vals[k] !== v) bad.push(`${name}: ${k}=${vals[k]}`);
  }
  return { ok: bad.length === 0, detail: { leaked: bad, seen } };
}

/** M5: the user edits next-env.d.ts after launch; a dist dir exists that this launch never created. */
async function fxRepoFiles(tmp) {
  const repo = path.join(tmp, "m5-checkout");
  const registryDir = path.join(repo, ".verify-instances");
  const stateDir = path.join(registryDir, "slot257");
  fs.mkdirSync(stateDir, { recursive: true });
  const distDir = ".next-verify-slot257";
  const ts0 = JSON.stringify({ compilerOptions: { strict: true }, include: ["next-env.d.ts", "**/*.ts", "**/*.tsx"] }, null, 2) + "\n";
  const env0 = '/// <reference types="next" />\n/// <reference types="next/image-types/global" />\n';
  const tsPath = path.join(repo, "tsconfig.json");
  const envPath = path.join(repo, "next-env.d.ts");
  fs.writeFileSync(tsPath, ts0);
  fs.writeFileSync(envPath, env0);
  const ctx = { repo, registryDir, stateDir, slot: 257, distDir, launchId: "selftest-launch" };
  repoFiles.beginRepoFiles(ctx);
  // what our dev server's typegen does
  const ts1 = JSON.stringify({ compilerOptions: { strict: true }, include: ["next-env.d.ts", "**/*.ts", "**/*.tsx", `${distDir}/types/**/*.ts`] }, null, 2) + "\n";
  fs.writeFileSync(tsPath, ts1);
  fs.writeFileSync(envPath, env0 + `import "./${distDir}/types/routes.d.ts";\n`);
  repoFiles.recordTypegen(ctx);
  // the user edits next-env.d.ts while the instance runs
  const userEnv = env0 + `import "./${distDir}/types/routes.d.ts";\n// user note: keep me\n`;
  fs.writeFileSync(envPath, userEnv);
  // a dist dir with the slot's name that this launch did not create
  const unowned = path.join(repo, distDir);
  fs.mkdirSync(unowned, { recursive: true });
  fs.writeFileSync(path.join(unowned, "unowned.txt"), "not ours");
  const report = { restored: [], removed: [], warnings: [] };
  repoFiles.endRepoFiles({ ...ctx, report });
  await repoFiles.removeOwnedDir(unowned, { ...ctx, report });
  const userEditKept = fs.readFileSync(envPath, "utf8") === userEnv;
  const tsRestored = fs.readFileSync(tsPath, "utf8") === ts0;
  const unownedKept = fs.existsSync(path.join(unowned, "unowned.txt"));
  return {
    ok: userEditKept && tsRestored && unownedKept && report.warnings.length >= 2,
    detail: { userEditKept, tsconfigRestored: tsRestored, unownedDirKept: unownedKept, restored: report.restored, removed: report.removed, warnings: report.warnings },
  };
}

/** M7: only the applicant's older notification for the same approval exists; the result notification is missing. */
async function fxOldNotification(tmp) {
  const Database = repoRequire("better-sqlite3");
  const db = new Database(path.join(tmp, "m7.db"));
  try {
    db.exec(`CREATE TABLE "Notification" (id TEXT PRIMARY KEY, userId TEXT NOT NULL, actorId TEXT, type TEXT NOT NULL, title TEXT NOT NULL, body TEXT, link TEXT, readAt TEXT, createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    const instanceId = "cselftestinstance00000001";
    const dev = "u_dev";
    const pm = "u_pm";
    const title = "verify-oa 通用审批 selftest";
    const ins = db.prepare(`INSERT INTO "Notification" (id, userId, actorId, type, title, body, link) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    ins.run("n_old", dev, dev, "approval", `孙浩 提交的「${title}」待你审批`, "审批节点：直属上级", `/oa/approvals/${instanceId}`);
    const sql = (s, p = []) => db.prepare(s).all(...p);
    const beforeIds = sql(`SELECT id FROM "Notification" WHERE userId=?`, [dev]).map((r) => r.id);
    const args = { sql, applicantId: dev, approverId: pm, instanceId, title, beforeIds };
    const onlyOld = applicantResultCheck(args);
    ins.run("n_new", dev, pm, "approval", `你的「${title}」已审批通过`, null, `/oa/approvals/${instanceId}`);
    const withResult = applicantResultCheck(args);
    return { ok: !onlyOld.ok && withResult.ok, detail: { onlyOldRow: { ok: onlyOld.ok, msg: onlyOld.msg }, positiveControl: { ok: withResult.ok, msg: withResult.msg } } };
  } finally {
    db.close();
  }
}

const RAIL = `<nav><a href="/work">工作台</a><a href="/messages">消息</a><a href="/oa">OA</a><a href="/pms">项目</a><a href="/docs">云文档</a><a href="/crm">CRM</a></nav>`;
const WIDGETS = `<section><div><div><h2>我的任务</h2></div></div><a href="/pms/tasks">全部</a><a href="/pms/tasks?task=t1">任务一</a><a href="/pms/tasks?task=t2">任务二</a></section>
<section><div><div><h2>待我审批</h2></div></div><a href="/oa/approvals/a1">审批一</a><a href="/oa/approvals/a2">审批二</a></section>
<section><div><div><h2>最近文档</h2></div></div><a href="/docs/d1">文档一</a><a href="/docs/d2">文档二</a></section>`;
const APPS = `<section><div><div><h2>工作空间应用</h2><span>右键可将常用模块固定到左侧导航栏</span></div></div><div class="grid">
<a href="/docs">云文档</a><a href="/oa/approvals">OA 办公</a><a href="/crm/customers">CRM</a><a href="/erp">ERP</a><a href="/finance/invoices">财务</a><a href="/wms/inventory">WMS</a><a href="/tms/orders">TMS</a><a href="/pms">项目管理</a></div></section>`;

/** M10: the 工作空间应用 section is removed while every other link on 工作台 stays. */
async function fxWorkbenchSection(tmp) {
  const port = await freePort();
  const b = await launchBrowser({ port, profileDir: path.join(tmp, "m10-profile"), logFile: path.join(tmp, "m10-browser.log") });
  const rec = { pid: b.pid, start: b.start ?? findProcess(b.pid)?.start ?? null, role: "selftest-browser" };
  let page;
  try {
    page = await Page.connect({ cdpPort: port, baseUrl: "http://127.0.0.1:9", evidenceDir: path.join(tmp, "m10-page") });
    const render = (html) => page.eval(`document.body.innerHTML = ${JSON.stringify(`<main>${html}</main>`)}; true`);
    await render(RAIL + WIDGETS + APPS);
    const full = workbenchAppsCheck(await page.eval(WORKBENCH_APPS_EXPR));
    await render(RAIL + WIDGETS);
    const cut = workbenchAppsCheck(await page.eval(WORKBENCH_APPS_EXPR));
    return { ok: full.ok && !cut.ok, detail: { sectionRemoved: { ok: cut.ok, msg: cut.msg }, positiveControl: { ok: full.ok, msg: full.msg } } };
  } finally {
    if (page) await page.close();
    for (let i = 0; i < 20 && findProcess(rec.pid); i++) await sleep(250);
    if (findProcess(rec.pid)) killOwnedTree(rec);
  }
}

/** m12: the browser dies while a CDP request is pending; the request must fail, not hang. */
async function fxCdpDisconnect(tmp) {
  const port = await freePort();
  const b = await launchBrowser({ port, profileDir: path.join(tmp, "m12-profile"), logFile: path.join(tmp, "m12-browser.log") });
  const rec = { pid: b.pid, start: b.start ?? findProcess(b.pid)?.start ?? null, role: "selftest-browser" };
  try {
    const page = await Page.connect({ cdpPort: port, baseUrl: "http://127.0.0.1:9", evidenceDir: path.join(tmp, "m12-page") });
    const pending = page.send("Runtime.evaluate", { expression: "new Promise(() => {})", awaitPromise: true });
    const t0 = Date.now();
    const kill = killOwnedTree(rec);
    const outcome = await Promise.race([
      pending.then(
        () => "resolved",
        (e) => `rejected: ${e.message}`,
      ),
      sleep(15_000).then(() => "still pending after 15s"),
    ]);
    const ms = Date.now() - t0;
    const next = await Promise.race([page.send("Runtime.evaluate", { expression: "1" }).then(() => "resolved", (e) => `rejected: ${e.message}`), sleep(5000).then(() => "still pending after 5s")]);
    return { ok: /^rejected: .*connection/.test(outcome) && /^rejected/.test(next), detail: { kill: kill.action, pendingRequest: outcome, afterMs: ms, nextRequest: next } };
  } finally {
    if (findProcess(rec.pid)) killOwnedTree(rec);
  }
}

const FIXTURES = [
  ["B2 sync-claude-copy: .claude/skills is a junction to a directory outside the repo", fxSyncJunction],
  ["B3 cleanup: the recorded start fingerprint is null", fxNullFingerprint],
  ["M4 env: .env carries a fake REDIS_URL, S3, LiveKit and shared public URLs", fxDotenv],
  ["M5 cleanup: next-env.d.ts edited after the snapshot; a dist dir this launch did not create", fxRepoFiles],
  ["M7 oa-approval: only the applicant's old notification for the instance exists", fxOldNotification],
  ["M10 login-workbench: the 工作空间应用 section is removed", fxWorkbenchSection],
  ["m12 cdp: the browser dies while a CDP request is pending", fxCdpDisconnect],
];

export async function selftest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verify-oa-selftest-"));
  const fixtures = [];
  try {
    for (const [name, fn] of FIXTURES) {
      const t0 = Date.now();
      let r;
      try {
        const res = await fn(tmp);
        r = { name, ok: !!res.ok, ms: Date.now() - t0, detail: res.detail };
      } catch (e) {
        r = { name, ok: false, ms: Date.now() - t0, error: String(e.stack || e) };
      }
      log(`${r.ok ? "PASS" : "FAIL"} ${name}`);
      fixtures.push(r);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
  const report = { ok: fixtures.every((f) => f.ok), passed: fixtures.filter((f) => f.ok).length, total: fixtures.length, scripts: path.relative(REPO, SCRIPTS).split(path.sep).join("/"), code: codeVersion(), at: new Date().toISOString(), fixtures };
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const file = path.join(ARTIFACTS, `selftest-${stamp()}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  report.evidence = file;
  return report;
}
