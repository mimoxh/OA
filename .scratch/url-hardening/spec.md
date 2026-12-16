# 规格：URL 解析加上限（Linux x64 上超长非 ASCII 主机名的平方级解析）

## Problem Statement

生产上的 OA 只有一个 Node 进程，网关、页面、协同编辑和实时推送都在里面。Node 自带的 WHATWG URL 解析在 Linux x64 上处理「由很多非 ASCII 标签组成的长主机名」时，耗时随主机名长度平方增长：4 万个标签（约 8 万字符）约 0.26 秒，26 万个标签约 11 秒，解析期间整个服务卡住。macOS arm64 上是线性的，所以本地开发看不出来；GitHub Actions 上 Node 22.23.4 和 22.24.0、Intel 和 AMD 都能复现。

只读盘点（item #11 的报告）找到三处高风险入口：

1. 任何普通成员发一条 IM 消息，@提及的名字不计入 5000 字上限、也不限长，会被拼进消息文本，再被链接识别交给 URL 解析器。一条约 1 MB 的消息就能让全站卡住约 11 秒，可以反复发。
2. 内置浏览器探测网页时，外部网页里 favicon 的链接不限长；成员可以反复触发探测，每次约 0.4 到 1.6 秒。重定向地址也直接交给解析器。
3. Orca 桥节点回报指令结果的接口不限请求体，PR 链接也不限长；已入库的超长 PR 链接每次查看任务都会重新解析。

另外，Next 框架和几个公开入口会解析 Origin、Host、X-Forwarded-Host、Referer 这些请求头，只受 Node 16 KiB 的请求头上限约束，每次约 10 到 30 毫秒，不用登录就能触发。

## Solution

交给 URL 解析器的输入一律先过长度上限；超过上限按「解析失败」处理（fail-closed），各调用方已有的失败分支不变。具体是：

- 一个共用的、前后端都能用的有上限解析函数；主机部分上限 1024 个 UTF-16 单元（合法 DNS 名称的 ASCII 形式最多 253 字节），整个 URL 默认上限 8192。Orca 文本脱敏里已有的 1024 上限改用同一个常量。
- IM 消息按输入框现在的算法计字数（@提及记为「@名字」，换行也算），超过 5000 字拒绝；链接识别跳过超过 2048 字符的地址。
- 探针的 favicon 链接、重定向地址、访问来源都走有上限的解析；超长的 favicon 退回站点的 /favicon.ico，超长的重定向地址按「无效的重定向地址」拒绝。
- 桥节点回报指令的四个接口请求体上限 1 MiB，超过返回 413；PR 链接超过 500 字符视为没有；外链净化也走有上限的解析，已入库的超长 PR 链接查看时直接不显示。
- 生产网关在转发前检查 Origin、Host、X-Forwarded-Host（不超过 1100 字节）和 Referer（不超过 4096 字节），只允许可打印的 ASCII（0x20 到 0x7e），否则直接回 400，普通请求和 WebSocket 升级都一样。
- 新增 lint 规则，禁止在 src/lib、src/app、server 里直接解析 URL，把那里现有的直接解析全部迁到共用函数，不留豁免。

## User Stories

1. 作为 OA 的使用者，我希望某个成员发来的消息不能让全站卡住，这样我的页面、协同编辑和消息推送不会突然停摆。
2. 作为管理员，我希望任何成员都不能用一条消息让服务器长时间不响应，这样一个账号被滥用时影响有限。
3. 作为发消息的成员，我希望服务端计字数的方式和输入框一致，这样输入框允许发送的消息服务端不会拒绝，输入框拦下的服务端也不会放过。
4. 作为发消息的成员，我希望 @提及照常可用，普通长度的名字和多个 @提及都不受影响。
5. 作为发消息的成员，我希望超过 5000 字的消息得到和现在一样的「消息不能超过 5000 字」提示，@提及的名字也算在内。
6. 作为收消息的成员，我希望正常的站内链接（任务、文档、审批等）照常显示为引用卡片。
7. 作为 AI 助手、Hermes 推送和 Orca 群消息的接收者，我希望机器写进来的长文本同样不会因为一个超长链接卡住服务。
8. 作为使用内置浏览器的成员，我希望打开任何外部网页的探测都在可控时间内结束，不会因为网页里一个超长 favicon 链接把服务卡住。
9. 作为使用内置浏览器的成员，我希望超长或无效的 favicon 链接退回站点默认图标，页面照常显示标题和摘要。
10. 作为使用内置浏览器的成员，我希望目标网站返回超长重定向地址时，得到和现在一样的「无效的重定向地址」提示。
11. 作为使用内置浏览器的成员，我希望正常网页的标题、图标、摘要和防嵌入判断不受影响。
12. 作为 Orca 节点的所有者，我希望桥节点回报的超大请求被直接拒绝（413），不会拖慢 OA。
13. 作为查看任务的成员，我希望 PR 链接正常时照常显示，异常超长时不显示，而不是让页面变慢。
14. 作为查看任务的成员，我希望已经存进库里的超长 PR 链接也不再拖慢任务页。
15. 作为运维，我希望网关在请求到达应用之前就拦下超长或含非 ASCII 字符的 Origin、Host、X-Forwarded-Host、Referer，覆盖到框架自己的解析和不用登录的入口。
16. 作为运维，我希望经过 Nginx、Lucky、fnOS 等反向代理的正常请求（包括多级代理的 X-Forwarded-Host）不受网关检查影响。
17. 作为运维，我希望 WebSocket（协同编辑和实时推送）的升级请求同样受检查，正常连接不受影响。
18. 作为开发者，我希望有一个共用的有上限解析函数，不用在每个调用点自己判断长度。
19. 作为开发者，我希望在服务端代码里直接写 `new URL(变量)` 时 lint 立刻报错，并告诉我该用哪个函数。
20. 作为开发者，我希望单个字符串常量的 `new URL("...")` 和 `fileURLToPath` 之类不受 lint 限制。
21. 作为开发者，我希望 AGENTS.md 的规则表里能查到这条规则和执行它的检查。
22. 作为维护者，我希望这些保证在 Linux 的 CI 上被测出来，而不只是在 macOS 上看起来没问题。

## Implementation Decisions

- 新建一个不依赖 `next/*`、不加 `server-only`、前后端都能导入的模块，导出：

  ```ts
  /** 交给 WHATWG URL 解析器的主机部分上限（UTF-16 单元） */
  export const MAX_URL_HOST_CHARS = 1024;
  /** 整个 URL 字符串的默认上限 */
  export const MAX_URL_CHARS = 8192;
  export function parseUrlBounded(input: string, base?: string | URL, opts?: { maxChars?: number }): URL | null;
  export function urlHostnameBounded(input: string, base?: string | URL): string | null;
  ```

  - 输入超过 `maxChars`（默认 `MAX_URL_CHARS`）返回 `null`。
  - 按 WHATWG 的预处理找主机部分：先删掉任意位置的 tab、LF、CR，去掉首尾的 C0 控制字符和空格；特殊 scheme（http、https、ws、wss、ftp、file）在 `scheme:` 之后跳过任意个 `/` 或 `\`，到第一个 `/`、`\`、`?`、`#` 为止是 authority；没有 scheme、给了 base、并且以两个 `/` 或 `\` 开头时同样取 authority；最后一个 `@` 之后是主机（去掉端口）。主机超过 `MAX_URL_HOST_CHARS` 返回 `null`。非特殊 scheme 的主机是 opaque host，不做 IDNA，只看总长。
  - `base` 是字符串时同样检查；是 `URL` 对象时视为已经检查过。
  - 其余交给 `new URL`，抛异常时返回 `null`。
- Orca 文本脱敏（remotes 模块）的 `hostToAscii`、`urlHostname` 使用同一个 `MAX_URL_HOST_CHARS` 和同一套主机部分判断，删除各自的常量和私有实现；行为（超长裸主机名按可见拼写分类、主机部分超长的 URL 按内网遮掉）保持不变。
- IM 消息内容校验：字数按 `@提及` 记为 `@名字`、硬换行和段落之间记为换行来计算，与输入框的计数一致，超过 5000 抛出现有的「消息不能超过 5000 字」。链接识别对每个候选地址用 `parseUrlBounded(..., { maxChars: 2048 })`，返回 `null` 的跳过。
- 探针：favicon 链接超过 2048 字符直接当作无效，解析用 `parseUrlBounded`；无效时沿用现有的回退（其他图标，最后是站点的 `/favicon.ico`）。重定向地址用 `parseUrlBounded(loc, currentUrl)`，`null` 时抛出现有的 `invalid_redirect`。访问来源（viewerOrigin）的解析也走有上限的函数，失败时按没有访问来源处理。
- 桥节点：complete、progress、fail、claim 四个路由像同步接口一样流式读取请求体，上限 1 MiB，超过返回 413 `payload_too_large`，不写任何数据。回报里的 `prUrl` 超过 500 字符视为没有（沿用上一轮的值或为空，规则与现在「不合法即忽略」相同）。外链净化（safeExternalWebUrl）改用有上限的解析。
- 网关：普通请求和 upgrade 两个分支在转发前检查 `Origin`、`Host`、`X-Forwarded-Host`（每个不超过 `MAX_URL_HOST_CHARS + 76` = 1100 字节）和 `Referer`（不超过 4096 字节），只允许 0x20 到 0x7e。不合格时：普通请求回 400 JSON，不转发；upgrade 请求回 `HTTP/1.1 400 Bad Request` 后关闭连接，不连上游。健康检查和桌面控制接口不受影响。
- lint：新增自定义规则 `oa/bounded-url-parse`，对 `src/lib/**`、`src/app/**`、`server/**` 开启（共用函数自己的模块除外）。报错的写法：`new URL(...)`（唯一参数是字符串字面量时除外）、`new globalThis.URL(...)` / `new window.URL(...)`、`URL.canParse(...)`、`URL.parse(...)`，以及从 `url` / `node:url` 导入 `parse`、`resolve`、`format`、`domainToASCII`、`domainToUnicode`。不管 `fileURLToPath`、`pathToFileURL`、`URLSearchParams`、`fetch`。报错信息写明改用 `parseUrlBounded` / `urlHostnameBounded`。这三个目录里现有的直接解析全部迁走，不加豁免；`new URL(req.url)` 之类优先改用框架已经解析好的 `req.nextUrl`。AGENTS.md 规则表加一行。

## Testing Decisions

- 只测对外行为：Server Action、路由处理器、模块导出的函数、真实启动的网关、lint 规则本身。不测内部函数的调用顺序。
- 每张工单一份验收测试文件，命名 `tests/url-bounded/spec-<工单号>-*.test.ts`。工单还没实现的行为是真实断言，标 `{ todo: "#<工单号> …" }`，`pnpm test` 保持绿；实现一张工单时先删掉它的 todo 标记（变红），再让它通过。每个 todo 都必须因为功能缺失而失败，不能因为准备数据失败。
- 还不存在的接口按名字查找（变量路径的动态导入、`oaPlugin.rules[...]`），这样验收测试先提交也不影响类型检查。
- 「解析器拿不到超长主机名」用替换 `globalThis.URL` 的方式检查：记录每次构造时的参数，断言没有一次包含超长的标签串。
- 线性时间用仓库已有的 `assertLinearTime`（比较小、大两份输入的 CPU 时间比），不写毫秒上限。macOS 上本来就是线性，这类断言的价值在 Linux 的 CI 上。
- 先例：IM 和桥节点用 `tests/orca/v5-harness.ts`（真实 Server Action、假 Bridge 调真实路由）；探针沿用 `tests/browser/probe.test.ts` 注入 `fetchImpl` 和 `resolve` 的写法；lint 沿用 `tests/lint/oa-eslint-rules.test.ts` 的 RuleTester；网关参照 `tests/standalone/standalone-deploy.test.ts`，在随机端口启动。

## Out of Scope

- `src/components/**` 等其他目录里的直接解析和 lint 规则覆盖（以后再迁）。
- @提及的名字由客户端填写、可能被伪造的问题。
- 探针的频率限制。
- Linux 上 Latin-1 字母、百分号编码、`xn--` 形式的主机名是否同样平方增长（报告的 U1 到 U3），以及 NAS 的反向代理配置和 CPU 差异。
- Next.js 框架和依赖内部的其他解析入口（网关只覆盖请求头来源的那一类）。
- 镜像构建、推送和 NAS 部署。

## Further Notes

- 依据：item #11 的只读盘点报告（调用点清单、复现脚本、每处的证据行号）和 item #8 的两次 CI 探针数据。
- item #8 已在 remotes 模块加了 1024 上限，并在补 WHATWG 写法的主机部分判断；本任务的工单 1 把它们收进共用模块。
