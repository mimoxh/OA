// 汇总 data/build-measurements.jsonl：只用构建前 1 分钟负载 < 30 的轮次求中位数；体积取这些轮次的中位数。
// 用法：node feature-inventory/scripts/build-summary.mjs > feature-inventory/data/prototype-build.md
import { readFileSync } from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./lib.mjs";
const rows = readFileSync(path.join(DATA_DIR, "build-measurements.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const med = (a) => { const s = [...a].sort((x, y) => x - y); const n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };
const labels = { base: "基线", p1: "P1 死代码", p2: "P2 业务套件", p4: "P4 项目视图" };
const out = {};
for (const k of Object.keys(labels)) {
  const all = rows.filter((r) => r.label.startsWith(`${k}-`));
  const low = all.filter((r) => parseFloat(r.loadBefore) < 30);
  out[k] = { n: low.length, all: all.map((r) => `${r.seconds}s@${parseFloat(r.loadBefore).toFixed(0)}`), sec: med(low.map((r) => r.seconds)), js: med(low.map((r) => r.clientJsBytes)), gz: med(low.map((r) => r.clientJsGzipBytes)), css: med(low.map((r) => r.cssBytes)), server: med(low.map((r) => r.serverJsBytes)), next: med(low.map((r) => r.nextKB)), routes: med(low.map((r) => r.appRoutes)) };
}
const b = out.base;
const pct = (v, base) => `${v - base >= 0 ? "+" : ""}${(((v - base) / base) * 100).toFixed(1)}%`;
const kb = (x) => (x / 1024).toFixed(0);
let md = `| 指标 | ${Object.values(labels).join(" | ")} |\n|---|${Object.keys(labels).map(() => "---:").join("|")}|\n`;
const line = (name, f, fmt) => { md += `| ${name} | ${Object.keys(labels).map((k) => (k === "base" ? fmt(out[k][f]) : `${fmt(out[k][f])}（${pct(out[k][f], b[f])}）`)).join(" | ")} |\n`; };
line("构建墙钟中位数（秒）", "sec", (x) => x);
line("客户端 JS（KB，未压缩）", "js", kb);
line("客户端 JS（KB，gzip 合并估算）", "gz", kb);
line("CSS（KB）", "css", kb);
line("服务端 JS（KB）", "server", kb);
line(".next 目录（MB）", "next", (x) => (x / 1024).toFixed(0));
line("App 路由数（app-path-routes-manifest）", "routes", (x) => x);
md += `\n有效轮次（构建前 1 分钟负载 < 30）：${Object.entries(out).map(([k, v]) => `${labels[k]} ${v.n} 次`).join("、")}。全部轮次（秒@负载）：\n\n${Object.entries(out).map(([k, v]) => `- ${labels[k]}：${v.all.join("、")}`).join("\n")}\n`;
process.stdout.write(md);
