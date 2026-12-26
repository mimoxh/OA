# 01: 任务附件增删留痕，上传前可接扫描（PRJ001-23）

**Forgejo:** #18

**What to build:** 不管从哪个入口给任务加附件或删附件，操作审计和任务动态里都能看到是谁、什么时候、动了哪个文件。上传的文件在落盘前经过一个可插拔的扫描钩子：默认放行，以后接杀毒或敏感内容检查时只注册一个扫描器。规格见 `../spec.md`（#17）的「PRJ001-23」第 1、2 条。

**Blocked by:** None（可以立即开始）

**Status:** ready-for-agent

验收测试：`tests/oa-5tasks/seam-1-attachment-service.test.ts`（标 `#18 …` 的用例）。

- [ ] 上传、关联聊天文件、关联云文档、删除各留一条审计，对象是任务，动作名 `attachment_added` / `attachment_removed`，审计页显示中文名，任务动态里也看得到。
- [ ] 审计文字不含云文档标题，也不含来源会话名。
- [ ] 新建任务、消息转任务带进来的附件同样留痕；内联图片不单独留痕。
- [ ] `src/lib/pms/attachment-scan.ts` 导出 `registerAttachmentScanner`，返回取消注册的函数；默认没有扫描器，全部放行。
- [ ] 扫描器拒绝时，正式上传和暂存上传都返回 422 和原因，不留附件也不留文件；扫描器自己出错按不通过处理。
- [ ] 不引入扫描依赖，不改数据库结构。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
