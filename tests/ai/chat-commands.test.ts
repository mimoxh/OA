import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { aiHelpText, aiReplyAttrs, buildAiReplyDoc, formatToolProgress, markdownPreview, parseAiCommand } from "@/lib/ai/shared";

describe("AI 聊天：斜杠命令与工具进度格式", () => {
  it("parseAiCommand：命令名紧跟斜杠，路径与普通文本不算命令", () => {
    assert.deepEqual(parseAiCommand("/new"), { name: "new", args: "" });
    assert.deepEqual(parseAiCommand("  /Model  gpt-4.1 "), { name: "model", args: "gpt-4.1" });
    assert.equal(parseAiCommand("/usr/bin 是什么"), null);
    assert.equal(parseAiCommand("你好 /new"), null);
    assert.equal(parseAiCommand("/"), null);
  });

  it("formatToolProgress：与 Hermes 网关一致，预览截断到 40 字", () => {
    assert.equal(formatToolProgress("🔍", "web_search"), "🔍 web_search");
    assert.equal(formatToolProgress("🔍", "web_search", "上海  天气"), '🔍 web_search："上海 天气"');
    const long = formatToolProgress("📖", "read", "字".repeat(60));
    assert.equal(long, `📖 read："${"字".repeat(39)}…"`);
  });

  it("buildAiReplyDoc：Markdown 标记、进度、输入中与回执标记都在 doc.attrs", () => {
    const doc = buildAiReplyDoc("第一行\n\n第三行", { progress: ["📋 我的工作台摘要"], pending: true });
    assert.deepEqual(aiReplyAttrs(doc), { format: "markdown", progress: ["📋 我的工作台摘要"], pending: true });
    assert.equal(doc.content.length, 3);
    assert.deepEqual(buildAiReplyDoc("", { pending: true }).content, []);
    assert.equal(aiReplyAttrs({ type: "doc", content: [] }), null);
  });

  it("markdownPreview：会话列表预览去掉 Markdown 标记", () => {
    assert.equal(markdownPreview("上海今天**晴**，`18°C`\n\n- 带伞\n- [详情](https://x.test)"), "上海今天晴，18°C 带伞 详情");
  });

  it("/help 列出全部命令", () => {
    const help = aiHelpText("hermes");
    for (const c of ["/new", "/reset", "/stop", "/model", "/help"]) assert.ok(help.includes(c), c);
  });
});
