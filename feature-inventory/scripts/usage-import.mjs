// 把生产机采集的 usage-raw.json（prod/prod-usage.cjs 输出）按 features.json 的表归属汇总成 data/usage.json，
// registry.mjs 发现 data/usage.json 后会把「使用证据」一栏换成真实数据。
// 用法：node feature-inventory/scripts/usage-import.mjs <usage-raw.json> [输出文件，默认 data/usage.json]
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FEATURES, DATA_DIR } from "./lib.mjs";

const [, , input, output = path.join(DATA_DIR, "usage.json")] = process.argv;
if (!input) {
  console.error("用法：node usage-import.mjs <usage-raw.json> [out]");
  process.exit(2);
}
const raw = JSON.parse(readFileSync(input, "utf8"));
const features = {};
for (const f of FEATURES) {
  const tables = f.models.filter((m) => raw.tables[m]);
  if (f.models.length === 0) continue;
  let rows = 0;
  let last30d = 0;
  let last = null;
  const detail = {};
  for (const t of tables) {
    const r = raw.tables[t];
    rows += r.rows;
    last30d += r.time?.createdAt?.last30d ?? 0;
    const candidates = Object.values(r.time ?? {}).map((x) => x.max).filter(Boolean);
    const mx = candidates.sort().at(-1) ?? null;
    if (mx && (!last || mx > last)) last = mx;
    detail[t] = { rows: r.rows, last: mx, new30d: r.time?.createdAt?.last30d ?? null };
  }
  features[f.id] = { rows, new30d: last30d, lastWrite: last, missingTables: f.models.filter((m) => !raw.tables[m]), tables: detail };
}
const audit = raw.extras?.auditByEntity ?? null;
writeFileSync(output, JSON.stringify({ source: path.resolve(input), collectedAt: raw.collectedAt, features, auditByEntity: audit, appSettings: raw.extras?.appSettings ?? null }, null, 2) + "\n");
console.log(`wrote ${output}: ${Object.keys(features).length} features`);
