# 10: 页面宽度统一成两档 Token（PRJ001-30）

**Forgejo:** #27

**What to build:** 全站页面只有两种最大宽度：普通 1120px、宽版 1600px。工作台、AI 协作中心和其他宽版页面一样宽，在它们之间切换时内容不左右跳。规格见 `../spec.md`（#17）的「PRJ001-30 / 24」。

**Blocked by:** #26

**Status:** ready-for-agent

验收测试：`tests/oa-5tasks/seam-3-wide-layout.test.ts`（标 `#27 …` 的用例）；`tests/oa-5tasks/cdp/wide-layout.mjs` 的六个页面步骤。

- [ ] 两档宽度定义在 `globals.css`，`Page` 引用它们；没有页面再自己写最大宽度。
- [ ] 1280、1440、1920、2560、390 五种视口下，六个页面都居中、不横向溢出，宽版页面在放得下时正好 1600px。
- [ ] 设计规范写明两档宽度和各自的用途，交付前目视核对的视口补上 2560。
- [ ] 云文档、白板、文件预览的阅读宽度不变。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
