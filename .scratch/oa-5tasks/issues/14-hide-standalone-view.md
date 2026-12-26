# 14: 项目页不再出现「独立任务」视图（PRJ001-26）

**Forgejo:** #31

**What to build:** 项目页的视图页签里没有那个永远为空的「独立任务」；任务中心里它照旧。规格见 `../spec.md`（#17）的「PRJ001-26」。

**Blocked by:** None（可以立即开始）

**Status:** ready-for-agent

验收测试：`tests/oa-5tasks/seam-4-project-topbar.test.ts`（标 `#31 …` 的用例）；`tests/oa-5tasks/cdp/project-topbar.mjs` 的「独立任务」步骤。

- [ ] 限定到一个项目时，返回其余六个预置视图，顺序不变。
- [ ] 不限定项目时七个视图都在；`tests/base/pms-entity-source.test.ts` 不改也通过。
- [ ] 用户自己建的共享和个人视图不受影响。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
