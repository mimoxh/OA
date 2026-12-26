# 11: 看板列随页面铺满（PRJ001-30）

**Forgejo:** #28

**What to build:** 大屏上看板四列平分整个宽度，右侧不再空出一截；笔记本上列宽不低于 288px，在看板里横向滚动。规格见 `../spec.md`（#17）的「PRJ001-30 / 24」。

**Blocked by:** #27

**Status:** ready-for-agent

验收测试：`tests/oa-5tasks/seam-3-wide-layout.test.ts`（标 `#28 …` 的用例）；`tests/oa-5tasks/cdp/wide-layout.mjs` 的看板和表格步骤。

- [ ] 列用 `minmax(288px, 1fr)`，不再是固定宽。
- [ ] 1920 和 2560 宽时右侧留白不超过 2px；1280 和 1440 宽时在看板里横向滚动，页面本身不滚动。
- [ ] 拖动卡片换列、每列加载更多、每列新建照常工作。
- [ ] 云文档多维表格的看板共用这个组件，一起核对。
- [ ] 表格视图仍铺满。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
