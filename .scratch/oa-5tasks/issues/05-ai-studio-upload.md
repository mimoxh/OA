# 05: AI Studio 侧栏直接上传文件并挂到任务（PRJ001-23）

**Forgejo:** #22

**What to build:** 在 AI Studio 侧栏选一个文件，说「挂到这个任务」，助手就把它挂上去。不用先把文件发到某个聊天里。规格见 `../spec.md`（#17）的「PRJ001-23」第 7 条。

**Blocked by:** #21

**Status:** ready-for-agent

验收测试：`tests/oa-5tasks/seam-1-attachment-ai.test.ts`（标 `#22 …` 的用例）。

- [ ] 侧栏输入区有选择文件的入口（`data-studio-attach`），已选文件能看到名字、能移除；手机上同样可用。
- [ ] 上传走现有的暂存上传接口，发消息时带 `uploadTokens`；助手收到文件名和令牌。
- [ ] 令牌只有本人能用，用一次就失效；别人的、伪造的、用过的回应相同。
- [ ] 带着无效令牌发消息会失败并提示重新上传，助手不会被触发。
- [ ] 普通会话带 `uploadTokens` 直接报错，消息不发出。
- [ ] 用 `verify-oa` 在真实界面里走一遍：选文件、发送、任务里看到附件，留截图。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
