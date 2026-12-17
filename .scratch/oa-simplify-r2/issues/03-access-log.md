# 03: 默认关闭的按路由计数访问日志

**What to build:** 生产单端口服务（Docker / NAS）在 `OA_ACCESS_LOG=1` 时，把经过网关的请求按 Next 路由表归到路由模式上计数，每天写一个 JSON 文件，只有日期和「路由 → 次数」。不记用户、查询参数、请求体和具体 id；静态资源、预取和对不上路由的请求不计。不打开时什么都不挂，行为和性能不变。规格见 `../spec.md` 的 Implementation Decisions 第 3 条。

**Blocked by:** None（第一轮合入 develop 之后开工）

**Status:** ready-for-agent

验收测试：`tests/simplify-r2/spec-03-access-log.test.ts`（标 `todo: "#03 …"` 的用例）。

- [ ] `server/standalone/access-log.ts` 导出 `startAccessLog`、`attachAccessLog`（接口见规格）；不改 `server/desktop/*`、`desktop/*`。
- [ ] `resolveStandaloneConfig` 新增 `accessLog`：只有 `OA_ACCESS_LOG` 为 `1` / `true` / `on` / `yes`（不分大小写）时打开；`dir` 默认 `<OA_DATA_DIR>/access-log`，`OA_ACCESS_LOG_DIR` 可以改；`routesManifest` 是 `<appDir>/.next-docker/routes-manifest.json`。
- [ ] `server/standalone/main.ts` 只在打开时启动并挂上，收到 SIGINT、SIGTERM 时 `close()`。
- [ ] 计数规则和输出格式按规格；写失败只打日志，不影响请求。
- [ ] `deploy/.env.example` 和 `docs/NAS_DEPLOY.md` 写明 `OA_ACCESS_LOG`、`OA_ACCESS_LOG_DIR`、文件位置与格式、不记录哪些内容。
- [ ] 用 `pnpm docker:bundle-server` 实际构建一次，确认 `.standalone-out/.next-docker/routes-manifest.json` 存在，并用它跑一遍计数（汇报里附结果）。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
