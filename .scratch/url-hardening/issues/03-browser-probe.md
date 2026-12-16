# 03: 内置浏览器探针：favicon、重定向地址、访问来源都用有上限的解析

**What to build:** 探测外部网页时，网页里的 favicon 链接超过 2048 字符或主机超长就当作无效，继续找下一个图标，最后退回站点的 `/favicon.ico`；目标网站返回的重定向地址主机超长或整个超过 8192 字符时，按现有的「无效的重定向地址」（`invalid_redirect`）拒绝，不再继续请求；访问来源（viewerOrigin）解析失败时按没有访问来源处理，探测照常完成。三处都用共用的有上限解析函数。规格见 `../spec.md` 的 Implementation Decisions 第 4 条。

**Blocked by:** 01

**Status:** ready-for-agent

验收测试：`tests/url-bounded/spec-03-browser-probe.test.ts`（标 `todo: "#03 …"` 的用例）。

- [ ] 正常的相对路径 favicon 照常解析。
- [ ] favicon 链接主机超长、或链接超过 2048 字符时，退回站点的 `/favicon.ico`；第一个无效时继续用后面有效的图标。
- [ ] 提取网页信息时，URL 解析器拿不到超长主机名，CPU 时间随长度线性增长。
- [ ] 重定向地址主机超长、或超过 8192 字符时，探测以 `invalid_redirect` 拒绝，只发出第一次请求。
- [ ] 访问来源的主机超长时，探测照常完成，URL 解析器拿不到超长主机名。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
