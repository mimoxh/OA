# 02: 聊天消息撤回后，任务里引用的文件不可再读（PRJ001-23）

**Forgejo:** #19

**What to build:** 有人在聊天里撤回了一个文件，任务里引用它的附件随即打不开、下载不了，列表里标明已失效。研发机器人经桥接节点拉取时也一样。规格见 `../spec.md`（#17）的「PRJ001-23」第 3 条。

**Blocked by:** None（可以立即开始）

**Status:** ready-for-agent

验收测试：`tests/oa-5tasks/seam-1-attachment-service.test.ts`、`tests/oa-5tasks/seam-1-attachment-bridge.test.ts`（标 `#19 …` 的用例）。

- [ ] 撤回后预览、下载、断点续传、带 `If-None-Match` 的重验都返回 410，不返回任何内容。
- [ ] 附件列表里标为不可用，没有链接，不显示原文件名。
- [ ] 桥接节点下载返回 410，任务上下文里不再列出这个文件。
- [ ] 没撤回的聊天文件不受影响；看不到任务的人仍然是 404。
- [ ] 界面上显示「原消息已撤回」，不显示成加载失败。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
