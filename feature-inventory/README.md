# feature-inventory：OA 功能盘点与简化方案

基线 `7552f19`（`gitea/master` = `gitea/develop`，2026-12-16 取）。所有结论回溯到这个提交的文件、git 历史与下面的数据文件。

| 文件 | 内容 |
|---|---|
| `REPORT.md` | 报告：方法、关键数据、原型实测、推荐方案、分阶段路线、待负责人拍板 |
| `registry.md` | 功能登记表（50 个功能，每行一项，含代码位置、规模、依赖、使用证据、维护成本、重叠、候选动作与置信度） |
| `decisions-check.md` | 既有决定（oa-decisions）逐条核对 |
| `features.json` | 功能定义（唯一的人工输入之一）：每个功能的代码路径前缀与拥有的 Prisma 模型 |
| `assessments.json` | 人工评估（另一份人工输入）：候选动作、置信度、重叠、理由 |
| `data/` | 脚本生成的原始数据（json/csv/md） |
| `scripts/` | 测量脚本 |

## 重跑

```sh
pnpm install --frozen-lockfile          # 需要 .env（cp .env.example .env）才能跑 postinstall 的 prisma generate
bash feature-inventory/scripts/run-all.sh   # 约 10 秒；不连数据库、不碰生产
```

| 脚本 | 作用 |
|---|---|
| `scripts/static-graph.mjs` | TypeScript 编译器 API 解析 import/export/动态 import/re-export → 文件依赖图、功能耦合、零引用文件、无人引用的导出、依赖包使用 |
| `scripts/inventory.mjs` | 页面路由、API 端点（含静态调用方计数）、Server Action、导航入口、权限点引用、Prisma 模型读写点、迁移、环境变量、定时器、兼容层 |
| `scripts/git-churn.mjs` | 每文件/每功能的提交数、fix 提交数、churn、首末修改日期、作者 |
| `scripts/lists.mjs` | 附表：`data/dead-code.md`、`data/config-switches.md` |
| `scripts/registry.mjs` | 合并以上数据与 `assessments.json` → `registry.md`、`data/registry.json`、`data/coupling.md` |
| `scripts/compare.mjs` | 原型前后的静态对比（`FI_ROOT=<工作树> FI_DATA=<目录>` 先跑 static-graph 与 inventory） |
| `scripts/build-summary.mjs` | 汇总构建测量（只取构建前负载 < 30 的轮次求中位数）→ `data/prototype-build.md` |
| `scripts/acceptance.sh` | 在一棵工作树上用 verify-oa 起隔离实例，跑 5 个自带 journey + 本目录的 2 个 journey，记录到 `data/acceptance.jsonl` 后清理 |
| `scripts/measure-build.sh` | 一次干净 `next build`：墙钟时间、前后负载、产物体积、路由数，追加一行 JSON |
| `scripts/journeys/simplify-smoke.mjs` | verify-oa 的只读冒烟 journey：核心路由与业务套件路由、工作台磁贴、客户与项目页签 |
| `scripts/prototypes/*.mjs` | 原型改码脚本（删除无人引用的导出、清理连带的未用 import） |
| `scripts/prod/prod-collect.sh` + `prod-usage.cjs` | **在生产机上运行**的只读采集（表行数与最近写入、应用开关、审计聚合、容器日志与数据卷），见下 |
| `scripts/usage-import.mjs` | 把生产采集结果按功能汇总成 `data/usage.json`，`registry.mjs` 会自动填入「使用证据」 |

## 生产使用证据（本机拿不到，需在 NAS 上运行）

```sh
# 在 NAS 宿主机（有 docker 权限的账号），把 scripts/prod/ 两个文件拷过去后：
bash prod-collect.sh oa-suite /vol4/1000/docker/oa     # 只读；输出目录默认 /tmp/oa-usage-<时间>
# 带回开发机：
node feature-inventory/scripts/usage-import.mjs <输出目录>/usage-raw.json
node feature-inventory/scripts/registry.mjs
```

`prod-usage.cjs` 用 better-sqlite3 的 `readonly` 打开数据库并设 `query_only`，只输出计数与时间戳（无正文、姓名、邮箱、密钥）。已在本机一份种子数据的临时库上跑通（行数与时间列正确，Prisma 毫秒整数与 ISO 文本两种时间格式都能识别）。应用本身不记录访问日志（`src/proxy.ts` 无日志），所以路由级调用量只能靠审计表（`AuditLog.entityType/action`）近似，或者先加一个可选的访问日志。
