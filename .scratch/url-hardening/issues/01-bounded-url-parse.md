# 01: 共用的有上限 URL 解析函数

**What to build:** 一个前后端都能导入的共用模块，任何地方要解析外来的 URL 都先经过它：主机部分超过 1024 个 UTF-16 单元、或整个字符串超过上限时直接返回 `null`，不交给 URL 解析器；其余输入的结果与 `new URL` 完全一致。Orca 文本脱敏里已有的 1024 上限改用这个模块的常量和主机部分判断，行为不变。规格见 `../spec.md` 的 Implementation Decisions 第 1、2 条。

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

验收测试：`tests/url-bounded/spec-01-bounded-parse.test.ts`（标 `todo: "#01 …"` 的用例）。

- [ ] 导出 `MAX_URL_HOST_CHARS`（1024）、`MAX_URL_CHARS`（8192）、`parseUrlBounded`、`urlHostnameBounded`。
- [ ] 普通地址（含 userinfo、端口、IDN、相对地址加 base、`//` 开头加 base、`mailto:`、`ssh://`、反斜杠写法）的结果与 `new URL` 一致；无效地址返回 `null`。
- [ ] 主机部分恰好 1024 个单元照常解析，1025 个返回 `null`。
- [ ] `https:\\`、`https:` 不带斜杠、`https:/\`、scheme 或 authority 里夹 tab / CR / LF、开头带控制字符或空格、大写 scheme、`wss:` / `ftp:`、带 userinfo 和端口、`//` 或 `\\` 开头加 base、字符串 base 的主机超长，这些写法遇到超长主机名都返回 `null`。
- [ ] 整个字符串超过 `maxChars`（默认 8192）返回 `null`；userinfo 很长但主机正常时照常解析；非特殊 scheme 只看总长。
- [ ] 上面所有写法里，URL 解析器都拿不到超长主机名。
- [ ] 超长主机名的输入，CPU 时间随长度线性增长（`assertLinearTime`）。
- [ ] Orca 文本脱敏：`hostToAscii` 的边界等于 `MAX_URL_HOST_CHARS`；存进库的网页地址用反斜杠等写法带超长主机名时，`isInternalWebUrl` 为 true、`memberSafeWebUrl` 为 null，解析器拿不到超长主机名。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
