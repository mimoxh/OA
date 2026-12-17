# 01: 死代码清理

**What to build:** 删掉没人用的文件、导出和两个只打印警告的推送驱动桩，把从没被执行过的白板测试移进 `tests/`，同步因删除而过时的文档；行为不变，所有测试照常通过。规格见 `../spec.md` 的 Implementation Decisions 第 1 条。

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

验收测试：`tests/simplify-r1/spec-01-dead-code.test.ts`（标 `todo: "#01 …"` 的用例）。

- [ ] 8 个零引用文件（文档数据库的 6 个兼容壳、`pair-node-dialog.tsx`、`my-task-list.tsx`）和 jpush、getui 两个驱动桩已删除；推送驱动表只剩 realtime，`PUSH_DRIVERS` 里写的 jpush / getui 按未知名称告警并忽略。`tests/push/push-rules.test.ts` 只改因 jpush 模块不存在而失效的部分（参照原型）。
- [ ] 白板文字对齐的测试用 `git mv` 移到 `tests/docs/whiteboard-text-align.test.ts`，导入路径改好，由 `pnpm test` 收集并通过；`src/` 下不再有测试文件。
- [ ] 无人引用的导出：用盘点脚本在新基线上重跑，删除「原型清单」与「新基线上仍无人引用」的交集。汇报里列出三张清单：删了哪些；原型清单里因为新基线上已有引用而保留的；新基线上新出现、这次没删的。
- [ ] `publishOrcaSessionsClosed` 保留；`assertSafeOrcaIdentifier`、`isSafeRemoteName` 已删除。
- [ ] 同步过时文档：`docs/mobile/M2-device-checklist.md` 里启用 jpush / getui 的建议，以及 grep 到的其他引用已删文件或导出的文档。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
