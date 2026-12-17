# 02: 删掉只被测试调用的 Orca REST 端点

**What to build:** 删掉 15 个只有测试在调的 `/api/orca/*` 端点；页面上的这些操作照常走 Server Action，桥接脚本照常走 bridge 端点；原来测这些端点的测试改走 Server Action 或服务层，覆盖的行为不减。没有 Server Action 的 bind-item 能力保留在服务层。规格见 `../spec.md` 的 Implementation Decisions 第 2 条。

**Blocked by:** None（第一轮合入 develop 之后开工）

**Status:** ready-for-agent

验收测试：`tests/simplify-r2/spec-02-orca-rest.test.ts`（标 `todo: "#02 …"` 的用例；没标 todo 的三条现在就通过，实现后也必须保持通过）。

- [ ] 删除前再核对一遍：前端、服务端代码、桥接脚本、手机壳、桌面壳都不调用这 15 个端点。如果发现确有外部在用的，停下来问我，不删。
- [ ] 15 个端点的路由文件和空目录已删除。
- [ ] 原来调这些端点的测试（约 17 个文件，含 `tests/orca/v5-harness.ts`）改走同一条服务链路上的 Server Action 或服务函数。插件开关、登录、RBAC、任务可见性、错误码和幂等的断言保留；端点特有的断言改成在 Server Action 或服务层上验证同一个规则；确实无处可测的，在汇报里逐条列出。
- [ ] 代码和注释里提到的每个 `/api/orca` 路径都还有对应的路由（`actions.ts` 里两条提到 item-reply、recover 端点的注释要改）。
- [ ] `bindBotItemToTask` 留在服务层，不新增 Server Action，汇报里说明。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
