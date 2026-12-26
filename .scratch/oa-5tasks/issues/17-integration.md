# 17: 集成验收与前后量化对比

**Forgejo:** #34

**What to build:** 五项任务合在一起通过全部检查，并给出简化前后的数字：文件、路由、Action 数，构建耗时，客户端 JS 和 gzip 体积，首行数据上方的控件数，关键页面和接口的响应时间。方法和基线见 `../baseline.md`。

**Blocked by:** #28、#29、#33

**Status:** ready-for-agent

- [ ] `tests/oa-5tasks/` 里没有剩下的 `pending`，全部通过。
- [ ] 三个 CDP 脚本全部步骤通过，留下证据目录。
- [ ] `tests/simplify-r2/spec-01-project-task-views.test.ts` 通过。
- [ ] 迁移检查、`pnpm lint`（0 错误 0 警告）、`pnpm typecheck`、`pnpm test`、`pnpm build` 全过。
- [ ] 用 `collect-baseline.mjs` 在同一台机器、相近负载下重测，`compare` 的结果写进 `baseline.md`；体积变大超过 1%，或耗时变差超过 15%（同一份代码复测的误差范围）时说明原因。
- [ ] 桌面和手机各走一遍主要流程，无控制台错误；负责人确认后才合入。
