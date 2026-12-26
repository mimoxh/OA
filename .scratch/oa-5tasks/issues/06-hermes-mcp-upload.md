# 06: Hermes 经 MCP 直接上传文件到任务（PRJ001-23）

**Forgejo:** #23

**What to build:** Hermes 写好的结论或生成的图片，可以直接作为文件挂到指定任务，并拿到完整网址回给用户。规格见 `../spec.md`（#17）的「PRJ001-23」第 5、8 条。

**Blocked by:** #21

**Status:** ready-for-agent

验收测试：`tests/oa-5tasks/seam-1-attachment-ai.test.ts`（标 `#23 …` 的用例）。

- [ ] `tools/list` 给出这个工具，会话凭据必填。
- [ ] 文字和 base64 两种内容都能上传，任务里打开就是上传的内容。
- [ ] 返回附件名和以 `OA_PUBLIC_BASE_URL` 开头的完整网址。
- [ ] 权限跟随提问人；被拒绝时不留附件也不留文件。
- [ ] 需要确认的任务先出确认卡，确认后挂上的就是当时上传的内容；卡片记录里只存暂存令牌，不存文件内容。
- [ ] 单个文件超过 10MB、一次超过 5 个或合计超过 40MB 时明确拒绝，不能表现成「请求解析失败」。
- [ ] `docs/agents/ai-and-messages.md` 补上这个动作和三条通道的说明。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
