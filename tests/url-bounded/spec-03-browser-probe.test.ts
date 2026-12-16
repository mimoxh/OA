// URL 解析加上限 #03「内置浏览器探针：favicon、重定向地址、访问来源都用有上限的解析」（.scratch/url-hardening/issues/03-browser-probe.md）：
// favicon 链接超过 2048 字符或主机超长就当作无效，最后退回站点的 /favicon.ico；重定向地址主机超长或超过 8192 字符时以 invalid_redirect 拒绝；
// 访问来源解析失败时按没有访问来源处理。注入 fetchImpl 与 resolve，写法同 tests/browser/probe.test.ts。
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { BrowserProbeError, clearProbeCache, extractHtmlMetadata, probeWebPage } from "@/lib/browser/probe";
import { assertLinearTime } from "../linear-time";
import { assertParserNeverSawLongHost, LONG_HOST, OVERLONG_LATIN1_MARKER, urlInputsDuring } from "./support";

const TODO = "#03 内置浏览器探针：favicon、重定向地址、访问来源都用有上限的解析";
const BASE = new URL("https://site.example/path/page");
const DEFAULT_ICON = "https://site.example/favicon.ico";
const publicResolve = async () => [{ address: "93.184.216.34", family: 4 }];
const iconHtml = (...hrefs: string[]) =>
  `<html><head><title>站点</title>${hrefs.map((href) => `<link rel="icon" href="${href}">`).join("")}</head><body>正文</body></html>`;
/** 响应头只能是 latin1，所以重定向地址里的超长主机用 é 组成（与真实服务器发出 UTF-8 字节时 fetch 解码出的形状相同） */
const LONG_LATIN1_HOST = `${"é.".repeat(600)}example.com`;

/** 每次都回同一个重定向的假 fetch，记录调用次数 */
function redirectingFetch(location: string) {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    calls.push(String(input));
    return new Response(null, { status: 302, headers: { location } });
  };
  return { calls, fetchImpl };
}

afterEach(() => {
  clearProbeCache();
});

describe("#03 favicon 链接", () => {
  it("正常的相对路径 favicon 照常解析（今天就成立）", () => {
    assert.equal(extractHtmlMetadata(iconHtml("/assets/logo.svg"), BASE).faviconUrl, "https://site.example/assets/logo.svg");
  });

  it("前提：主机超长或很长的链接今天会被原样解析出来（今天就成立）", () => {
    assert.notEqual(extractHtmlMetadata(iconHtml(`//${LONG_HOST}/i.png`), BASE).faviconUrl, DEFAULT_ICON);
    assert.notEqual(extractHtmlMetadata(iconHtml(`/${"a".repeat(2100)}.png`), BASE).faviconUrl, DEFAULT_ICON);
  });

  it("主机超长时退回站点的 /favicon.ico", { todo: TODO }, () => {
    assert.equal(extractHtmlMetadata(iconHtml(`//${LONG_HOST}/i.png`), BASE).faviconUrl, DEFAULT_ICON);
  });

  it("链接超过 2048 字符时退回站点的 /favicon.ico", { todo: TODO }, () => {
    assert.equal(extractHtmlMetadata(iconHtml(`/${"a".repeat(2100)}.png`), BASE).faviconUrl, DEFAULT_ICON);
  });

  it("第一个图标无效时继续用后面有效的图标", { todo: TODO }, () => {
    assert.equal(extractHtmlMetadata(iconHtml(`//${LONG_HOST}/i.png`, "/ok.png"), BASE).faviconUrl, "https://site.example/ok.png");
  });

  it("提取网页信息时，URL 解析器拿不到超长主机名", { todo: TODO }, async () => {
    const inputs = await urlInputsDuring(() => extractHtmlMetadata(iconHtml(`//${LONG_HOST}/i.png`), BASE));
    assertParserNeverSawLongHost(inputs, "extractHtmlMetadata");
  });

  it("favicon 主机超长时，CPU 时间随长度线性增长", { todo: TODO }, async () => {
    await assertLinearTime("extractHtmlMetadata：超长 favicon 主机", (html) => extractHtmlMetadata(html, BASE), (n) => iconHtml(`//${"例.".repeat(n)}com/i.png`), 8000, 1000);
  });
});

describe("#03 重定向地址", () => {
  const rejectsAsInvalidRedirect = (fetchImpl: typeof fetch) =>
    assert.rejects(
      () => probeWebPage("https://start.example/", { resolve: publicResolve, fetchImpl }),
      (err: unknown) => err instanceof BrowserProbeError && err.code === "invalid_redirect",
    );

  it("主机超长时以 invalid_redirect 拒绝，只发出第一次请求，URL 解析器拿不到超长主机名", { todo: TODO }, async () => {
    const { calls, fetchImpl } = redirectingFetch(`https://${LONG_LATIN1_HOST}/next`);
    const inputs = await urlInputsDuring(() => rejectsAsInvalidRedirect(fetchImpl));
    assert.equal(calls.length, 1);
    assertParserNeverSawLongHost(inputs, "probeWebPage 重定向", OVERLONG_LATIN1_MARKER);
  });

  it("超过 8192 字符时以 invalid_redirect 拒绝，只发出第一次请求，URL 解析器拿不到它", { todo: TODO }, async () => {
    const { calls, fetchImpl } = redirectingFetch(`https://example.com/${"a".repeat(9000)}`);
    const inputs = await urlInputsDuring(() => rejectsAsInvalidRedirect(fetchImpl));
    assert.equal(calls.length, 1);
    assert.equal(inputs.find((s) => s.length > 8192)?.length, undefined, "URL 解析器不应收到超过 8192 字符的地址");
  });
});

describe("#03 访问来源", () => {
  it("访问来源的主机超长时，探测照常完成，URL 解析器拿不到超长主机名", { todo: TODO }, async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response("<html><head><title>正常页面</title></head><body>内容</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    let result = undefined as Awaited<ReturnType<typeof probeWebPage>> | undefined;
    const inputs = await urlInputsDuring(async () => {
      result = await probeWebPage("https://ok.example/", { resolve: publicResolve, fetchImpl, viewerOrigin: `https://${LONG_HOST}` });
    });
    assert.equal(result?.ok, true);
    assert.equal(result?.title, "正常页面");
    assertParserNeverSawLongHost(inputs, "probeWebPage 访问来源");
  });
});
