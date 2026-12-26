# 08: 按「项目 × 用户」记住选择，新建任务带入当前状态（PRJ001-28）

**Forgejo:** #25

**What to build:** 在某个项目里选过「待验收」，下次打开还是它；别的项目、同一台电脑上的其他人都不受影响。在「进行中」里新建任务，新任务就是进行中，建完就在眼前。规格见 `../spec.md`（#17）的「PRJ001-28」。

**Blocked by:** #24

**Status:** ready-for-agent

验收测试：`tests/oa-5tasks/seam-2-default-status-view.test.ts`（标 `#25 …` 的用例）；`tests/oa-5tasks/cdp/default-status-view.mjs` 全部步骤。

- [ ] 规则模块导出 `resolveTaskStatusView` 和 `taskStatusViewStorageKey`；优先级为地址栏、本人的选择、默认值。
- [ ] 选择存在 `localStorage`，键区分项目和用户；不建表，不用 `BaseView`。
- [ ] 只有自己点筛选条或「查看全部」才更新记录，打开别人发来的链接不更新。
- [ ] 浏览器禁用 `localStorage` 时照常按地址栏和默认值工作，不报错。
- [ ] 顶栏新建任务的对话框、表格里新建一行，都带入当前状态；「全部」下仍是待办。
- [ ] 新建或改状态后，筛选条上的数量跟着更新。
- [ ] 记住的选择生效时，不先闪一下「进行中」的内容。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
