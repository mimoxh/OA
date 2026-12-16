// 超长主机名不交给 URL 解析器：Linux x64 的 Node 上，WHATWG URL 的 IDNA 转换随非 ASCII 标签数平方增长（4 万个标签约 0.5 秒），
// 成员视图里的脱敏会同步卡住事件循环。超过上限的主机名改按可见拼写分类，主机部分超长的 URL 判为无法解析、按内网遮掉（fail-closed）。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hostToAscii, isInternalWebUrl, memberSafeWebUrl, redactInternalHosts, redactKnownHosts } from "@/lib/orca/remotes";

/** 600 个非 ASCII 标签：1200 个 UTF-16 单元，超过 1024 的上限 */
const LONG_LABELS = "例.".repeat(600);
/** 与 remotes.ts 的上限相同；这里的输入路径都很短，送进解析器的整条 URL 也不该超过它 */
const MAX_PARSED_HOST_UNITS = 1024;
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

  it("URL 的主机部分按 WHATWG 规则找：特殊 scheme 后任意个 / 与 \\（或一个都没有）、首尾控制字符与空格、中间的 tab / 换行都不影响判定", () => {
    const host = `${LONG_LABELS}example.com`;
    for (const url of [
      `https:\\\\${host}/x`,
      `https:${host}/x`,
      `https:\t//${host}/x`,
      `https:///${host}/x`,
      `http:/\\/${host}/x`,
      `wss:${host}/x`,
      `FTP:/${host}/x`,
      ` \u0001https://${host}/x\n`,
      `ht\ttps://${host}/x`,
      `https://us\ner@${host}:8443/x`,
    ]) {
      assert.equal(isInternalWebUrl(url), true, JSON.stringify(url.slice(0, 12)));
    }
    assert.deepEqual(redactBoth(`https:///${host}/org/r`), ["[内网地址]", "[内网地址]"]);
  });

  it("文本脱敏与 URL 判定从不把超长主机名交给 URL 解析器", () => {
    const host = `${LONG_LABELS}example.com`;
    const hosts = [host, `${LONG_LABELS}lab.home.arpa`];
    const urls = [
      `https://${host}/x`,
      `https:\\\\${host}/x`,
      `https:${host}/x`,
      `https:\t//${host}/x`,
      `https:///${host}/x`,
      ` \u0001https://${host}/x`,
      `https://user@${host}:8443/x`,
    ];
    const RealURL = globalThis.URL;
    const parsed: string[] = [];
    globalThis.URL = class extends RealURL {
      constructor(url: string | URL, base?: string | URL) {
        parsed.push(String(url));
        super(url, base);
      }
    };
    try {
      for (const input of [...hosts, ...urls]) {
        redactBoth(input);
        redactBoth(`见 ${input} 失败`);
      }
      for (const input of hosts) hostToAscii(input);
      for (const input of urls) isInternalWebUrl(input);
    } finally {
      globalThis.URL = RealURL;
    }
    assert.ok(parsed.length > 0, "确实拦截到了 URL 解析");
    const longest = Math.max(...parsed.map((url) => url.length));
    assert.ok(longest < MAX_PARSED_HOST_UNITS, `URL 解析器收到了 ${longest} 个字符的输入`);
  });
});
