// URL 解析加上限 #01「共用的有上限 URL 解析函数」（.scratch/url-hardening/issues/01-bounded-url-parse.md）：
// 主机部分超过 1024 个 UTF-16 单元、或整个字符串超过上限时返回 null，不交给 URL 解析器；其余输入与 new URL 结果一致。
// 主机部分按 WHATWG 的写法找（反斜杠、省略斜杠、夹 tab / 换行、开头的控制字符），Orca 文本脱敏用同一个上限。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hostToAscii, isInternalWebUrl, memberSafeWebUrl } from "@/lib/orca/remotes";
import { assertLinearTime } from "../linear-time";
import { assertParserNeverSawLongHost, LONG_HOST, LONG_LABELS, loadBoundedUrl, urlInputsDuring } from "./support";

const TODO = "#01 共用的有上限 URL 解析函数";

/** 结果应与 new URL 一致的普通输入：[输入, base] */
const ORDINARY: readonly (readonly [string, string?])[] = [
  ["https://example.com/a?b=1#c"],
  ["http://user:pw@例子.测试:8080/p"],
  ["HTTPS://EXAMPLE.com"],
  ["https:\\\\example.com\\a"],
  ["https:example.com/x"],
  ["ht\ttps://example.com/x"],
  ["  https://example.com/  "],
  ["wss://rt.example.com/rt?x=1"],
  ["/docs/1", "https://oa.example.com/x"],
  ["//cdn.example.com/a.png", "https://oa.example.com/"],
  ["\\\\cdn.example.com/a.png", "https://oa.example.com/"],
  ["mailto:someone@example.com"],
  ["ssh://git@github.com/mimoxh/OA.git"],
  ["file:///tmp/a.txt"],
];
const INVALID = ["not a url", "http://", "https://exa mple.com/", "http://[::1"];

/** 主机超长的各种写法：plain new URL 都能解析出这个超长主机，所以都必须在交给解析器之前被拦下 */
const LONG_FORMS: readonly (readonly [string, string?])[] = [
  [`https://${LONG_HOST}/x`],
  [`https:\\\\${LONG_HOST}/x`],
  [`https:${LONG_HOST}/x`],
  [`https:/\\${LONG_HOST}/x`],
  [`ht\ttps://${LONG_HOST}/x`],
  [`https:/\t/${LONG_HOST}/x`],
  [`https://\n${LONG_HOST}/x`],
  [` \u0001https://${LONG_HOST}/x`],
  [`HTTPS://${LONG_HOST}/x`],
  [`wss://${LONG_HOST}/rt`],
  [`ftp://${LONG_HOST}/f`],
  [`https://user:pass@${LONG_HOST}:8443/x`],
  [`//${LONG_HOST}/x`, "https://oa.example.com/"],
  [`\\\\${LONG_HOST}/x`, "https://oa.example.com/"],
  ["/x", `https://${LONG_HOST}/`],
];

/** 存进库的网页地址用这些写法带超长主机名时，脱敏要 fail-closed */
const LONG_WEB_URLS = [`https:\\\\${LONG_HOST}/x`, `https:${LONG_HOST}/x`, `ht\ttps://${LONG_HOST}/x`, ` https://${LONG_HOST}/x`];

describe("#01 前提（今天就成立）", () => {
  it("普通输入都能被 new URL 解析，无效输入都会抛错", () => {
    for (const [input, base] of ORDINARY) assert.doesNotThrow(() => new URL(input, base), JSON.stringify([input, base]));
    for (const input of INVALID) assert.throws(() => new URL(input), input);
  });

  it("new URL 能从这些写法里解析出超长主机，所以它们都是真实的绕过入口", () => {
    for (const [input, base] of LONG_FORMS) {
      assert.ok(new URL(input, base).hostname.length > 1024, JSON.stringify([input.slice(0, 24), base?.slice(0, 24)]));
    }
    for (const url of LONG_WEB_URLS) assert.ok(new URL(url).hostname.length > 1024, JSON.stringify(url.slice(0, 24)));
  });
});

describe("#01 共用模块的接口", () => {
  it("导出 MAX_URL_HOST_CHARS = 1024、MAX_URL_CHARS = 8192", { todo: TODO }, async () => {
    const api = await loadBoundedUrl();
    assert.equal(api.MAX_URL_HOST_CHARS, 1024);
    assert.equal(api.MAX_URL_CHARS, 8192);
  });

  it("普通地址的结果与 new URL 一致，无效地址返回 null", { todo: TODO }, async () => {
    const api = await loadBoundedUrl();
    for (const [input, base] of ORDINARY) {
      const expected = new URL(input, base);
      assert.equal(api.parseUrlBounded(input, base)?.href, expected.href, JSON.stringify([input, base]));
      assert.equal(api.urlHostnameBounded(input, base), expected.hostname, JSON.stringify([input, base]));
    }
    assert.equal(api.parseUrlBounded("/docs/1", new URL("https://oa.example.com/x"))?.href, "https://oa.example.com/docs/1", "base 可以是 URL 对象");
    for (const input of INVALID) {
      assert.equal(api.parseUrlBounded(input), null, input);
      assert.equal(api.urlHostnameBounded(input), null, input);
    }
  });
});

describe("#01 主机部分的上限", () => {
  const atLimit = `${"例.".repeat(506)}examples.com`;
  const overLimit = `${"例.".repeat(506)}examplesx.com`;

  it("主机部分恰好 1024 个 UTF-16 单元照常解析，1025 个返回 null", { todo: TODO }, async () => {
    const api = await loadBoundedUrl();
    assert.equal(atLimit.length, 1024);
    assert.equal(overLimit.length, 1025);
    const ascii = `${"xn--fsq.".repeat(506)}examples.com`;
    assert.equal(api.parseUrlBounded(`https://${atLimit}/x`)?.hostname, ascii);
    assert.equal(api.urlHostnameBounded(`https://${atLimit}/x`), ascii);
    assert.equal(api.parseUrlBounded(`https://${overLimit}/x`), null);
    assert.equal(api.urlHostnameBounded(`https://${overLimit}/x`), null);
  });

  it("各种 WHATWG 写法遇到超长主机名都返回 null", { todo: TODO }, async () => {
    const api = await loadBoundedUrl();
    for (const [input, base] of LONG_FORMS) {
      assert.equal(api.parseUrlBounded(input, base), null, JSON.stringify([input.slice(0, 24), base?.slice(0, 24)]));
      assert.equal(api.urlHostnameBounded(input, base), null, JSON.stringify([input.slice(0, 24), base?.slice(0, 24)]));
    }
  });

  it("上面这些写法里，URL 解析器都拿不到超长主机名", { todo: TODO }, async () => {
    const api = await loadBoundedUrl();
    const inputs = await urlInputsDuring(() => {
      for (const [input, base] of LONG_FORMS) {
        api.parseUrlBounded(input, base);
        api.urlHostnameBounded(input, base);
      }
    });
    assertParserNeverSawLongHost(inputs, "parseUrlBounded / urlHostnameBounded");
  });

  it("超长主机名的输入，CPU 时间随长度线性增长", { todo: TODO }, async () => {
    const api = await loadBoundedUrl();
    await assertLinearTime("parseUrlBounded：https:// 超长主机名", (s) => api.parseUrlBounded(s), (n) => `https://${"例.".repeat(n)}com/`, 8000, 1000);
    await assertLinearTime("urlHostnameBounded：https:\\\\ 超长主机名", (s) => api.urlHostnameBounded(s), (n) => `https:\\\\${"例.".repeat(n)}com/`, 8000, 1000);
  });
});

describe("#01 整个字符串的上限", () => {
  it("超过 maxChars（默认 8192）返回 null；userinfo 很长但主机正常时照常解析", { todo: TODO }, async () => {
    const api = await loadBoundedUrl();
    assert.equal(api.parseUrlBounded(`https://example.com/${"a".repeat(8200)}`), null);
    assert.equal(api.parseUrlBounded("https://example.com/abc", undefined, { maxChars: 10 }), null);
    assert.equal(api.parseUrlBounded("https://example.com/abc", undefined, { maxChars: 2048 })?.href, "https://example.com/abc");
    assert.equal(api.parseUrlBounded("/x", `https://example.com/${"a".repeat(8200)}`), null, "字符串 base 同样检查总长");
    assert.equal(api.urlHostnameBounded(`https://${"u".repeat(5000)}@example.com/`), "example.com");
  });

  it("非特殊 scheme 的主机不做 IDNA，只看总长", { todo: TODO }, async () => {
    const api = await loadBoundedUrl();
    const opaque = api.parseUrlBounded(`ssh://${LONG_LABELS}x/y`);
    assert.ok(opaque, "非特殊 scheme 的长主机应照常解析");
    assert.equal(opaque.protocol, "ssh:");
  });
});

describe("#01 Orca 文本脱敏用同一个上限", () => {
  it("hostToAscii 的边界等于 MAX_URL_HOST_CHARS", { todo: TODO }, async () => {
    const { MAX_URL_HOST_CHARS } = await loadBoundedUrl();
    const labels = "例.".repeat(Math.floor((MAX_URL_HOST_CHARS - 5) / 2));
    const atMax = `${labels}${"c".repeat(MAX_URL_HOST_CHARS - labels.length - 4)}.com`;
    const overMax = `${labels}${"c".repeat(MAX_URL_HOST_CHARS - labels.length - 3)}.com`;
    assert.equal(atMax.length, MAX_URL_HOST_CHARS);
    assert.equal(overMax.length, MAX_URL_HOST_CHARS + 1);
    assert.notEqual(hostToAscii(atMax), null);
    assert.equal(hostToAscii(overMax), null);
  });

  it("存进库的网页地址用反斜杠等写法带超长主机名时按内网处理，解析器拿不到超长主机名", { todo: TODO }, async () => {
    const inputs = await urlInputsDuring(() => {
      for (const url of LONG_WEB_URLS) {
        assert.equal(isInternalWebUrl(url), true, `isInternalWebUrl ${JSON.stringify(url.slice(0, 16))}`);
        assert.equal(memberSafeWebUrl(url), null, `memberSafeWebUrl ${JSON.stringify(url.slice(0, 16))}`);
      }
    });
    assertParserNeverSawLongHost(inputs, "isInternalWebUrl / memberSafeWebUrl");
  });
});
