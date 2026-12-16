// 改造前后的静态对比（不受机器负载影响的指标）。
// 先对每棵工作树跑：FI_ROOT=<树> FI_DATA=<目录> node static-graph.mjs && node inventory.mjs
// 用法：node compare.mjs <标签>=<工作树>:<数据目录> ...   第一个为基线
// 输出 Markdown 表到 stdout，并把 JSON 写到 FI_COMPARE_OUT（若设置）
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";

const CODE = /\.(ts|tsx|mts|mjs|js|cjs|css|sql)$/;
function metrics(root, data) {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 })
    .split("\0")
    .filter((f) => f && !f.startsWith("feature-inventory/") && existsSync(path.join(root, f)));
  const nonEmpty = (f) => readFileSync(path.join(root, f), "utf8").split("\n").filter((l) => l.trim()).length;
  const sum = (pred) => files.filter((f) => CODE.test(f) && pred(f)).reduce((s, f) => s + nonEmpty(f), 0);
  const inv = JSON.parse(readFileSync(path.join(data, "inventory.json"), "utf8"));
  const deps = JSON.parse(readFileSync(path.join(data, "deps-usage.json"), "utf8"));
  const dead = JSON.parse(readFileSync(path.join(data, "dead-files.json"), "utf8"));
  const unused = JSON.parse(readFileSync(path.join(data, "unused-exports.json"), "utf8"));
  const nav = readFileSync(path.join(root, "src/lib/nav.ts"), "utf8").match(/^\s{4}key: "/gm)?.length ?? 0;
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  return {
    trackedFiles: files.length,
    srcFiles: files.filter((f) => f.startsWith("src/") && !f.startsWith("src/generated/")).length,
    srcLoc: sum((f) => f.startsWith("src/") && !f.startsWith("src/generated/")),
    serverAndScriptsLoc: sum((f) => f.startsWith("server/") || f.startsWith("scripts/") || f.startsWith("prisma/seed/")),
    testFiles: files.filter((f) => f.startsWith("tests/") && f.endsWith(".test.ts")).length,
    testLoc: sum((f) => f.startsWith("tests/")),
    pages: inv.pages.length,
    apis: inv.apis.length,
    serverActionExports: inv.actions.reduce((s, a) => s + a.count, 0),
    navModules: nav,
    permissions: inv.permissions.length,
    prismaModels: inv.models.length,
    envVars: inv.env.length,
    dependencies: Object.keys(pkg.dependencies ?? {}).length + Object.keys(pkg.devDependencies ?? {}).length,
    depsWithoutProdImport: deps.filter((d) => !d.dev && d.prodFiles === 0).length,
    deadFiles: dead.dead.length,
    strictUnusedExports: unused.filter((u) => u.localRefs === 0 && !u.usedByTests).length,
  };
}

const runs = process.argv.slice(2).map((a) => {
  const [label, rest] = a.split("=");
  const [root, data] = rest.split(":");
  return { label, m: metrics(root, data) };
});
const keys = Object.keys(runs[0].m);
let md = `| 指标 | ${runs.map((r) => r.label).join(" | ")} |\n|---|${runs.map(() => "---:").join("|")}|\n`;
for (const k of keys) {
  const base = runs[0].m[k];
  md += `| ${k} | ${runs.map((r, i) => (i === 0 ? String(base) : `${r.m[k]} (${r.m[k] - base >= 0 ? "+" : ""}${r.m[k] - base})`)).join(" | ")} |\n`;
}
process.stdout.write(md);
if (process.env.FI_COMPARE_OUT) writeFileSync(process.env.FI_COMPARE_OUT, JSON.stringify(runs, null, 2) + "\n");
