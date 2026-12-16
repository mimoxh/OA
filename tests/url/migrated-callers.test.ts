// 从直接解析迁到有上限解析的调用方（URL 解析加上限 #06 的内部用例）：主机超长的输入走各自原有的「解析失败」分支，解析器拿不到它。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeAiBaseUrl } from "@/lib/ai/url";
import { normalizeUrlValue } from "@/lib/base/core/fields";
import { classifyLinkClick } from "@/lib/browser/url";
import { maskUrl, validateOutboundUrl } from "@/lib/im/webhook-crypto";
import { hostToAscii, isInternalWebUrl, redactInternalHosts } from "@/lib/orca/remotes";
import { parseRemoteLocation } from "@/lib/orca/v3/canonical-remote";
import { assertParserNeverSawLongHost, LONG_HOST, urlInputsDuring } from "../url-bounded/support";

describe("迁到有上限解析的调用方", () => {
  it("主机超长时各自按无效地址处理，URL 解析器拿不到超长主机名", async () => {
    const url = `https://${LONG_HOST}/x`;
    const inputs = await urlInputsDuring(() => {
      assert.throws(() => validateOutboundUrl(url, { allowPrivate: true }), /Outbound URL 格式不正确/);
      assert.equal(maskUrl(url), "（无效地址）");
      assert.throws(() => normalizeAiBaseUrl(url), /服务地址格式不正确/);
      assert.equal(normalizeUrlValue(url), null);
      assert.equal(normalizeUrlValue(`${LONG_HOST}/x`), null);
      assert.equal(parseRemoteLocation(`https://${LONG_HOST}/o/r.git`), null);
      assert.deepEqual(classifyLinkClick({ href: url, currentOrigin: "https://oa.example.com" }), { action: "passthrough" });
    });
    assertParserNeverSawLongHost(inputs, "迁移后的调用方");
  });

  it("Orca 文本脱敏只限主机部分：路径超过 8192 字符的公网链接照常判公网、原样保留", () => {
    const url = `https://example.com/${"a".repeat(9000)}`;
    assert.equal(isInternalWebUrl(url), false);
    assert.equal(redactInternalHosts(`见 ${url} 失败`), `见 ${url} 失败`);
    assert.equal(hostToAscii("例子.测试"), "xn--fsqu00a.xn--0zwm56d");
  });
});
