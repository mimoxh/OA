// 内置浏览器的 URL 解析上限（URL 解析加上限 #03 的内部用例）：地址栏 / 探针共用的 parseHttpUrl、apple-touch-icon 回退、正常的相对重定向。
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { assertProbeUrlAllowed, BrowserProbeError, clearProbeCache, extractHtmlMetadata, probeWebPage } from "@/lib/browser/probe";
import { parseHttpUrl } from "@/lib/browser/url";

const LONG_HOST = `${"例.".repeat(600)}example.com`;
const publicResolve = async () => [{ address: "93.184.216.34", family: 4 }];

afterEach(() => {
  clearProbeCache();
});

describe("parseHttpUrl 的主机上限", () => {
  it("主机超长的地址返回 null，探针按无效地址拒绝", async () => {
    assert.equal(parseHttpUrl(`https://${LONG_HOST}/`), null);
    await assert.rejects(
      () => assertProbeUrlAllowed(`https://${LONG_HOST}/`, { resolve: publicResolve }),
      (err: unknown) => err instanceof BrowserProbeError && err.code === "invalid_url",
    );
  });
});

describe("favicon 链接的上限", () => {
  const base = new URL("https://site.example/a/b");
  it("apple-touch-icon 回退同样跳过超长链接；恰好 2048 字符的链接照常解析", () => {
    const html = (href: string) => `<html><head><link rel="apple-touch-icon" href="${href}"></head></html>`;
    assert.equal(extractHtmlMetadata(html(`https://${LONG_HOST}/t.png`), base).faviconUrl, "https://site.example/favicon.ico");
    const at = `https://cdn.example/${"a".repeat(2048 - 24)}.png`;
    assert.equal(at.length, 2048);
    assert.equal(extractHtmlMetadata(html(at), base).faviconUrl, at);
  });
});

describe("重定向地址", () => {
  it("正常的相对重定向照常跟随到下一跳", async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      calls.push(String(input));
      if (calls.length === 1) return new Response(null, { status: 301, headers: { location: "/next?q=1" } });
      return new Response("<html><head><title>落地页</title></head></html>", { status: 200, headers: { "content-type": "text/html" } });
    };
    const result = await probeWebPage("https://start.example/a", { resolve: publicResolve, fetchImpl });
    assert.deepEqual(calls, ["https://start.example/a", "https://start.example/next?q=1"]);
    assert.equal(result.title, "落地页");
  });
});
