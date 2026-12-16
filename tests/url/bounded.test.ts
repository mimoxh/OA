// 共用的有上限 URL 解析（src/lib/url/bounded.ts）的内部用例：验收测试（tests/url-bounded/spec-01-*）之外的边界写法。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_URL_HOST_CHARS, parseUrlBounded, urlHostnameBounded } from "@/lib/url/bounded";

const longHost = (units = MAX_URL_HOST_CHARS + 1) => `${"a".repeat(units - 4)}.com`;

describe("parseUrlBounded", () => {
  it("普通输入与 new URL 一致，抛错的输入返回 null", () => {
    assert.equal(parseUrlBounded("https://example.com/a")?.href, "https://example.com/a");
    assert.equal(parseUrlBounded("://nope"), null);
  });
});

describe("整个字符串的上限", () => {
  it("恰好 maxChars 照常解析，多一个返回 null；字符串 base 同样检查，URL 对象 base 不检查", () => {
    const at = `https://example.com/${"a".repeat(30 - 20)}`;
    assert.equal(at.length, 30);
    assert.equal(parseUrlBounded(at, undefined, { maxChars: 30 })?.href, at);
    assert.equal(parseUrlBounded(`${at}b`, undefined, { maxChars: 30 }), null);
    assert.equal(parseUrlBounded("/x", `${at}b`, { maxChars: 30 }), null);
    assert.equal(parseUrlBounded("/x", new URL(`${at}b`), { maxChars: 30 })?.href, "https://example.com/x");
  });
});

describe("主机部分的上限", () => {
  it("端口、userinfo 和路径 / 查询里的 @ 不计入主机部分", () => {
    const at = longHost(MAX_URL_HOST_CHARS);
    assert.equal(urlHostnameBounded(`https://u:p@${at}:8443/a@b?c@d#e@f`), at);
    assert.equal(urlHostnameBounded(`https://${at}?${"q".repeat(2000)}`), at);
    assert.equal(urlHostnameBounded(`https://${longHost()}:8443/`), null);
    assert.equal(urlHostnameBounded(`https://a@b@${longHost()}/`), null);
  });
});

describe("特殊写法", () => {
  it("方括号 IPv6 带端口照常解析；非特殊 scheme 和 base 下的单斜杠路径不算主机部分", () => {
    assert.equal(urlHostnameBounded("http://[::1]:3000/x"), "[::1]");
    assert.equal(parseUrlBounded(`git+ssh://${longHost()}/repo`)?.protocol, "git+ssh:");
    assert.equal(parseUrlBounded(`/${longHost()}`, "https://oa.example.com/")?.pathname, `/${longHost()}`);
    assert.equal(parseUrlBounded(`//${longHost()}/x`, "ssh://git@example.com/"), null);
  });

  it("首尾的 C0 控制字符和空格、夹在 scheme 后的换行都按 WHATWG 先去掉再找主机", () => {
    assert.equal(urlHostnameBounded("\u0000 https://example.com/ \u001f"), "example.com");
    assert.equal(urlHostnameBounded(`\u001fhttps:\r\n//${longHost()}/`), null);
    assert.equal(urlHostnameBounded(`FILE://${longHost()}/tmp`), null);
  });
});
