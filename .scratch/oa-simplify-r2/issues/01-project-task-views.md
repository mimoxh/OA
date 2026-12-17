# 01: 项目页任务视图只用多维表格

**What to build:** 在电脑上打开项目页，默认就是锁定本项目的任务多维表格（自带表格、状态看板、甘特三个视图），任务类型管理在表格上方；在手机上仍是按状态分组的任务列表。自研的看板、列表、时间线删除，旧的 `?view=board|list|timeline` 链接落到同一个任务视图。规格见 `../spec.md` 的 Implementation Decisions 第 1 条。

**Blocked by:** None（第一轮合入 develop 之后开工）

**Status:** ready-for-agent

验收测试：`tests/simplify-r2/spec-01-project-task-views.test.ts`（标 `todo: "#01 …"` 的用例；没标 todo 的「任务类型管理」用例现在就通过，实现后也必须保持通过）。

- [ ] 页签只剩任务（键 `base`，链接不带 `view`）、里程碑、成员、统计，以及开启 Orca 时的「代码与 Orca」；不认识的 `view` 都回到任务视图。
- [ ] 桌面端：任务类型管理（项目负责人可见）放在锁定本项目的任务多维表格上方；手机端：`ProjectTasks` 只剩筛选栏和按状态分组的列表。
- [ ] 删除 `timeline.tsx`、`TaskBoard`、`TaskList`，以及只有它们在用的代码；共用的类型和选项留在仍被使用的位置。
- [ ] 参照原型 `proto/oa-simplify-project-views`（`50573d3`）；与原型不同的地方在汇报里说明。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
