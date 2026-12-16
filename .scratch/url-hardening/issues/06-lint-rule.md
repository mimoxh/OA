# 06: lint 规则 oa/bounded-url-parse，迁走服务端代码里的直接解析

**What to build:** 新增自定义 lint 规则 `oa/bounded-url-parse`，对 `src/lib/**`、`src/app/**`、`server/**` 开启（共用模块自己除外），禁止直接解析 URL，报错信息写明改用 `parseUrlBounded` / `urlHostnameBounded`。把这三个目录里现有的直接解析全部迁到共用函数，不加豁免；`new URL(req.url)` 之类优先改用框架已经解析好的 `req.nextUrl`。AGENTS.md 的规则表加一行。规格见 `../spec.md` 的 Implementation Decisions 第 7 条。

**Blocked by:** 01, 02, 03, 04, 05

**Status:** ready-for-agent

验收测试：`tests/url-bounded/spec-06-lint-rule.test.ts`（标 `todo: "#06 …"` 的用例）。

- [ ] 规则报错：`new URL(变量)`、`new URL("字面量", base)`、`new globalThis.URL(...)`、`URL.canParse(...)`、`URL.parse(...)`、从 `url` / `node:url` 导入 `parse`、`resolve`、`format`、`domainToASCII`、`domainToUnicode`；报错信息含 `parseUrlBounded`。
- [ ] 规则不报：唯一参数是字符串字面量的 `new URL("...")`、`URLSearchParams`、`fileURLToPath`、`fetch`。
- [ ] 用仓库自己的 lint 配置：`src/lib`、`src/app`、`server` 下的文件报错；`src/components`、`tests`、共用模块自己不报。
- [ ] 三个目录里现有的直接解析全部迁走，`pnpm lint` 通过，没有新增豁免。
- [ ] AGENTS.md 规则表有这一行。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
