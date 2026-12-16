# 04: 桥节点回报：请求体上限 1 MiB，PR 链接最长 500 字符

**What to build:** Orca 桥节点调用的 complete、progress、fail、claim 四个接口像同步接口一样流式读取请求体，超过 1 MiB 返回 413 `payload_too_large`，不处理也不写数据。开发完成回报里的 PR 链接超过 500 字符视为没有（规则同现在「不合法即忽略」）。外链净化改用共用的有上限解析函数，所以已经存进库里的超长 PR 链接查看任务时直接不显示。规格见 `../spec.md` 的 Implementation Decisions 第 5 条。

**Blocked by:** 01

**Status:** ready-for-agent

验收测试：`tests/url-bounded/spec-04-bridge-receipts.test.ts`（标 `todo: "#04 …"` 的用例）。

- [ ] 正常的开发完成回报照常保存，任务的 Orca 面板显示 PR 链接。
- [ ] PR 链接超过 500 字符时视为没有，面板不显示。
- [ ] 库里已有的超长主机名 PR 链接，面板不显示。
- [ ] 外链净化遇到超长主机名返回 null，URL 解析器拿不到它。
- [ ] 四个接口的请求体超过 1 MiB 时返回 413 `payload_too_large`。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
