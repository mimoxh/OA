// 量化基线：在当前检出上采集文件 / 路由 / Action 数、构建耗时、客户端 JS 与 gzip 体积、关键页面与接口的响应时间，写进 baseline/<标签>.json。
// 用法（仓库根目录）：
//   node .scratch/oa-5tasks/collect-baseline.mjs static  <标签>
//   node .scratch/oa-5tasks/collect-baseline.mjs build   <标签> [次数，默认 3]
//   node .scratch/oa-5tasks/collect-baseline.mjs runtime <标签>          先跑 build：用它留下的生产构建
//   node .scratch/oa-5tasks/collect-baseline.mjs compare <标签> <标签>   输出对比表
// 构建产物在 .next-baseline（已被 .gitignore 忽略），数据库、附件和密钥都是本次运行临时生成的，不碰 .next、开发库和运行中的实例。
// 首行数据上方的控件数由 tests/oa-5tasks/cdp/project-topbar.mjs 在浏览器里数，见 baseline.md。
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { SignJWT } from "jose";
import { codeFiles, duplicateFunctions, unreferencedExports } from "../../tests/oa-5tasks/static-scan.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const DIST = path.join(ROOT, ".next-baseline");
const PORT = 3590;
const [command, label, extra] = process.argv.slice(2);

const outFile = (name) => path.join(HERE, "baseline", `${name}.json`);
const load = (name) => (fs.existsSync(outFile(name)) ? JSON.parse(fs.readFileSync(outFile(name), "utf8")) : {});
const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 }).trim();
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const loadAverage = () => Number(os.loadavg()[0].toFixed(1));
const quantile = (list, q) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * q))];

function save(section, data) {
  const all = { ...load(label), sha: git("rev-parse", "HEAD"), [section]: { at: new Date().toISOString(), ...data } };
  fs.mkdirSync(path.dirname(outFile(label)), { recursive: true });
  fs.writeFileSync(outFile(label), JSON.stringify(all, null, 2) + "\n");
  console.log(JSON.stringify(data, null, 2));
}

// ── 静态 ──

function collectStatic() {
  const tracked = git("ls-files", "-z").split("\0").filter(Boolean);
  const files = codeFiles(ROOT);
  const src = files.filter((f) => f.startsWith("src/"));
  const count = (file, pattern) => [...read(file).matchAll(pattern)].length;
  const sum = (list, value) => list.reduce((n, f) => n + value(f), 0);
  const actionFiles = src.filter((f) => /^\s*["']use server["']/.test(read(f)));
  const apiRoutes = src.filter((f) => /^src\/app\/api\/.*\/route\.ts$/.test(f));
  save("static", {
    trackedFiles: tracked.length,
    srcFiles: src.length,
    srcLines: sum(src, (f) => count(f, /^.*\S.*$/gm)),
    pages: src.filter((f) => /^src\/app\/(.*\/)?page\.tsx$/.test(f)).length,
    apiRoutes: apiRoutes.length,
    apiMethods: sum(apiRoutes, (f) => count(f, /^export\s+(?:async\s+function|const)\s+(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/gm)),
    serverActionFiles: actionFiles.length,
    serverActions: sum(actionFiles, (f) => count(f, /^export\s+async\s+function\b/gm)),
    unreferencedExports: unreferencedExports(ROOT, files).map((e) => `${e.file} ${e.name}`),
    duplicateFunctionGroups: duplicateFunctions(ROOT, files).length,
  });
}

// ── 构建 ──

/** 只用本次临时的数据库、目录和密钥；共享服务一律不配 */
const isolatedEnv = (dir) => ({
  ...process.env,
  NEXT_DIST_DIR: path.basename(DIST),
  NEXT_TELEMETRY_DISABLED: "1",
  DATABASE_URL: `file:${path.join(dir, "oa.db")}`,
  ATTACHMENT_DIR: path.join(dir, "attachments"),
  STORAGE_DRIVER: "local",
  STORAGE_LOCAL_DIR: path.join(dir, "uploads"),
  AUTH_SECRET: randomBytes(32).toString("hex"),
  SESSION_COOKIE_NAME: "oa_session_baseline",
  SESSION_COOKIE_SECURE: "false",
  REDIS_URL: "",
  S3_BUCKET: "",
  REALTIME_INTERNAL_URL: "http://127.0.0.1:9",
});
const bin = (pkg, file) => path.join(ROOT, "node_modules", pkg, file);
const NEXT = bin("next", "dist/bin/next");
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "oa-baseline-"));

function assetBytes(ext) {
  const files = fs.readdirSync(path.join(DIST, "static"), { recursive: true }).filter((f) => f.endsWith(ext));
  const buffers = files.map((f) => fs.readFileSync(path.join(DIST, "static", f)));
  return { files: files.length, bytes: buffers.reduce((n, b) => n + b.length, 0), gzipBytes: buffers.reduce((n, b) => n + gzipSync(b).length, 0) };
}

function collectBuild(runs) {
  const seconds = [];
  const loads = [];
  for (let i = 0; i < runs; i++) {
    fs.rmSync(DIST, { recursive: true, force: true });
    const dir = tempDir();
    loads.push(loadAverage());
    const started = performance.now();
    try {
      execFileSync(process.execPath, [NEXT, "build"], { cwd: ROOT, env: isolatedEnv(dir), stdio: ["ignore", "ignore", "inherit"] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    seconds.push(Number(((performance.now() - started) / 1000).toFixed(1)));
    console.error(`第 ${i + 1}/${runs} 次：${seconds.at(-1)} 秒`);
  }
  save("build", {
    secondsMedian: quantile(seconds, 0.5),
    seconds,
    loadBefore: loads,
    cpus: os.cpus().length,
    routes: Object.keys(JSON.parse(fs.readFileSync(path.join(DIST, "app-path-routes-manifest.json"), "utf8"))).length,
    clientJs: assetBytes(".js"),
    css: assetBytes(".css"),
  });
}

// ── 响应时间 ──

async function collectRuntime() {
  if (!fs.existsSync(path.join(DIST, "BUILD_ID"))) throw new Error("没有生产构建：先跑 build");
  const dir = tempDir();
  const env = isolatedEnv(dir);
  const node = (args) => execFileSync(process.execPath, args, { cwd: ROOT, env, stdio: "ignore" });
  node([bin("prisma", "build/index.js"), "db", "push"]);
  for (const seed of ["index", "im"]) node([bin("tsx", "dist/cli.mjs"), `prisma/seed/${seed}.ts`]);
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(path.join(dir, "oa.db"), { readonly: true });
  const one = (sql) => db.prepare(sql).get().id;
  const project = one(`SELECT id FROM Project WHERE code = 'PRJ0001'`);
  const task = one(`SELECT id FROM Task WHERE projectId = '${project}' ORDER BY no LIMIT 1`);
  const user = one(`SELECT id FROM User WHERE email = 'admin@demo.com'`);
  db.close();

  const now = Math.floor(Date.now() / 1000);
  const session = await new SignJWT({ userId: user, at: now }).setProtectedHeader({ alg: "HS256" }).setIssuedAt(now).setExpirationTime(now + 3600).sign(new TextEncoder().encode(env.AUTH_SECRET));
  const base = `http://127.0.0.1:${PORT}`;
  const headers = { Cookie: `${env.SESSION_COOKIE_NAME}=${session}`, "Content-Type": "application/json" };
  const query = (body) => ["/api/base/pms/task/query", { method: "POST", body: JSON.stringify({ scope: { projectId: project }, limit: 50, ...body }) }];
  const targets = {
    "项目页": [`/pms/projects/${project}`],
    "任务中心": ["/pms/tasks"],
    "工作台": ["/work"],
    "AI 协作中心": ["/studio"],
    "CRM 概览": ["/crm"],
    "任务表结构": ["/api/base/pms/task"],
    "任务表查询（本项目全部）": query({}),
    "任务表查询（本项目进行中）": query({ filters: [{ propertyId: "sys_status", operator: "equals", value: "IN_PROGRESS" }] }),
    "任务附件列表": [`/api/pms/tasks/${task}/attachments`],
  };

  const server = spawn(process.execPath, [NEXT, "start", "-p", String(PORT), "-H", "127.0.0.1"], { cwd: ROOT, env, stdio: "ignore" });
  try {
    for (let tries = 0; !(await fetch(`${base}/login`).catch(() => null))?.ok; tries++) {
      if (tries > 200 || server.exitCode !== null) throw new Error("生产服务没有起来");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const loadBefore = loadAverage();
    const results = {};
    for (const [name, [url, init]] of Object.entries(targets)) {
      const times = [];
      let body = "";
      for (let i = 0; i < 25; i++) {
        const started = performance.now();
        const res = await fetch(base + url, { redirect: "manual", headers, ...init });
        body = await res.text();
        if (res.status !== 200) throw new Error(`${name} 返回 ${res.status}`);
        if (i >= 5) times.push(performance.now() - started); // 前 5 次预热
      }
      const scripts = [...new Set([...body.matchAll(/\/_next\/(static\/[^"'\\?]+\.js)/g)].map((m) => m[1]))].map((f) => fs.readFileSync(path.join(DIST, f)));
      results[name] = {
        medianMs: Number(quantile(times, 0.5).toFixed(1)),
        p95Ms: Number(quantile(times, 0.95).toFixed(1)),
        bytes: Buffer.byteLength(body),
        ...(scripts.length ? { pageJsGzipBytes: scripts.reduce((n, b) => n + gzipSync(b).length, 0) } : {}),
      };
    }
    save("runtime", { samples: 20, loadBefore, results });
  } finally {
    server.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ── 对比 ──

function compare(before, after) {
  const flat = (o, prefix = "") =>
    Object.entries(o ?? {}).flatMap(([k, v]) => {
      if (["at", "seconds", "loadBefore", "cpus", "samples"].includes(k)) return [];
      if (Array.isArray(v)) return [[prefix + k, v.length]];
      return v && typeof v === "object" ? flat(v, `${prefix}${k} · `) : typeof v === "number" ? [[prefix + k, v]] : [];
    });
  const [a, b] = [before, after].map((name) => new Map(flat(load(name))));
  const change = (x, y) => (x === undefined || y === undefined ? "—" : `${y - x >= 0 ? "+" : ""}${Number((y - x).toFixed(1))}${x ? `（${(((y - x) / x) * 100).toFixed(1)}%）` : ""}`);
  console.log(`| 指标 | ${before} | ${after} | 变化 |\n|---|---:|---:|---:|`);
  for (const key of new Set([...a.keys(), ...b.keys()])) console.log(`| ${key} | ${a.get(key) ?? "—"} | ${b.get(key) ?? "—"} | ${change(a.get(key), b.get(key))} |`);
}

const commands = { static: collectStatic, build: () => collectBuild(Number(extra ?? 3)), runtime: collectRuntime, compare: () => compare(label, extra) };
if (!commands[command] || !label) {
  console.error("用法：collect-baseline.mjs static|build|runtime <标签> 或 compare <标签> <标签>");
  process.exit(2);
}
await commands[command]();
