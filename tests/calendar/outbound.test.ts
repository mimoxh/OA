/** 外部日历的出站规则：用户填写的地址不能把请求引向内网或云元数据 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createCaldavAdapter, outboundFor } from "@/lib/calendar/adapters/caldav";
import { CalendarSyncError } from "@/lib/calendar/sync-error";
import { workflowSafeFetch, WorkflowOutboundError } from "@/lib/workflow/connect/outbound";

const resolveTo = (address: string) => async () => [{ address, family: 4 }];
const list = (serverUrl: string, ip: string) => createCaldavAdapter({ resolve: resolveTo(ip) }).listCalendars({ serverUrl, username: "u", secret: "top-secret", signal: AbortSignal.timeout(5_000) });
const blocked = (e: unknown) => e instanceof CalendarSyncError && e.code === "BLOCKED" && !e.message.includes("top-secret");

afterEach(() => delete process.env.CALENDAR_ALLOWED_HOSTS);

describe("外部日历的出站规则", () => {
  it("内网、环回、链路本地、云元数据都拦截，包括域名解析过去的", async () => {
    for (const ip of ["127.0.0.1", "10.0.0.5", "192.168.1.9", "172.16.0.1", "169.254.169.254", "100.100.100.200", "198.18.0.7", "0.0.0.0"]) await assert.rejects(list("https://dav.example.com/", ip), blocked, ip);
    for (const url of ["https://127.0.0.1/", "https://[::1]/", "https://169.254.169.254/", "https://localhost/", "https://metadata.google.internal/"]) await assert.rejects(list(url, "93.184.216.34"), blocked, url);
  });

  it("默认只走 https；管理员放行的主机可以是内网或 http，元数据地址仍然拦截", async () => {
    await assert.rejects(list("http://dav.example.com/", "93.184.216.34"), blocked);
    process.env.CALENDAR_ALLOWED_HOSTS = "nas.lan, meta.lan";
    assert.equal(outboundFor(new URL("http://nas.lan/")).allowPrivateNetwork, true);
    assert.equal(outboundFor(new URL("https://other.lan/")).allowPrivateNetwork, false);
    await assert.rejects(list("http://meta.lan/", "169.254.169.254"), blocked);
  });

  it("FakeIP 只对内置服务商放行", () => {
    for (const h of ["dav.qq.com", "caldav.163.com", "caldav.126.com"]) assert.equal(outboundFor(new URL(`https://${h}/`)).allowFakeIp, true, h);
    for (const h of ["dav.qq.com.evil.test", "evil.test"]) assert.equal(outboundFor(new URL(`https://${h}/`)).allowFakeIp, false, h);
  });

  it("重定向只在同一主机内跟随，不把凭据带到别处", async () => {
    const seen: string[] = [];
    const run = (location: string) =>
      createCaldavAdapter({
        fetch: async (input) => {
          seen.push(String(input));
          return new Response(null, { status: 302, headers: { location } });
        },
      }).get({ serverUrl: "https://dav.example.com/", username: "u", secret: "s" }, "/a.ics");
    for (const to of ["https://evil.test/", "http://dav.example.com/", "https://dav.example.com:8443/", "https://x:y@dav.example.com/"]) {
      seen.length = 0;
      await assert.rejects(run(to), blocked, to);
      assert.equal(seen.length, 1, to);
    }
    seen.length = 0;
    await assert.rejects(run("/loop"), blocked);
    assert.equal(seen.length, 4);
  });

  it("工作流的 HTTP 节点仍不能用 PROPFIND / REPORT", async () => {
    for (const method of ["PROPFIND", "REPORT"]) await assert.rejects(workflowSafeFetch("https://example.com/", { method }, { resolve: resolveTo("93.184.216.34") }), (e) => e instanceof WorkflowOutboundError && e.code === "invalid_request");
  });
});
