# 15: 桌面顶栏收进「更多」，去掉重复的「新建」（PRJ001-26）

**Forgejo:** #32

**What to build:** 项目页顶栏只留「新建任务」和「更多」。项目群、分享、固定、编辑、删除都在「更多」里，点开照常使用。首屏只有一个「新建」。手机不变。规格见 `../spec.md`（#17）的「PRJ001-26」。

**Blocked by:** #30、#31

**Status:** ready-for-agent

验收测试：`tests/oa-5tasks/seam-4-project-topbar.test.ts`（标 `#32 …` 的用例）；`tests/oa-5tasks/cdp/project-topbar.mjs` 全部步骤。

- [ ] 按负责人确认过的原型实现。
- [ ] 权限最全的人看到的顶栏最多三个控件；「更多」复用 `Menu`，键盘可用。
- [ ] 首行数据上方不超过 27 个控件，「新建」只有一个，并带入当前筛选状态。
- [ ] 从「更多」打开的编辑、分享、删除确认不会随菜单一起消失；固定立即生效。
- [ ] 只读成员的菜单里没有编辑和删除，顶栏没有新建。
- [ ] 手机顶栏和「更多操作」面板不变。
- [ ] `tests/simplify-r2/spec-01-project-task-views.test.ts` 保持通过；`pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
