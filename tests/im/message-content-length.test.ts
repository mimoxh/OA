// parseMessageContent 的字数与链接识别（URL 解析加上限 #02 的内部用例）：字数按输入框的算法，@提及记为 @名字、硬换行和段落之间记为换行。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractLinks, parseMessageContent } from "@/lib/im/content";

const TOO_LONG = /消息不能超过 5000 字/;
const text = (t: string) => ({ type: "text", text: t });
const doc = (...paragraphs: unknown[][]) => ({ type: "doc", content: paragraphs.map((content) => ({ type: "paragraph", content })) });

describe("parseMessageContent 的字数", () => {
  it("硬换行计一个字：2500 + 换行 + 2499 恰好 5000 照常通过，再多一字被拒绝", () => {
    assert.equal(parseMessageContent(doc([text("字".repeat(2500)), { type: "hardBreak" }, text("字".repeat(2499))])).text.length, 5000);
    assert.throws(() => parseMessageContent(doc([text("字".repeat(2500)), { type: "hardBreak" }, text("字".repeat(2500))])), TOO_LONG);
  });

  it("段落之间计一个字：5000 字后面跟一个空段落被拒绝", () => {
    assert.throws(() => parseMessageContent(doc([text("字".repeat(5000))], [])), TOO_LONG);
  });
});

describe("extractLinks 的地址上限", () => {
  it("恰好 2048 字符的站内链接照常识别，2049 字符的跳过，后面正常的链接不受影响", () => {
    const head = "https://oa.example.com/pms/tasks/t1?x=";
    const at = `${head}${"a".repeat(2048 - head.length)}`;
    assert.deepEqual(extractLinks(at), [{ type: "task", id: "t1" }]);
    assert.deepEqual(extractLinks(`${at}a https://oa.example.com/docs/d2`), [{ type: "document", id: "d2" }]);
  });
});
