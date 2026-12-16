// 代码清单：页面路由、API 端点、Server Actions、导航入口、权限点及引用、Prisma 模型及读写点、
// 迁移、环境变量（配置开关）、定时器/调度、应用开关。只读源码，不连数据库。
// 产出 data/inventory.json 与 data/inventory-*.csv
// 用法：node feature-inventory/scripts/inventory.mjs
import { readFileSync } from "node:fs";
import path from "node:path";
import { ROOT, FEATURES, trackedFiles, featureOf, writeJson, writeText } from "./lib.mjs";

const all = trackedFiles();
const read = (f) => readFileSync(path.join(ROOT, f), "utf8");
const codeFiles = all.filter((f) => /\.(ts|tsx|mts|mjs)$/.test(f) && !f.startsWith("src/generated/") && !f.endsWith(".d.ts"));
const prodFiles = codeFiles.filter((f) => f.startsWith("src/") || f.startsWith("server/") || f.startsWith("scripts/") || f.startsWith("prisma/seed/"));
const prodSrc = new Map(prodFiles.map((f) => [f, read(f)]));
const testSrc = new Map(codeFiles.filter((f) => f.startsWith("tests/") || /\.test\.tsx?$/.test(f)).map((f) => [f, read(f)]));

const toRoute = (f, file) =>
  "/" +
  f
    .replace(/^src\/app\//, "")
    .replace(new RegExp(`/?${file}$`), "")
    .split("/")
    .filter((s) => s && !/^\(.*\)$/.test(s))
    .join("/");

// ---- 页面 ----
const pages = all
  .filter((f) => /^src\/app\/.*page\.tsx$/.test(f))
  .map((f) => {
    const t = read(f);
    const perms = [...t.matchAll(/requirePermission\(\s*"([^"]+)"/g)].map((m) => m[1]);
    const app = [...t.matchAll(/requireApp\w*\(\s*"([^"]+)"|isAppEnabled\(\s*"([^"]+)"/g)].map((m) => m[1] ?? m[2]);
    return { route: toRoute(f, "page.tsx"), file: f, feature: featureOf(f), requirePermission: perms, appCheck: app, auth: /requireUser|requirePermission|getCurrentUser/.test(t) };
  })
  .sort((a, b) => a.route.localeCompare(b.route));

// 布局层面的模块守卫（layout.tsx 里的 requireModule 等）
const layouts = all
  .filter((f) => /^src\/app\/.*layout\.tsx$/.test(f))
  .map((f) => ({ route: toRoute(f, "layout.tsx"), file: f, guards: [...read(f).matchAll(/(require\w+|isAppEnabled)\(\s*"([^"]+)"/g)].map((m) => `${m[1]}(${m[2]})`) }));

// ---- API ----
const apis = all
  .filter((f) => /^src\/app\/api\/.*route\.ts$/.test(f))
  .map((f) => {
    const t = read(f);
    const methods = [...t.matchAll(/export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g)].map((m) => m[1]);
    for (const m of t.matchAll(/export\s*\{([^}]+)\}/g)) for (const n of m[1].split(",").map((s) => s.trim().split(/\s+as\s+/).pop())) if (/^(GET|POST|PUT|PATCH|DELETE)$/.test(n)) methods.push(n);
    return { route: toRoute(f, "route.ts"), file: f, feature: featureOf(f), methods: [...new Set(methods)], loc: t.split("\n").filter((l) => l.trim()).length };
  })
  .sort((a, b) => a.route.localeCompare(b.route));

// ---- 客户端调用了哪些 API（静态字符串引用，近似值）----
const apiRefCount = Object.fromEntries(apis.map((a) => [a.route, 0]));
const apiPatterns = apis.map((a) => ({ route: a.route, re: new RegExp(a.route.replace(/\[\.\.\.[^\]]+\]/g, "[^`\"'\\s]+").replace(/\[[^\]]+\]/g, "(\\$\\{[^}]+\\}|[^/`\"'\\s]+)").replace(/\//g, "\\/") + "(?:[?`\"'/])") }));
// 调用方语料：除 API 路由自身与测试外的全部已跟踪代码（含 mobile/ desktop/ 原生壳与桥接脚本）
const callerCorpus = all
  .filter((f) => /\.(ts|tsx|mts|mjs|js|cjs|java|kt|rs|sh|ps1|html)$/.test(f) && !f.startsWith("src/app/api/") && !f.startsWith("tests/") && !f.startsWith("src/generated/") && !/\.test\./.test(f) && !f.includes("/www/"))
  .map((f) => [f, read(f)]);
for (const [f, t] of callerCorpus) {
  for (const p of apiPatterns) if (p.re.test(t)) apiRefCount[p.route]++;
}
for (const a of apis) a.staticCallers = apiRefCount[a.route];

// ---- Server Actions ----
const actions = [];
for (const [f, t] of prodSrc) {
  if (!/^\s*["']use server["']/m.test(t.slice(0, 400))) continue;
  const names = [...t.matchAll(/export\s+async\s+function\s+(\w+)/g)].map((m) => m[1]);
  actions.push({ file: f, feature: featureOf(f), count: names.length, names });
}

// ---- 导航入口（静态 href 字面量）----
const NAV_FILES = ["src/lib/nav.ts", "src/components/shell/app-rail.tsx", "src/components/shell/command-palette.tsx", "src/lib/permissions.ts", "src/app/(app)/me/me-links.ts", "src/components/mobile/module-entries.tsx", "src/components/mobile/mobile-tab-bar.tsx", "src/components/mobile/mobile-more.tsx", "src/components/settings/settings-nav.tsx", "src/app/(app)/work/page.tsx"];
const navHrefs = {};
for (const f of NAV_FILES) {
  try {
    for (const m of read(f).matchAll(/href:\s*"(\/[^"?#]*)/g)) (navHrefs[m[1]] ??= new Set()).add(f);
  } catch {}
}
const pageRoutes = pages.map((p) => p.route);
const routeRe = (r) => new RegExp("^" + r.replace(/\[[^\]]+\]/g, "[^/]+") + "$");
const anyLinkTo = (route, self) => {
  // 任意生产文件中出现的字面链接（href="/x"、router.push("/x")、`/x/${id}` 等）
  const pat = new RegExp("[`\"']" + route.replace(/\[[^\]]+\]/g, "(\\$\\{[^}]+\\}|[^/`\"'\\s]+)").replace(/\//g, "\\/") + "(?:[?#`\"']|$)");
  let n = 0;
  for (const [f, t] of prodSrc) if (f !== self && pat.test(t)) n++;
  return n;
};
for (const p of pages) {
  p.navEntry = Object.entries(navHrefs)
    .filter(([h]) => routeRe(p.route).test(h))
    .flatMap(([, s]) => [...s]);
  p.linkingFiles = anyLinkTo(p.route, p.file);
}

// ---- 权限点 ----
const permText = read("src/lib/permissions.ts");
const permKeys = [...new Set([...permText.matchAll(/key:\s*"([a-z_]+:[a-z_]+)"/g)].map((m) => m[1]))];
const permissions = permKeys.map((k) => {
  let files = 0;
  for (const [f, t] of prodSrc) if (f !== "src/lib/permissions.ts" && t.includes(`"${k}"`)) files++;
  let tests = 0;
  for (const [, t] of testSrc) if (t.includes(`"${k}"`)) tests++;
  return { key: k, module: k.split(":")[0], prodFiles: files, testFiles: tests };
});

// ---- Prisma 模型 ----
const schema = read("prisma/schema.prisma");
const modelOwner = new Map();
for (const f of FEATURES) for (const m of f.models) modelOwner.set(m, f.id);
const models = [...schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)].map((m) => {
  const name = m[1];
  const body = m[2];
  const fields = body.split("\n").filter((l) => /^\s+\w+\s+\S/.test(l) && !/^\s+@@/.test(l)).length;
  const acc = name[0].toLowerCase() + name.slice(1);
  const reRead = new RegExp(`\\.${acc}\\.(findMany|findFirst|findUnique|findFirstOrThrow|findUniqueOrThrow|count|aggregate|groupBy)\\b`, "g");
  const reWrite = new RegExp(`\\.${acc}\\.(create|createMany|createManyAndReturn|update|updateMany|upsert|delete|deleteMany)\\b`, "g");
  let reads = 0;
  let writes = 0;
  const feats = new Set();
  for (const [f, t] of prodSrc) {
    if (f.startsWith("prisma/seed/")) continue;
    const r = t.match(reRead)?.length ?? 0;
    const w = t.match(reWrite)?.length ?? 0;
    if (r || w) feats.add(featureOf(f));
    reads += r;
    writes += w;
  }
  let seedWrites = 0;
  for (const [f, t] of prodSrc) if (f.startsWith("prisma/seed/")) seedWrites += t.match(reWrite)?.length ?? 0;
  const relationOnly = reads + writes === 0 && new RegExp(`\\b${acc}s?\\b|\\b${name}\\b`).test([...prodSrc.values()].join("\n"));
  return { name, owner: modelOwner.get(name) ?? "unassigned", fields, readSites: reads, writeSites: writes, seedWrites, accessedFrom: [...feats].sort(), relationOnly };
});

// ---- 迁移 ----
const migrations = all
  .filter((f) => /^desktop\/migrations\/\d+.*\.sql$/.test(f))
  .map((f) => {
    const t = read(f);
    const created = [...t.matchAll(/CREATE TABLE "?(\w+)"?/g)].map((m) => m[1]);
    const altered = [...new Set([...t.matchAll(/ALTER TABLE "?(\w+)"?/g)].map((m) => m[1]))];
    return { file: f, created, altered, lines: t.split("\n").length };
  });

// ---- 环境变量 / 配置开关 ----
const envUse = {};
for (const [f, t] of prodSrc) {
  for (const m of t.matchAll(/process\.env\.([A-Z0-9_]+)|process\.env\[["']([A-Z0-9_]+)["']\]|\benv\(["']([A-Z0-9_]+)["']\)/g)) {
    const k = m[1] ?? m[2] ?? m[3];
    (envUse[k] ??= { files: new Set(), features: new Set() }).files.add(f);
    envUse[k].features.add(featureOf(f));
  }
}
for (const f of ["next.config.ts", "prisma.config.ts", "docker-compose.yml", "deploy/docker-compose.yml", "Dockerfile", "scripts/docker/entrypoint.sh"]) {
  try {
    for (const m of read(f).matchAll(/process\.env\.([A-Z0-9_]+)|\$\{?([A-Z][A-Z0-9_]{2,})\}?|^\s*-?\s*([A-Z][A-Z0-9_]{2,})[:=]/gm)) {
      const k = m[1] ?? m[2] ?? m[3];
      if (!k) continue;
      (envUse[k] ??= { files: new Set(), features: new Set() }).files.add(f);
      envUse[k].features.add(featureOf(f));
    }
  } catch {}
}
const envExample = new Set([...read(".env.example").matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]));
const env = Object.entries(envUse)
  .map(([k, v]) => ({ name: k, files: v.files.size, features: [...v.features].sort(), documented: envExample.has(k), public: k.startsWith("NEXT_PUBLIC_") }))
  .sort((a, b) => a.name.localeCompare(b.name));

// ---- 应用开关 ----
const modules = [...permText.matchAll(/\{\s*key:\s*"(\w+)",\s*name:\s*"([^"]+)"/g)].map((m) => ({ key: m[1], name: m[2] }));
const pluginDefaultOff = [...permText.matchAll(/key:\s*"(\w+)",[\s\S]{0,400}?defaultEnabled:\s*false/g)].map((m) => m[1]);

// ---- 定时器 / 调度 ----
const timers = [];
for (const [f, t] of prodSrc) {
  const n = (t.match(/setInterval\(/g) ?? []).length;
  const sched = /schedul|cron/i.test(path.basename(f));
  if (n || sched) timers.push({ file: f, feature: featureOf(f), setInterval: n, client: /^\s*["']use client["']/m.test(t.slice(0, 200)) });
}

// ---- 兼容层 / 旧版变体 ----
const legacy = [];
for (const [f, t] of prodSrc) {
  const n = (t.match(/\blegacy\w*|\bLEGACY_\w+|兼容|旧版/g) ?? []).length;
  if (n >= 3) legacy.push({ file: f, feature: featureOf(f), hits: n });
}
legacy.sort((a, b) => b.hits - a.hits);

const out = { pages, layouts, apis, actions, navHrefs: Object.fromEntries(Object.entries(navHrefs).map(([k, v]) => [k, [...v]])), permissions, models, migrations, env, modules, pluginDefaultOff, timers, legacy };
writeJson("inventory.json", out);

const csv = (rows, cols) => [cols.join(","), ...rows.map((r) => cols.map((c) => JSON.stringify(Array.isArray(r[c]) ? r[c].join(" ") : (r[c] ?? ""))).join(","))].join("\n") + "\n";
writeText("inventory-pages.csv", csv(pages, ["route", "feature", "file", "requirePermission", "appCheck", "navEntry", "linkingFiles"]));
writeText("inventory-apis.csv", csv(apis, ["route", "feature", "methods", "loc", "staticCallers", "file"]));
writeText("inventory-models.csv", csv(models, ["name", "owner", "fields", "readSites", "writeSites", "seedWrites", "accessedFrom", "relationOnly"]));
writeText("inventory-permissions.csv", csv(permissions, ["key", "module", "prodFiles", "testFiles"]));
writeText("inventory-env.csv", csv(env, ["name", "files", "features", "documented", "public"]));
console.log(`pages=${pages.length} apis=${apis.length} actionFiles=${actions.length} actions=${actions.reduce((s, a) => s + a.count, 0)} perms=${permissions.length} models=${models.length} migrations=${migrations.length} env=${env.length} timers=${timers.length}`);
