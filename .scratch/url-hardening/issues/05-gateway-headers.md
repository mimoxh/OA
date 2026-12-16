# 05: 生产网关：检查 Origin、Host、X-Forwarded-Host、Referer

**What to build:** 生产网关在把请求转发给应用之前，检查 `Origin`、`Host`、`X-Forwarded-Host`（每个不超过 `MAX_URL_HOST_CHARS + 76` = 1100 字节）和 `Referer`（不超过 4096 字节），只允许可打印的 ASCII（0x20 到 0x7e）。不合格的普通请求直接回 400 JSON，不转发；不合格的 WebSocket 升级请求回 `HTTP/1.1 400 Bad Request` 后关闭连接，不连上游。健康检查和桌面控制接口不经过这项检查。经过反向代理的正常请求（包括多级代理逗号分隔的 `X-Forwarded-Host`）不受影响。规格见 `../spec.md` 的 Implementation Decisions 第 6 条。

**Blocked by:** 01

**Status:** ready-for-agent

验收测试：`tests/url-bounded/spec-05-gateway-headers.test.ts`（标 `todo: "#05 …"` 的用例）。

- [ ] 正常请求、恰好 1100 字节的 Origin、恰好 4096 字节的 Referer、多级代理的 X-Forwarded-Host 照常转发。
- [ ] Origin、Host、X-Forwarded-Host 超过 1100 字节，或 Referer 超过 4096 字节时回 400，上游收不到请求。
- [ ] 这四个头含非 ASCII 字节时回 400，上游收不到请求。
- [ ] WebSocket 升级请求同样检查：不合格时回 400，上游收不到连接；正常的升级照常转发。
- [ ] 健康检查不受这项检查影响。
- [ ] `pnpm lint`、`pnpm typecheck`、`pnpm test` 全过。
