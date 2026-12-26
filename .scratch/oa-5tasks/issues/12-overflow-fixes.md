# 12: 修齐三处存量溢出（PRJ001-24）

**Forgejo:** #29

**What to build:** 项目图标完整地待在图标框里；CRM 概览的金额到千万级也看得全、不冲出卡片；带图标的标签，图标和文字在同一行。规格见 `../spec.md`（#17）的「PRJ001-30 / 24」。

**Blocked by:** #26

**Status:** ready-for-agent

验收测试：`tests/oa-5tasks/seam-3-wide-layout.test.ts`（标 `#29 …` 的用例）；`tests/oa-5tasks/cdp/wide-layout.mjs` 的图标、CRM、标签步骤。

- [ ] 项目图标不大于标题旁的图标框，五种视口下都不超出。
- [ ] CRM 概览五张卡片在五种视口下，内容都不超出卡片内边距，也不被截断；完整金额直接显示，或缩写后悬停可见。
- [ ] 用到同一种统计卡片的其他页面（OA、ERP、WMS、TMS、财务、项目统计）一起核对。
- [ ] `Badge` 只改组件一处；角色、机器人运行设置、通讯录、AI 模型服务里的图标和文字都在同一行。
- [ ] 只有文字的 `Badge` 外观不变。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
