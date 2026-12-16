// 汇总各数据源，生成功能登记表：data/registry.json、../registry.md、data/coupling.md、data/dead-code.md
// 依赖先运行 static-graph.mjs、inventory.mjs、git-churn.mjs。人工评估（候选动作、置信度、重叠、理由）在 ../assessments.json。
// 用法：node feature-inventory/scripts/registry.mjs
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { FI_DIR, FEATURES, trackedFiles, featureOf, loc, readJson, writeJson, writeText, CODE_RE, BASELINE } from "./lib.mjs";

const graph = readJson("import-graph.json");
const coupling = readJson("coupling.json");
const dead = readJson("dead-files.json");
const unused = readJson("unused-exports.json");
const inv = readJson("inventory.json");
const churn = readJson("churn-features.json");
const usagePath = path.join(FI_DIR, "data", "usage.json");
const usage = existsSync(usagePath) ? JSON.parse(readFileSync(usagePath, "utf8")) : null;
const assess = existsSync(path.join(FI_DIR, "assessments.json")) ? JSON.parse(readFileSync(path.join(FI_DIR, "assessments.json"), "utf8")) : {};

const files = trackedFiles();
const ids = [...FEATURES.map((f) => f.id), "tests", "other"];
const stat = Object.fromEntries(ids.map((id) => [id, { files: 0, codeFiles: 0, loc: 0, assets: 0 }]));
for (const f of files) {
  const id = featureOf(f);
  if (!stat[id]) continue;
  stat[id].files++;
  if (CODE_RE.test(f)) {
    stat[id].codeFiles++;
    stat[id].loc += loc(f);
  } else stat[id].assets++;
}

// 测试：直接 import 该功能文件的测试文件；测试行数按“该测试 import 最多的功能”归属
const testImports = new Map();
for (const [from, to] of graph.edgeList) {
  if (!from.startsWith("tests/") && !/\.test\.tsx?$/.test(from)) continue;
  const id = featureOf(to);
  if (!testImports.has(from)) testImports.set(from, {});
  testImports.get(from)[id] = (testImports.get(from)[id] ?? 0) + 1;
}
const testFilesBy = Object.fromEntries(ids.map((id) => [id, new Set()]));
const testLocBy = Object.fromEntries(ids.map((id) => [id, 0]));
for (const [t, m] of testImports) {
  for (const id of Object.keys(m)) testFilesBy[id]?.add(t);
  const primary = Object.entries(m)
    .filter(([id]) => !["common", "tests", "other"].includes(id))
    .sort((a, b) => b[1] - a[1])[0]?.[0];
  if (primary && testLocBy[primary] !== undefined) testLocBy[primary] += loc(t);
}

const fanIn = (id) => Object.entries(coupling).reduce((s, [a, m]) => s + (a !== id && a !== "tests" ? (m[id] ?? 0) : 0), 0);
const dependents = (id) =>
  Object.entries(coupling)
    .filter(([a, m]) => a !== id && !["tests", "inventory"].includes(a) && m[id])
    .sort((x, y) => y[1][id] - x[1][id])
    .map(([a, m]) => `${a}(${m[id]})`);
const dependsOn = (id) =>
  Object.entries(coupling[id] ?? {})
    .filter(([b]) => !["common", "other"].includes(b))
    .sort((x, y) => y[1] - x[1])
    .map(([b, n]) => `${b}(${n})`);

const rows = FEATURES.map((f) => {
  const id = f.id;
  const pages = inv.pages.filter((p) => p.feature === id);
  const apis = inv.apis.filter((a) => a.feature === id);
  const actions = inv.actions.filter((a) => a.feature === id).reduce((s, a) => s + a.count, 0);
  const models = inv.models.filter((m) => m.owner === id);
  const perms = inv.permissions.filter((p) => p.module === id);
  const ch = churn.features[id] ?? { commits: 0, fixCommits: 0, churn: 0, last: "-", first: "-", commits7d: 0, authors: {} };
  const deadFiles = dead.dead.filter((d) => d.feature === id);
  const unusedEx = unused.filter((u) => u.feature === id && u.localRefs === 0 && !u.usedByTests);
  const a = assess[id] ?? {};
  return {
    id,
    group: f.group,
    name: f.name,
    duty: f.duty,
    entries: pages.map((p) => p.route),
    navEntries: [...new Set(pages.flatMap((p) => p.navEntry))].length,
    files: stat[id].files,
    codeFiles: stat[id].codeFiles,
    loc: stat[id].loc,
    pages: pages.length,
    apis: apis.length,
    apisNoStaticCaller: apis.filter((x) => x.staticCallers === 0).map((x) => x.route),
    serverActions: actions,
    models: models.map((m) => m.name),
    modelsNoAccess: models.filter((m) => m.readSites + m.writeSites === 0).map((m) => m.name),
    permissions: perms.map((p) => p.key),
    fanIn: fanIn(id),
    dependents: dependents(id),
    dependsOn: dependsOn(id),
    testFiles: testFilesBy[id].size,
    testLoc: testLocBy[id],
    commits: ch.commits,
    fixCommits: ch.fixCommits,
    commits7d: ch.commits7d,
    churn: ch.churn,
    first: ch.first,
    last: ch.last,
    authors: ch.authors,
    deadFiles: deadFiles.map((d) => d.file),
    unusedExports: unusedEx.length,
    usage: usage?.features?.[id] ?? "无数据",
    overlap: a.overlap ?? "",
    action: a.action ?? "待评估",
    confidence: a.confidence ?? "",
    rationale: a.rationale ?? "",
  };
});
writeJson("registry.json", { baseline: BASELINE, generatedFrom: ["import-graph.json", "coupling.json", "inventory.json", "churn-features.json", "dead-files.json", "unused-exports.json", "usage.json?", "../assessments.json"], rows, otherStats: { tests: stat.tests, other: stat.other } });

// ---- registry.md ----
const esc = (s) => String(s).replace(/\|/g, "\\|").replace(/\n/g, " ");
const short = (arr, n = 4) => (arr.length > n ? `${arr.slice(0, n).join(", ")} …(+${arr.length - n})` : arr.join(", "));
const tot = rows.reduce((s, r) => ({ loc: s.loc + r.loc, pages: s.pages + r.pages, apis: s.apis + r.apis, models: s.models + r.models.length, actions: s.actions + r.serverActions }), { loc: 0, pages: 0, apis: 0, models: 0, actions: 0 });
let md = `# OA 功能登记表\n\n> 由 \`feature-inventory/scripts/run-all.sh\` 生成，基线 \`${BASELINE}\`。数字均为静态测量；**使用证据一栏全部为「无数据」**：本机拿不到生产库与日志，采集脚本见 \`feature-inventory/scripts/prod/prod-collect.sh\`。\n>\n> 列说明：LOC=非空行（代码文件，含 css/sql/rs 等）；页/API/SA=页面路由数/API 端点数/Server Action 导出数；表=拥有的 Prisma 模型数；入度=其他功能 import 本功能文件的边数；测试=直接 import 本功能的测试文件数（括号内为按主归属计的测试行数）；提交/修复=触及该功能的提交数/其中 fix 类提交数（全部历史 ${churn.totalCommits} 个提交，${churn.features.tests ? "" : ""}统计到基线）；最近=最后修改日期。\n\n`;
md += `合计（不含 tests/other）：${rows.length} 个功能，${tot.loc} 行，${tot.pages} 个页面，${tot.apis} 个 API，${tot.actions} 个 Server Action，${tot.models} 张表。\n\n`;
md += `| 功能 | 大类 | 职责 | 入口(页面路由) | LOC | 页/API/SA | 表 | 入度 | 依赖于 | 被依赖 | 测试 | 提交/修复/近7天 | 最近 | 使用证据 | 重叠 | 候选动作 | 置信度 |\n|---|---|---|---|---:|---|---:|---:|---|---|---|---|---|---|---|---|---|\n`;
for (const r of rows) {
  md += `| **${esc(r.name)}** \`${r.id}\` | ${r.group} | ${esc(r.duty)} | ${esc(short(r.entries, 3)) || "—"} | ${r.loc} | ${r.pages}/${r.apis}/${r.serverActions} | ${r.models.length} | ${r.fanIn} | ${esc(short(r.dependsOn, 3))} | ${esc(short(r.dependents, 3))} | ${r.testFiles} (${r.testLoc}) | ${r.commits}/${r.fixCommits}/${r.commits7d} | ${r.last} | ${typeof r.usage === "string" ? r.usage : esc(JSON.stringify(r.usage))} | ${esc(r.overlap)} | ${esc(r.action)} | ${esc(r.confidence)} |\n`;
}
md += `\n## 各功能的代码位置、表与候选动作理由\n\n`;
for (const r of rows) {
  const f = FEATURES.find((x) => x.id === r.id);
  md += `### ${r.name}（\`${r.id}\`）\n\n- 职责：${r.duty}\n- 代码位置：${f.paths.map((p) => `\`${p}\``).join("、")}（${r.files} 个文件，${r.codeFiles} 个代码文件，${r.loc} 行）\n- 页面：${r.entries.join("、") || "无"}\n- API（${r.apis}）：无静态调用方的 ${r.apisNoStaticCaller.length} 个${r.apisNoStaticCaller.length ? "：" + r.apisNoStaticCaller.join("、") : ""}\n- 表（${r.models.length}）：${r.models.join("、") || "无"}${r.modelsNoAccess.length ? `；生产代码无直接读写：${r.modelsNoAccess.join("、")}` : ""}\n- 权限点：${r.permissions.join("、") || "无"}\n- 依赖于：${r.dependsOn.join("、") || "无"}；被依赖：${r.dependents.join("、") || "无"}\n- 维护：${r.commits} 次提交（fix ${r.fixCommits}，近 7 天 ${r.commits7d}），churn ${r.churn} 行，${r.first} → ${r.last}；作者 ${Object.entries(r.authors).map(([a, n]) => `${a}×${n}`).join(" ")}\n- 测试：${r.testFiles} 个测试文件直接引用；按主归属 ${r.testLoc} 行测试代码\n- 疑似死代码：${r.deadFiles.length} 个零引用文件${r.deadFiles.length ? "（" + r.deadFiles.join("、") + "）" : ""}；${r.unusedExports} 个无人引用的导出\n- 使用证据：${typeof r.usage === "string" ? r.usage : JSON.stringify(r.usage)}\n- 重叠：${r.overlap || "未发现"}\n- **候选动作：${r.action}**（置信度 ${r.confidence || "—"}）${r.rationale ? "：" + r.rationale : ""}\n\n`;
}
writeFileSync(path.join(FI_DIR, "registry.md"), md);

// ---- 耦合矩阵（Mermaid + 表）----
const order = rows.map((r) => r.id);
let cm = `# 功能耦合（import 边数）\n\n行 = 引用方功能，列 = 被引用功能；只统计跨功能边，不含 tests。基线 \`${BASELINE}\`。\n\n`;
cm += "```mermaid\nflowchart LR\n";
const strong = [];
for (const a of order) for (const [b, n] of Object.entries(coupling[a] ?? {})) if (order.includes(b) && n >= 8 && !["common", "shell"].includes(b)) strong.push([a, b, n]);
for (const [a, b, n] of strong) cm += `  ${a.replace(/-/g, "_")} -->|${n}| ${b.replace(/-/g, "_")}\n`;
cm += "```\n\n（图中只画 ≥8 条边且被引用方不是 common/shell 的依赖。）\n\n";
cm += `| 引用方 \\ 被引用 | ${order.join(" | ")} |\n|---|${order.map(() => "---:").join("|")}|\n`;
for (const a of order) cm += `| ${a} | ${order.map((b) => (a === b ? "·" : (coupling[a]?.[b] ?? ""))).join(" | ")} |\n`;
writeText("coupling.md", cm);
console.log(`registry rows=${rows.length} loc=${tot.loc}`);
