// 生成附表：data/dead-code.md（疑似死代码）与 data/config-switches.md（配置开关与变体）。
// 依赖 static-graph.mjs、inventory.mjs 的输出。用法：node feature-inventory/scripts/lists.mjs
import { readJson, writeText, BASELINE } from "./lib.mjs";

const dead = readJson("dead-files.json");
const unused = readJson("unused-exports.json");
const inv = readJson("inventory.json");

const strict = unused.filter((u) => u.localRefs === 0 && !u.usedByTests);
const testOnlyExports = unused.filter((u) => u.usedByTests);
const byFeature = Map.groupBy(strict, (u) => u.feature);

let md = `# 疑似死代码清单\n\n基线 \`${BASELINE}\`。由 \`scripts/static-graph.mjs\`（TypeScript 编译器 API 解析 import/export/动态 import/re-export，按 tsconfig paths 解析）与 \`scripts/inventory.mjs\` 生成。\n「入口」不算死代码：Next.js 约定文件（page/layout/route/…）、\`src/proxy.ts\`、server 进程入口、scripts/、tests/、prisma/seed/、package.json 脚本引用的文件。\n\n`;
md += `## 1. 零引用文件（${dead.dead.length}）\n\n| 文件 | 功能 | 行数 | 说明 |\n|---|---|---:|---|\n`;
const note = {
  "public/sw.js": "误报：`src/lib/im/desktop-notify.ts` 用 URL 注册 Service Worker",
  "src/lib/docs/whiteboard/text-align.test.ts": "测试文件放在 src/，`pnpm test` 只跑 tests/**，从未执行",
};
for (const d of dead.dead) md += `| \`${d.file}\` | ${d.feature} | ${d.loc} | ${note[d.file] ?? (d.loc <= 3 ? "只剩再导出的兼容壳" : "无任何 import")} |\n`;
md += `\n## 2. 只被测试引用的文件（${dead.testOnly.length}）\n\n${dead.testOnly.map((t) => `- \`${t.file}\`（${t.feature}）← ${t.testImporters.join("、")}`).join("\n")}\n`;
md += `\n## 3. 无人引用的导出（生产代码与测试都不 import，且本文件内也不再引用）：${strict.length} 个\n\n另有 ${testOnlyExports.length} 个导出只被测试 import、${unused.length - strict.length - testOnlyExports.length} 个导出只在本文件内使用（export 关键字多余，不算死代码）。\n\n`;
for (const [f, list] of [...byFeature].sort((a, b) => b[1].length - a[1].length)) {
  md += `- **${f}**（${list.length}）：${list.map((u) => `\`${u.file.replace(/^src\//, "")}:${u.line} ${u.name}\``).join("、")}\n`;
}
const apiNo = inv.apis.filter((a) => a.staticCallers === 0);
md += `\n## 4. 没有静态调用方的 API 端点（${apiNo.length}）\n\n按字面路径在前端、桥接脚本、移动/桌面壳里搜索（模板字符串里的 \`\${…}\` 段按通配处理）。URL 由函数拼出来的（例如 Base 的 \`baseTableUrls\`、pdf.js 的资源前缀）会被误报，需要人工复核：\n\n| 端点 | 功能 | 方法 | 复核结论 |\n|---|---|---|---|\n`;
const review = (r) =>
  r.startsWith("/api/base/") ? "误报：`createBaseTableClient` 拼接 URL 调用" :
  r.startsWith("/api/pdfjs") ? "误报：pdf.js 资源前缀 `/api/pdfjs/`" :
  r.startsWith("/api/docs/databases/") ? "误报：`createDocTableClient` 以 `/api/docs/databases/${id}` 为前缀拼接" :
  r === "/api/orca/tasks/[taskId]/bind-item" ? "确认：没有对应的 Server Action，前端也不调用；`bindBotItemToTask` 只能经这个 REST 端点使用（只有测试调用）" :
  r.startsWith("/api/orca/") ? "确认：前端走 `src/app/(app)/orca/actions.ts` 的 Server Action，同一服务链路；这些 REST 端点只被测试调用" :
  r === "/api/ai/agents/[id]" ? "前端走 Server Action；JSON API 是给外部调用的（AGENTS.md 有记载）" :
  r.startsWith("/api/ai/embeddings") || r.startsWith("/api/ai/rerank") ? "对外能力接口（OpenAI 兼容），仓库内无调用方" : "待复核";
for (const a of apiNo) md += `| \`${a.route}\` | ${a.feature} | ${a.methods.join(" ")} | ${review(a.route)} |\n`;
const modelsNo = inv.models.filter((m) => m.readSites + m.writeSites === 0);
md += `\n## 5. 生产代码里没有直接读写的表（${modelsNo.length}）\n\n${modelsNo.length ? modelsNo.map((m) => `- \`${m.name}\`（${m.owner}）${m.relationOnly ? "：只通过关系 include / 嵌套写入访问" : ""}`).join("\n") : "无。"}\n`;
const permNo = inv.permissions.filter((p) => p.prodFiles === 0);
md += `\n## 6. 没有被代码检查的权限点（${permNo.length}）\n\n${permNo.length ? permNo.map((p) => `- \`${p.key}\``).join("\n") : "无：42 个权限点在 permissions.ts 之外都至少有一处检查。"}\n`;
const orphanPages = inv.pages.filter((p) => p.linkingFiles === 0 && p.navEntry.length === 0);
md += `\n## 7. 没有导航入口也没有任何字面链接指向的页面（${orphanPages.length}）\n\n${orphanPages.map((p) => `- \`${p.route}\`（${p.feature}）`).join("\n") || "无。"}\n`;
writeText("dead-code.md", md);

// ---- 配置开关与变体 ----
let cfg = `# 配置开关与变体清单\n\n基线 \`${BASELINE}\`。\n\n## 1. 应用开关（运行时，表 AppSetting，「设置 · 应用管理」）\n\n| 应用 | 默认 |\n|---|---|\n`;
for (const m of inv.modules) cfg += `| ${m.key}（${m.name}） | ${inv.pluginDefaultOff.includes(m.key) ? "**停用**（插件）" : "启用"} |\n`;
cfg += `\n停用后的效果（代码核对）：页面 \`requirePermission\` 跳 \`/app-disabled\`（\`src/lib/auth/dal.ts\`）；Server Action \`runAction\` 拒绝（\`src/lib/action.ts\`）；AI 工具、搜索、引用卡片、Base 行源、业务群都检查 \`getDisabledApps\`。ERP 依赖 OA/WMS/TMS/财务（\`src/lib/apps.ts\` \`APP_REQUIRES\`）。\n`;
cfg += `\n## 2. 环境变量（${inv.env.length} 个，含部署脚本里的 shell 变量）\n\n| 变量 | 引用文件数 | 功能 | .env.example 有记载 |\n|---|---:|---|---|\n`;
for (const e of inv.env) cfg += `| \`${e.name}\` | ${e.files} | ${e.features.join(", ")} | ${e.documented ? "是" : ""} |\n`;
cfg += `\n## 3. 运行变体\n\n| 变体 | 开关 | 位置 |\n|---|---|---|\n| Next standalone 输出（桌面一体包 / Docker） | \`NEXT_OUTPUT=standalone\` | \`next.config.ts\` |\n| 多实例隔离构建目录 | \`NEXT_DIST_DIR\` | \`next.config.ts\` |\n| 附件存储 local / S3 | \`STORAGE_DRIVER\`、\`S3_*\` | \`src/lib/storage/\` |\n| 实时与协同的多实例（Redis 扇出） | \`REDIS_URL\` | \`server/realtime.ts\`、\`server/collab.ts\` |\n| 推送驱动 | \`PUSH_DRIVERS\`（realtime；jpush / getui 只是未实现的桩） | \`src/lib/push/drivers/\` |\n| 音视频 WebRTC P2P / LiveKit | \`LIVEKIT_*\`、\`ICE_SERVERS\` | \`src/lib/rtc/provider.ts\` |\n| Agent 主动巡检调度器 | \`AI_PROACTIVE_SCHEDULER\` | \`server/realtime.ts\` |\n| Orca 过期命令提醒 | \`ORCA_STALE_NOTIFIER\` | \`server/realtime.ts\` |\n| 发行形态：Docker/NAS、Tauri 桌面、Android | 三套入口：\`server/standalone\`、\`server/desktop\`、\`mobile/\` | |\n| 数据库：SQLite（Prisma db push）与桌面手写 SQL 迁移 | \`desktop/migrations/*.sql\`（${inv.migrations.length} 个） | \`scripts/desktop/migration.mjs\` |\n`;
cfg += `\n## 4. 定时器与调度（服务端 setInterval / 调度文件）\n\n${inv.timers.filter((t) => !t.client).map((t) => `- \`${t.file}\`（${t.feature}，setInterval×${t.setInterval}）`).join("\n")}\n\n客户端轮询（浏览器里的 setInterval）：${inv.timers.filter((t) => t.client).map((t) => `\`${t.file}\``).join("、")}\n`;
cfg += `\n## 5. 兼容层（legacy / 旧版 / 兼容 出现 ≥3 次的生产文件）\n\n| 文件 | 功能 | 次数 |\n|---|---|---:|\n${inv.legacy.slice(0, 40).map((l) => `| \`${l.file}\` | ${l.feature} | ${l.hits} |`).join("\n")}\n`;
writeText("config-switches.md", cfg);
console.log(`dead=${dead.dead.length} strictUnusedExports=${strict.length} apiNoCaller=${apiNo.length} orphanPages=${orphanPages.length}`);
