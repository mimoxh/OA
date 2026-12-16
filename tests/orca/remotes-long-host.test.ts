// 超长主机名不交给 URL 解析器：Linux x64 的 Node 上，WHATWG URL 的 IDNA 转换随非 ASCII 标签数平方增长（4 万个标签约 0.5 秒），
// 成员视图里的脱敏会同步卡住事件循环。超过上限的主机名改按可见拼写分类，主机部分超长的 URL 判为无法解析、按内网遮掉（fail-closed）。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hostToAscii, isInternalWebUrl, memberSafeWebUrl, redactInternalHosts, redactKnownHosts } from "@/lib/orca/remotes";

/** 600 个非 ASCII 标签：1200 个 UTF-16 单元，超过 1024 的上限 */
const LONG_LABELS = "例.".repeat(600);
const redactBoth = (input: string) => [redactInternalHosts(input), redactKnownHosts(input, ["nas"])];

describe("超长主机名不交给 URL 解析器（fail-closed）", () => {
  it("hostToAscii：1024 个 UTF-16 单元以内照常取 IDNA ASCII 形式，超过就返回 null", () => {
    const atLimit = `${"例.".repeat(506)}examples.com`;
    const overLimit = `${"例.".repeat(506)}examplesx.com`;
    assert.equal(atLimit.length, 1024);
    assert.equal(overLimit.length, 1025);
    assert.equal(hostToAscii(atLimit), `${"xn--fsq.".repeat(506)}examples.com`);
    assert.equal(hostToAscii(overLimit), null);
  });

  it("超长、以内网后缀结尾的裸主机名按可见拼写判内网，照样脱敏", () => {
    const host = `${LONG_LABELS}lab.home.arpa`;
    assert.deepEqual(redactBoth(host), ["内网地址", "内网地址"]);
    assert.deepEqual(redactBoth(`见 ${host} 失败`), ["见 内网地址 失败", "见 内网地址 失败"]);
  });

  it("超长、没有内网后缀的裸主机名按可见拼写判公网，原样保留", () => {
    const host = `${LONG_LABELS}example.com`;
    assert.deepEqual(redactBoth(`见 ${host} 失败`), [`见 ${host} 失败`, `见 ${host} 失败`]);
  });

  it("同样的内网主机名写在 URL 里照样脱敏", () => {
    assert.deepEqual(redactBoth(`https://${LONG_LABELS}lab.home.arpa/org/r`), ["[内网地址]", "[内网地址]"]);
  });

  it("主机部分超长、看起来是公网的 URL 无法安全判定，按内网遮掉", () => {
    const url = `https://${LONG_LABELS}example.com/org/r`;
    assert.deepEqual(redactBoth(url), ["[内网地址]", "[内网地址]"]);
    assert.deepEqual(redactBoth(`打开 ${url} 看看`), ["打开 [内网地址] 看看", "打开 [内网地址] 看看"]);
    assert.deepEqual(redactBoth(`https://user@${LONG_LABELS}example.com:8443/x`), ["[内网地址]", "[内网地址]"]);
    assert.equal(isInternalWebUrl(url), true);
    assert.equal(memberSafeWebUrl(url), null);
  });
});
