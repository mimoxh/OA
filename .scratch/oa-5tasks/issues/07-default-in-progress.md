# 07: 项目页默认只看「进行中」，用 ?status= 切换（PRJ001-28）

**Forgejo:** #24

**What to build:** 打开项目页先看到正在做的任务，旁边有每个状态的数量。点一下切换状态，地址栏跟着变，链接可以直接发给别人。没有进行中的任务时有说明，能一键看全部。电脑和手机一致。规格见 `../spec.md`（#17）的「PRJ001-28」。

**Blocked by:** None（可以立即开始）

**Status:** ready-for-agent

验收测试：`tests/oa-5tasks/seam-2-default-status-view.test.ts`（标 `#24 …` 的用例）；`tests/oa-5tasks/cdp/default-status-view.mjs`。

- [ ] 默认只含 `IN_PROGRESS`，不含待办和待验收。
- [ ] 筛选条五项：全部、待办、进行中、待验收、已完成，每项带数量，当前项带 `aria-current`；桌面和手机相同。
- [ ] `?status=<状态 | all>` 决定当前项，与 `?view=` 互不影响；不认识的值回到默认。
- [ ] 桌面表格的行、手机列表的行、旁边的数量三者对得上，子任务也算、也列出来。
- [ ] 手机上筛「已完成」时直接展开。
- [ ] 没有进行中的任务时，两端都用 `EmptyState` 显示「当前没有进行中的任务」和「查看全部」，任务容器还在。
- [ ] 「状态看板」不套用状态筛选，四列都有各自的任务。
- [ ] 桌面表格只查当前状态的数据，不是取回全部再在前端过滤。
- [ ] `tests/simplify-r2/spec-01-project-task-views.test.ts` 保持通过；`pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
