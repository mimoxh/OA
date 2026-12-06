import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  assertProbeUrlAllowed,
  BrowserProbeError,
  clearProbeCache,
  evaluateEmbeddability,
  extractHtmlMetadata,
  getProbeCacheSize,
  isBrowserProbePrivateLanAllowed,
  PROBE_CACHE_MAX,
  PROBE_CACHE_TTL_MS,
  PROBE_SNIPPET_MAX_CHARS,
  probeWebPage,
} from "@/lib/browser/probe";

const publicResolve = async () => [{ address: "93.184.216.34", family: 4 }];

afterEach(() => {
  clearProbeCache();
});

describe("Browser Probe：URL 协议校验与 SSRF 防护", () => {
  it("拒绝非法协议、含凭据 URL 与空地址", async () => {
    for (const bad of [
      "",
      "javascript:alert(1)",
      "data:text/html,<h1>hi</h1>",
      "file:///etc/passwd",
      "ftp://example.com/a.zip",
      "http://user:pass@example.com/",
    ]) {
      await assert.rejects(
        () => assertProbeUrlAllowed(bad, { resolve: publicResolve }),
        (err: unknown) => err instanceof BrowserProbeError && err.status === 400,
        `应拒绝非法地址：${bad}`,
      );
    }
  });

  it("始终拦截回环地址与云元数据地址（即使允许私有局域网）", async () => {
    const blocked = [
      "http://localhost:3000/",
      "http://sub.localhost/test",
      "http://127.0.0.1:8080/",
      "http://127.255.0.1/",
      "http://0.0.0.0:3000/",
      "http://[::1]:3000/",
      "http://[::ffff:127.0.0.1]/",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.100.100.200/latest/meta-data/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://[fd00:ec2::254]/",
    ];
    for (const url of blocked) {
      await assert.rejects(
        () => assertProbeUrlAllowed(url, { allowPrivateLan: true, resolve: publicResolve }),
        (err: unknown) => err instanceof BrowserProbeError && err.status === 403,
        `应拦截受限地址：${url}`,
      );
    }
  });

  it("拦截 DNS 解析到回环或云元数据 IP 的域名", async () => {
    await assert.rejects(
      () =>
        assertProbeUrlAllowed("http://evil.example.com/", {
          allowPrivateLan: true,
          resolve: async () => [{ address: "127.0.0.1", family: 4 }],
        }),
      (err: unknown) => err instanceof BrowserProbeError && err.code === "ssrf_blocked",
    );

    await assert.rejects(
      () =>
        assertProbeUrlAllowed("http://meta.example.com/", {
          allowPrivateLan: true,
          resolve: async () => [{ address: "169.254.169.254", family: 4 }],
        }),
      (err: unknown) => err instanceof BrowserProbeError && err.code === "ssrf_blocked",
    );
  });

  it("默认放行私有局域网段（如飞牛 NAS Forgejo / 1Panel），关闭开关后拦截", async () => {
    assert.equal(isBrowserProbePrivateLanAllowed(undefined), true);
    assert.equal(isBrowserProbePrivateLanAllowed("true"), true);
    assert.equal(isBrowserProbePrivateLanAllowed("false"), false);

    for (const lanUrl of [
      "http://192.168.124.220:3000/",
      "http://192.168.124.220:8642/",
      "http://10.0.0.12:8080/dashboard",
      "http://172.16.8.10/",
    ]) {
      const parsed = await assertProbeUrlAllowed(lanUrl, { allowPrivateLan: true });
      assert.equal(parsed.protocol, "http:");

      await assert.rejects(
        () => assertProbeUrlAllowed(lanUrl, { allowPrivateLan: false }),
        (err: unknown) => err instanceof BrowserProbeError && err.code === "private_lan_blocked",
      );
    }
  });

  it("重定向后的每一跳同样执行 SSRF 校验，拦截跳往 127.0.0.1 或元数据服务", async () => {
    const fetchMock: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1:3000/secret" },
      });

    await assert.rejects(
      () =>
        probeWebPage("https://example.com/start", {
          allowPrivateLan: true,
          resolve: publicResolve,
          fetchImpl: fetchMock,
        }),
      (err: unknown) => err instanceof BrowserProbeError && err.code === "ssrf_blocked",
    );
  });
});

describe("Browser Probe：X-Frame-Options / CSP frame-ancestors / Mixed Content 判定", () => {
  const targetHttps = new URL("https://external.example.com/page");
  const targetHttp = new URL("http://192.168.124.220:3000/repo");

  it("无防嵌响应头时允许 iframe 嵌入", () => {
    const r = evaluateEmbeddability({ finalUrl: targetHttps, viewerOrigin: "https://oa.example.com" });
    assert.equal(r.embeddableInIframe, true);
    assert.equal(r.blockReason, null);
  });

  it("正确识别 X-Frame-Options: DENY / SAMEORIGIN / ALLOW-FROM", () => {
    const deny = evaluateEmbeddability({
      finalUrl: targetHttps,
      xFrameOptions: "DENY",
      viewerOrigin: "https://oa.example.com",
    });
    assert.equal(deny.embeddableInIframe, false);
    assert.equal(deny.blockReason, "x-frame-options: DENY");

    const sameOriginCross = evaluateEmbeddability({
      finalUrl: targetHttps,
      xFrameOptions: "SAMEORIGIN",
      viewerOrigin: "https://oa.example.com",
    });
    assert.equal(sameOriginCross.embeddableInIframe, false);
    assert.equal(sameOriginCross.blockReason, "x-frame-options: SAMEORIGIN");

    const allowMatch = evaluateEmbeddability({
      finalUrl: targetHttps,
      xFrameOptions: "ALLOW-FROM https://oa.example.com",
      viewerOrigin: "https://oa.example.com",
    });
    assert.equal(allowMatch.embeddableInIframe, true);

    const allowMismatch = evaluateEmbeddability({
      finalUrl: targetHttps,
      xFrameOptions: "ALLOW-FROM https://other.example.com",
      viewerOrigin: "https://oa.example.com",
    });
    assert.equal(allowMismatch.embeddableInIframe, false);
  });

  it("正确解析 CSP frame-ancestors 各种组合（并优先于 X-Frame-Options）", () => {
    const none = evaluateEmbeddability({
      finalUrl: targetHttps,
      csp: "default-src 'self'; frame-ancestors 'none'",
      viewerOrigin: "https://oa.example.com",
    });
    assert.equal(none.embeddableInIframe, false);
    assert.match(none.blockReason ?? "", /frame-ancestors/);

    const selfBlocked = evaluateEmbeddability({
      finalUrl: targetHttps,
      csp: "frame-ancestors 'self'",
      viewerOrigin: "https://oa.example.com",
    });
    assert.equal(selfBlocked.embeddableInIframe, false);

    const wildcardAllowed = evaluateEmbeddability({
      finalUrl: targetHttps,
      xFrameOptions: "SAMEORIGIN",
      csp: "frame-ancestors https://*.example.com",
      viewerOrigin: "https://oa.example.com",
    });
    assert.equal(wildcardAllowed.embeddableInIframe, true);

    const starAllowed = evaluateEmbeddability({
      finalUrl: targetHttps,
      xFrameOptions: "DENY",
      csp: "frame-ancestors *",
      viewerOrigin: "https://oa.example.com",
    });
    assert.equal(starAllowed.embeddableInIframe, true);

    // 多条 CSP 策略同时存在时，任意一条限制均拦截
    const multiCsp = evaluateEmbeddability({
      finalUrl: targetHttps,
      csp: "frame-ancestors *, frame-ancestors 'self'",
      viewerOrigin: "https://oa.example.com",
    });
    assert.equal(multiCsp.embeddableInIframe, false);
  });

  it("HTTPS OA 页面嵌入 HTTP 目标时标记 mixed-content；HTTP OA 访问 HTTP 内网允许嵌入", () => {
    const mixed = evaluateEmbeddability({
      finalUrl: targetHttp,
      viewerOrigin: "https://oa.company.com",
    });
    assert.equal(mixed.embeddableInIframe, false);
    assert.equal(mixed.blockReason, "mixed-content");

    const lanHttp = evaluateEmbeddability({
      finalUrl: targetHttp,
      viewerOrigin: "http://192.168.124.220:3001",
    });
    assert.equal(lanHttp.embeddableInIframe, true);
  });

  it("识别附件下载头 content-disposition: attachment", () => {
    const r = evaluateEmbeddability({
      finalUrl: targetHttps,
      contentDisposition: 'attachment; filename="report.pdf"',
      viewerOrigin: "https://oa.example.com",
    });
    assert.equal(r.embeddableInIframe, false);
    assert.equal(r.blockReason, "content-disposition: attachment");
  });
});

describe("Browser Probe：HTML 解析、流式截断与 LRU 缓存", () => {
  it("提取 title、相对路径 favicon、description 与去标签正文摘录（截断至 ≤ 1500 字）", () => {
    const longParagraph = "这是一段很长的正文内容。".repeat(300);
    const html = [
      "<!doctype html><html><head>",
      "<title>  Forgejo &amp; Git 平台  </title>",
      '<meta name="description" content="私有代码托管 &quot;轻量化&quot; 实例">',
      '<link rel="shortcut icon" href="/assets/img/logo.svg">',
      "<style>body { color: red; }</style>",
      "<script>console.log('should not appear')</script>",
      "</head><body>",
      "<h1>欢迎使用 Forgejo</h1>",
      `<p>${longParagraph}</p>`,
      "</body></html>",
    ].join("");

    const meta = extractHtmlMetadata(html, new URL("http://192.168.124.220:3000/explore/repos"));
    assert.equal(meta.title, "Forgejo & Git 平台");
    assert.equal(meta.faviconUrl, "http://192.168.124.220:3000/assets/img/logo.svg");
    assert.equal(meta.description, '私有代码托管 "轻量化" 实例');
    assert.ok(meta.textSnippet);
    assert.ok(meta.textSnippet.includes("欢迎使用 Forgejo"));
    assert.ok(!meta.textSnippet.includes("should not appear"));
    assert.ok(meta.textSnippet.length <= PROBE_SNIPPET_MAX_CHARS);
  });

  it("响应流超出上限时主动中断流读取，不将超大响应读入内存", async () => {
    let chunksServed = 0;
    let cancelled = false;
    const chunkPayload = new TextEncoder().encode("A".repeat(32 * 1024));
    const headPayload = new TextEncoder().encode("<html><head><title>大页面</title></head><body><p>开头内容</p>");

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksServed === 0) {
          chunksServed++;
          controller.enqueue(headPayload);
          return;
        }
        if (chunksServed < 50) {
          chunksServed++;
          controller.enqueue(chunkPayload);
          return;
        }
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });

    const fetchMock: typeof fetch = async () =>
      new Response(stream, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });

    const res = await probeWebPage("https://big.example.com/huge", {
      resolve: publicResolve,
      fetchImpl: fetchMock,
      maxBytes: 64 * 1024,
      viewerOrigin: "https://oa.example.com",
    });

    assert.equal(res.ok, true);
    assert.equal(res.title, "大页面");
    assert.equal(cancelled, true, "达到字节上限后必须主动取消响应流");
    assert.ok(chunksServed <= 4, `不应读取全部 50 个分片，实际读取 ${chunksServed}`);
  });

  it("非 HTML 资源（PDF / 图片）优雅返回类型信息并取消响应体", async () => {
    let pdfCancelled = false;
    const pdfStream = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new Uint8Array(1024));
      },
      cancel() {
        pdfCancelled = true;
      },
    });
    const fetchMock: typeof fetch = async () =>
      new Response(pdfStream, {
        status: 200,
        headers: { "content-type": "application/pdf" },
      });

    const res = await probeWebPage("https://files.example.com/manual.pdf", {
      resolve: publicResolve,
      fetchImpl: fetchMock,
      viewerOrigin: "https://oa.example.com",
    });
    assert.equal(res.resourceKind, "pdf");
    assert.equal(res.embeddableInIframe, true);
    assert.equal(pdfCancelled, true);
  });

  it("命中 LRU 内存缓存、支持 refresh 跳过、过期失效与 128 条容量上限淘汰", async () => {
    let fetchCalls = 0;
    let fakeNow = 1_000_000;
    const fetchMock: typeof fetch = async (input) => {
      fetchCalls++;
      return new Response(`<title>Page ${String(input)}</title>`, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    };

    const first = await probeWebPage("https://cache.example.com/a", {
      resolve: publicResolve,
      fetchImpl: fetchMock,
      now: () => fakeNow,
      viewerOrigin: "https://oa.example.com",
    });
    assert.equal(first.cached, undefined);
    assert.equal(fetchCalls, 1);

    // 二次命中缓存
    const second = await probeWebPage("https://cache.example.com/a", {
      resolve: publicResolve,
      fetchImpl: fetchMock,
      now: () => fakeNow + 1000,
      viewerOrigin: "https://oa.example.com",
    });
    assert.equal(second.cached, true);
    assert.equal(fetchCalls, 1);

    // refresh 强制刷新
    await probeWebPage("https://cache.example.com/a", {
      resolve: publicResolve,
      fetchImpl: fetchMock,
      now: () => fakeNow + 2000,
      refresh: true,
      viewerOrigin: "https://oa.example.com",
    });
    assert.equal(fetchCalls, 2);

    // 超过 15 分钟 TTL 后重新探测
    fakeNow += PROBE_CACHE_TTL_MS + 5000;
    await probeWebPage("https://cache.example.com/a", {
      resolve: publicResolve,
      fetchImpl: fetchMock,
      now: () => fakeNow,
      viewerOrigin: "https://oa.example.com",
    });
    assert.equal(fetchCalls, 3);

    // 灌入超出 PROBE_CACHE_MAX（128）条不同 URL，缓存长度始终有界
    for (let i = 0; i < PROBE_CACHE_MAX + 15; i++) {
      await probeWebPage(`https://cache.example.com/item-${i}`, {
        resolve: publicResolve,
        fetchImpl: fetchMock,
        now: () => fakeNow,
        viewerOrigin: "https://oa.example.com",
      });
    }
    assert.equal(getProbeCacheSize(), PROBE_CACHE_MAX);
  });
});
