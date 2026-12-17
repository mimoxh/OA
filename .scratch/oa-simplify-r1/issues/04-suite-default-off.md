# 04: 业务套件默认隐藏，已有实例升级后保持启用

**What to build:** ERP、财务、WMS、TMS 改为默认停用，只对全新实例生效。升级前已经有成员的实例，升级后这四个应用照旧可见；管理员原来的明确选择不变；升级只做一次，之后管理员停用的应用不会因为重启又被打开。生产 Docker 和桌面端走同一条路径。规格见 `../spec.md` 的 Implementation Decisions 第 4、5、6 条。

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

验收测试：`tests/simplify-r1/spec-04-suite-default-off.test.ts`（标 `todo: "#04 …"` 的用例；没标 todo 的三条「已有实例」用例现在就通过，实现后也必须保持通过）。

- [ ] 应用目录里 erp、finance、wms、tms 加 `defaultEnabled: false`。
- [ ] `desktop/migrations` 新增只含数据语句的迁移（编号接在最新一个之后，名字写清用途）：`User` 表不为空时，给四个应用中还没有 `AppSetting` 记录的写入 `enabled = 1`；已有记录不动；空库什么都不写；`updatedAt` 是 Prisma 读得懂的格式；文件 UTF-8，`--` 注释独占一行。
- [ ] 不改 `prisma/schema.prisma`，不用任何破坏性 Prisma 命令。
- [ ] 网关测试夹具显式启用四个应用。其他因默认值变化而失败的现有测试，只在准备阶段显式启用它需要的应用，不改断言；汇报里逐个列出。
- [ ] verify-oa 的 login-workbench 旅程预期改为 4 个应用磁贴，`.agents` 和 `.claude` 两份一致。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
