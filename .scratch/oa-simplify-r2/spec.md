# 规格：OA 简化第二轮（项目页只用多维表格、删 Orca 冗余 REST、默认关闭的路由访问日志）

## Problem Statement

第一轮（清死代码、通用代码归位、业务套件默认隐藏）之后，负责人对「OA 项目功能盘点与简化方案」里剩下的几项也做了决定：

1. 项目页有两套任务视图并存：自研的看板、列表、时间线，以及「多维表格」页签。后者用的 Base 任务模板本身已经有表格、状态看板、甘特三个预置视图。两套功能重复，维护成本翻倍。
2. 15 个 `/api/orca/*` REST 端点，前端和桥接脚本都不调用，只有测试在调。其中 14 个与 `src/app/(app)/orca/actions.ts` 里的 Server Action 共用同一条服务链路；`tasks/[taskId]/bind-item` 没有 UI 入口，`bindBotItemToTask` 只能经这个端点使用。多一套入口就多一份权限守卫要维护。
3. 生产上没有访问日志，判断哪些功能有人在用只能靠猜。
4. 桌面一体包（Tauri）负责人决定继续维护，本轮不动。

## Solution

- 桌面端项目页的任务页签只用锁定本项目的任务多维表格，作为默认视图；手机端保留按状态分组的任务列表；任务类型管理挪到表格上方；删掉自研的看板、列表、时间线。接受甘特视图没有里程碑标记。
- 删掉这 15 个端点。原来只调 REST 的测试改为调 Server Action 或服务层。页面照常走 Server Action，桥接照常走 bridge 端点。`bindBotItemToTask` 保留在服务层，不新增 Server Action（没有 UI 入口）。如果发现某个端点确实有外部在用，停下来列出，不删。
- 生产单端口服务加一个默认关闭的访问日志：用 `OA_ACCESS_LOG` 打开后，把经过网关的请求按 Next 路由表归到路由模式上计数，每天写一个 JSON 文件，只有日期和「路由 → 次数」。不打开时不挂任何东西，行为不变。

## User Stories

1. 作为项目成员，我在电脑上打开项目页，默认看到本项目的任务多维表格，可以在表格、状态看板、甘特三个视图之间切换。
2. 作为项目成员，我在手机上打开项目页，仍然看到按状态分组的任务列表。
3. 作为项目负责人，我在任务表格上方就能打开任务类型管理。
4. 作为项目成员，我收藏的旧链接 `?view=board`、`?view=list`、`?view=timeline` 打开后落到同一个任务视图，不会报错。
5. 作为项目成员，页签只剩任务、里程碑、成员、统计（以及开启 Orca 时的「代码与 Orca」），不再有重复的看板、列表、时间线、多维表格页签。
6. 作为开发者，我只需要维护一套任务视图。
7. 作为负责人，我接受甘特视图没有里程碑标记这个取舍。
8. 作为 Orca 用户，授权 Bot、发起话题、回复 Bot 工作项、项目 Bot 成员、绑定逻辑项目、会话转任务、导出文档、会话回复、咨询、派发、拍板回复、计划反馈与批准、PR 操作、恢复运行这些操作，照常在页面上走 Server Action。
9. 作为运行桥接脚本的开发机，bridge 端点（配对、同步、领取指令、进度、完成、失败、任务上下文、附件、脚本下载）一个都不少。
10. 作为开发者，代码和注释里提到的每个 `/api/orca` 路径都还有对应的路由，不会指向已删的端点。
11. 作为开发者，`bindBotItemToTask` 这条能力保留在服务层，以后要做 UI 时可以直接接。
12. 作为开发者，原来测这些端点的测试照样覆盖同样的行为（权限、可见性、幂等、错误码），只是改走 Server Action 或服务层。
13. 作为负责人，我可以在 NAS 的环境变量里打开访问日志，之后按天看到各个页面和接口被访问了多少次。
14. 作为负责人，没打开访问日志时，服务的行为和性能都与现在一样。
15. 作为成员，访问日志不会记下我是谁、查了什么参数、提交了什么内容，也不会记下具体的客户或文档 id。
16. 作为负责人，同一个页面不同 id 的访问合成一条（例如 `/crm/customers/[id]`），统计才有意义。
17. 作为负责人，静态资源、链接预取、对不上任何路由的请求不计入，数字反映的是真实访问。
18. 作为负责人，服务重启后同一天的计数接着累计，不会清零。
19. 作为运维，部署文档写明怎么打开、文件写在哪里。

## Implementation Decisions

1. **项目页任务视图（P4）**：参照原型分支 `proto/oa-simplify-project-views`（`50573d3`，基线 `7552f19`），在第一轮合入后的 develop 上重做。
   - 视图键：任务页签的键是 `base`，链接不带 `view` 参数；不认识的 `view`（包括旧的 `board`、`list`、`timeline`）都回到 `base`。
   - 桌面端：显示任务类型管理（项目负责人可见），下方是锁定本项目的任务多维表格。
   - 手机端：显示 `ProjectTasks` 的筛选栏和按状态分组的列表。
   - 删除 `timeline.tsx`、`TaskBoard`、`TaskList`，以及只有它们在用的代码；`BoardTask` 这类共用类型和下拉选项留在仍被使用的位置。
2. **Orca REST（Q5）**：删除 15 个端点（清单见验收测试）。
   - 测试改走同一条服务链路上的 Server Action（`src/app/(app)/orca/actions.ts`）或服务函数，保留原来覆盖的行为：插件开关、登录、RBAC、任务可见性、错误码和幂等。端点特有、在 Server Action 上没有对应的断言（例如 HTTP 状态码、读请求体之前先过守卫），改成在 Server Action 或服务层上验证同一个规则；确实无处可测的，在汇报里逐条列出。
   - 同步提到这些端点的注释和文档。
   - 只删这 15 个，其余 `/api/orca` 端点（bridge、overview、usage、sessions、bots、task-picker、qa-review 等）都在用，不动。
3. **访问日志**：做在生产单端口服务里，不改 `server/desktop/*` 和 `desktop/*`（负责人决定本轮不动桌面相关代码）。
   - 新模块 `server/standalone/access-log.ts` 导出：
     - `startAccessLog({ dir, routesManifest, flushIntervalMs? }): AccessLog`；
     - `attachAccessLog(server, log)`：在网关的 `http.Server` 上加一个 `request` 监听，只计数，不改转发；
     - `AccessLog = { record(req), flush(), close() }`。
   - 配置：`resolveStandaloneConfig` 新增 `accessLog: { dir, routesManifest } | null`。`OA_ACCESS_LOG` 为 `1`、`true`、`on`、`yes`（不分大小写）时打开，其余值都是关闭。`dir` 默认 `<OA_DATA_DIR>/access-log`，`OA_ACCESS_LOG_DIR` 可以改。`routesManifest` 是生产包里的 `<appDir>/.next-docker/routes-manifest.json`（Docker 包用 `NEXT_DIST_DIR=.next-docker` 构建）。
   - 接线：`server/standalone/main.ts` 只在 `accessLog` 不为 null 时启动并挂上；收到 SIGINT、SIGTERM 时 `close()`。关闭时零开销：不读路由表、不挂监听、不起定时器。
   - 计数规则：
     - 去掉查询串后，按路由表里的 `staticRoutes`、`dynamicRoutes`（Next 16 `routes-manifest.json` 原格式）匹配到路由模式；
     - `/_` 开头的内部页面、对不上的路径、带 `Next-Router-Prefetch` 头的预取请求不计；
     - WebSocket 升级不计；
     - 不记方法、状态、用户、Cookie、请求头、查询参数、请求体。
   - 输出：`<dir>/route-counts-YYYY-MM-DD.json`，内容 `{ "date": "YYYY-MM-DD", "routes": { "<路由模式>": 次数 } }`。日期按服务进程的本地时区。定时（默认 60 秒）和关闭时合并写入，写临时文件再改名，重启后同一天接着累计。写失败只打日志，不影响请求。
   - 文档：`deploy/.env.example` 的可选扩展一节和 `docs/NAS_DEPLOY.md` 写明 `OA_ACCESS_LOG`、`OA_ACCESS_LOG_DIR`、文件位置与格式、不记录哪些内容。
4. 本轮不改桌面相关代码，不碰第一轮的范围，不做 P2、机器人与 AI 推送相关的改动。

## Testing Decisions

- 验收测试只测对外行为：
  - 项目页真实渲染出来的视图和页签；
  - 路由文件是否存在，代码里提到的路径是否还有对应的路由；
  - Server Action 和服务函数是否还在；
  - `resolveStandaloneConfig` 的结果；
  - 真实网关加上访问日志之后，转发是否照常，落盘内容是什么。
- 验收测试在 `tests/simplify-r2/`，每张工单一个文件。还没实现的用例标 `{ todo: "#NN …" }`，`pnpm test` 保持绿；实现某张工单时先删掉它的 todo（看到变红），再实现到变绿。
- 先例：`tests/url-bounded/spec-05-gateway-headers.test.ts`（真实网关加假上游）；第一轮的 `tests/simplify-r1/spec-05-crm-app-switch.test.ts`（只替换登录态渲染真实页面）。
- 写验收测试时已经验证过：
  - spec-01 套上原型 `50573d3` 后全部通过；
  - spec-02 在模拟删除 15 个端点后，第 1 条通过，路径检查准确指出 `actions.ts` 里两条过时注释；
  - spec-03 用一个试验实现（已撤掉）全部通过。

## Out of Scope

- 桌面一体包（`desktop/*`、`server/desktop/*`）和桌面端的访问日志。
- P2（下架业务套件）、文档数据库 API 并入 Base、机器人与 AI 推送（Q7）。
- 访问日志的查看界面、上报和清理策略（先只落文件）。
- 甘特视图的里程碑标记。

## Further Notes

- 本轮必须基于第一轮合入后的最新 develop 做，合入前 rebase 并重跑全部检查。
- 原型分支 `proto/*` 只在本地，不推送。
