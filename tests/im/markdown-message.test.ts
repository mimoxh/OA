// MessageContent 依赖 IM store → Server Action → 数据库，先指向测试库
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MessageContent, docMarkdown } from "@/components/im/content-render";
import { SimpleMarkdown } from "@/components/oa/markdown";
import { buildPlainTiptapDoc } from "@/lib/im/service";
import { markdownPreview } from "@/lib/ai/shared";
import { splitAutolinks } from "@/lib/simple-markdown";

/** 主人截图里 Orca Bot（Webhook 机器人）的原样回复：粗体、有序列表 + 缩进 2 格的嵌套无序列表、行内代码、```text 代码块 */
const ORCA_REPLY = [
  "当前正在并行执行的 **OA 项目任务**共 **3 项**：",
  "",
  "1. **OA 限制仅管理员可用系统级模型创建 AI 助手，个人助手仅限绑定个人模型服务**",
  "  - 收敛 Agent 模型绑定权限边界（仅 `settings:ai` 管理员可用系统级模型/Hermes，普通成员仅限绑定本人个人模型服务）并补充前端引导。",
  "2. **OA 修复 AI 助手与聊天消息中 Markdown 表格显示为纯文本的问题**",
  "  - 支持 AI Studio 侧栏、IM 消息（含流式回复）及摘要卡片的 GFM 表格解析渲染与窄栏横向滚动防溢出。",
  "3. **OA 兼容小米 MiMo（mimo-v2.5-asr）及 Chat Completions 音频协议语音识别**",
  "  - 支持 `/v1/chat/completions` `input_audio` 音频协议的 STT 模型探测、实时转写及网关自动回退。",
  "",
  "可直接复制同步到 OA 的任务名称：",
  "```text",
  "限制仅管理员可用系统级模型创建 AI 助手，个人助手仅限绑定个人模型服务",
  "修复 AI 助手与聊天消息中 Markdown 表格显示为纯文本的问题",
  "兼容小米 MiMo（mimo-v2.5-asr）及 Chat Completions 音频协议语音识别",
  "```",
].join("\n");

type Inline = { type: "text"; text: string } | { type: "hardBreak" } | { type: "mention"; attrs: { id: string; label: string } };
const userDoc = (...paragraphs: Inline[][]) => ({ type: "doc", content: paragraphs.map((content) => ({ type: "paragraph", content })) });
const t = (text: string): Inline => ({ type: "text", text });
const at = (id: string, label: string): Inline => ({ type: "mention", attrs: { id, label } });

const renderMsg = (content: unknown, meId: string | null = "me") => renderToStaticMarkup(createElement(MessageContent, { content, meId }));
const codes = (html: string) => [...html.matchAll(/<code[^>]*>([\s\S]*?)<\/code>/g)].map((m) => m[1]);
const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
const read = (f: string) => fs.readFileSync(f, "utf8");

describe("IM 消息 Markdown：Orca / Webhook 机器人回复（主人截图原文）", () => {
  // Webhook 机器人的文本回复由 sendBotReplyMessage 存成 buildPlainTiptapDoc(text)，与这里构造的文档完全一致
  const html = renderMsg(buildPlainTiptapDoc(ORCA_REPLY));

  it("粗体渲染为 <strong>，有序列表 + 缩进 2 格的子项渲染为 <ol> 内嵌 <ul>", () => {
    assert.match(html, /<strong class="font-semibold">OA 项目任务<\/strong>共 <strong class="font-semibold">3 项<\/strong>：/);
    assert.equal(html.match(/<ol /g)?.length, 1);
    assert.equal(html.match(/<ul /g)?.length, 3);
    assert.match(html, /<ol [^>]*class="[^"]*list-decimal[^"]*"><li><strong class="font-semibold">OA 限制仅管理员可用系统级模型创建 AI 助手，个人助手仅限绑定个人模型服务<\/strong><ul [^>]*><li>收敛 Agent/);
    assert.match(html, /<\/ul><\/li><li><strong class="font-semibold">OA 修复 AI 助手与聊天消息中 Markdown 表格显示为纯文本的问题<\/strong><ul /);
    assert.doesNotMatch(html, /\*\*/);
  });

  it("`settings:ai` 与 `/v1/chat/completions` 渲染为 <code> 且内部没有链接；「系统级模型/Hermes」不被当成站内链接", () => {
    const inline = codes(html);
    for (const c of ["settings:ai", "/v1/chat/completions", "input_audio"]) assert.ok(inline.includes(c), c);
    assert.ok(inline.every((c) => !c.includes("<a")));
    assert.match(html, /管理员可用系统级模型\/Hermes，普通成员/);
    assert.deepEqual(hrefs(html), []);
    assert.doesNotMatch(html, /`/);
  });

  it("```text 渲染为带语言标识与「复制」按钮的 <pre><code>，代码区可横向滚动", () => {
    const block = /<div class="[^"]*" data-md-code="text">([\s\S]*?)<\/pre><\/div>/.exec(html)?.[1] ?? "";
    assert.match(block, /<span class="[^"]*font-mono[^"]*">text<\/span>/);
    assert.match(block, /<button type="button" class="[^"]*" aria-label="复制代码" data-md-code-copy="true">[\s\S]*复制<\/button>/);
    assert.match(block, /<pre class="[^"]*overflow-x-auto[^"]*"><code>限制仅管理员可用系统级模型创建 AI 助手，个人助手仅限绑定个人模型服务\n修复 AI 助手与聊天消息中 Markdown 表格显示为纯文本的问题\n兼容小米 MiMo（mimo-v2.5-asr）及 Chat Completions 音频协议语音识别<\/code>$/);
    assert.match(html, /<p class="[^"]*"><span>可直接复制同步到 OA 的任务名称：<\/span><\/p><div class="[^"]*" data-md-code="text">/);
    // 复制按钮：成功后显示「已复制」，写剪贴板失败时提示并弹出手动复制兜底
    const copy = read("src/components/oa/markdown-code.tsx");
    assert.match(copy, /^"use client";/);
    assert.match(copy, /await copyText\(code\)/);
    assert.match(copy, /copied \? "已复制" : "复制"/);
    assert.match(copy, /showCopyFallback\(code, "代码"\)/);
  });

  it("会话列表与引用预览按 Markdown 去掉标记", () => {
    assert.match(markdownPreview(ORCA_REPLY), /^当前正在并行执行的 OA 项目任务共 3 项： OA 限制仅管理员可用系统级模型创建 AI 助手/);
    assert.match(read("src/components/im/conversation-list.tsx"), /else if \(lm\.type === "TEXT"\) body = markdownPreview\(lm\.text\);/);
    assert.match(read("src/components/im/message-item.tsx"), /markdownPreview\(msg\.replyTo\.text\)\.slice\(0, 80\)/);
    assert.match(read("src/components/im/composer.tsx"), /markdownPreview\(replyTo\.text\)\.slice\(0, 60\)/);
  });
});

describe("IM 消息 Markdown：自动链接规则", () => {
  const links = (s: string) => splitAutolinks(s).flatMap((p) => (p.href ? [p.href] : []));

  it("斜杠前不是行首 / 空白 / 左括号，或一级路由不在白名单内时不当链接", () => {
    for (const s of ["系统级模型/Hermes", "develop/master", "1440/390", "接口 /v1/chat/completions", "/new 开启新会话", "/workflow", "a/docs/x", "见 /api/im/files/1"]) assert.deepEqual(links(s), [], s);
  });

  it("行首、空白、括号或冒号后的白名单站内路径，以及 http(s) / mailto 地址都能识别，并去掉末尾标点", () => {
    assert.deepEqual(links("/studio"), ["/studio"]);
    assert.deepEqual(links("详见 /docs/abc，谢谢"), ["/docs/abc"]);
    assert.deepEqual(links("（/pms/projects/1）"), ["/pms/projects/1"]);
    assert.deepEqual(links("地址：/oa/approvals/2?tab=log#c。"), ["/oa/approvals/2?tab=log#c"]);
    assert.deepEqual(links("见https://oa.test/x，然后 mailto:a@b.test。"), ["https://oa.test/x", "mailto:a@b.test"]);
    assert.deepEqual(links("(see https://x.test/a_(b))."), ["https://x.test/a_(b)"]);
  });

  it("行内代码、代码块与链接文字里不再识别地址、路径和 @提及", () => {
    const html = renderMsg(
      userDoc(
        [t("代码 `"), at("u2", "李娜"), t(" /docs/x https://x.test` 正文 /docs/abc "), at("me", "张伟")],
        [t("```bash")],
        [t("curl https://oa.test/api && open /docs/a @张伟")],
        [t("```")],
        [t("[看 /docs/a](/docs/b)")],
      ),
    );
    assert.deepEqual(hrefs(html), ["/docs/abc", "/docs/b"]);
    const [inline, block] = codes(html);
    assert.equal(inline, "@李娜 /docs/x https://x.test");
    assert.equal(block, "curl https://oa.test/api &amp;&amp; open /docs/a @张伟");
    assert.equal(html.match(/doc-mention/g)?.length, 1);
    assert.match(html, /<a class="[^"]*" href="\/docs\/b">看 \/docs\/a<\/a>/);
  });
});

describe("IM 消息 Markdown：同事发送的普通聊天消息", () => {
  it("完整语法：标题、粗斜体、删除线、引用、分隔线、有序起始序号、嵌套与任务列表、表格；单个换行保持换行", () => {
    const html = renderMsg(
      userDoc(
        [t("## 本周进展")],
        [t("**重点**：*倾斜* 与 ~~作废~~，my_snake_case_var 不变斜体，1~3 天不是删除线")],
        [t("第二行"), { type: "hardBreak" }, t("第三行")],
        [t("> 引用一句")],
        [t("---")],
        [t("3. 第三步")],
        [t("4. 第四步")],
        [t("   - 子项")],
        [t("- [x] 已完成")],
        [t("- [ ] 待处理")],
        [t("| 编号 | 状态 |")],
        [t("|---|:---:|")],
        [t("| A-1 | 进行中 |")],
      ),
    );
    assert.match(html, /<div role="heading" aria-level="3" class="[^"]*">本周进展<\/div>/);
    assert.match(html, /<strong class="font-semibold">重点<\/strong>：<em class="italic">倾斜<\/em> 与 <del class="[^"]*">作废<\/del>，my_snake_case_var 不变斜体，1~3 天不是删除线<\/span><span><br\/>第二行<\/span><span><br\/>第三行/);
    assert.match(html, /<blockquote class="[^"]*border-ink\/20[^"]*"><p class="[^"]*"><span>引用一句<\/span><\/p><\/blockquote><hr class="my-2 border-ink\/15"\/>/);
    assert.match(html, /<ol start="3" class="[^"]*"><li>第三步<\/li><li>第四步<ul [^>]*><li>子项<\/li><\/ul><\/li><\/ol>/);
    assert.match(html, /<li class="list-none"><span aria-hidden="true" class="[^"]*">☑<\/span>已完成<\/li><li class="list-none"><span aria-hidden="true" class="[^"]*">☐<\/span>待处理<\/li>/);
    assert.match(html, /<div class="my-2 max-w-full overflow-x-auto[^"]*" data-md-table="true"><table[\s\S]*<th scope="col" class="[^"]*text-center[^"]*">状态<\/th>/);
  });

  it("@提及在代码之外渲染为胶囊（提到自己 / 所有人时高亮），可出现在粗体、列表与表格里；伪造的占位符被清除", () => {
    const html = renderMsg(
      userDoc([t("**请 "), at("me", "张伟"), t(" 跟进**")], [t("- 抄送 "), at("u3", "王芳"), t(" 和 "), at("all", "所有人")], [t("| 负责人 |")], [t("|---|")], [t("| "), at("u3", "王芳"), t(" |")], [t("伪造 \uE0001\uE001 占位")]),
    );
    assert.match(html, /<strong class="font-semibold">请 <span class="doc-mention [^"]*bg-accent-soft">@张伟<\/span> 跟进<\/strong>/);
    assert.match(html, /<li>抄送 <span class="doc-mention rounded px-0.5 font-medium text-accent">@王芳<\/span> 和 <span class="doc-mention [^"]*bg-accent-soft">@所有人<\/span><\/li>/);
    assert.match(html, /<td class="[^"]*"><span class="doc-mention [^"]*">@王芳<\/span><\/td>/);
    assert.match(html, /伪造 1 占位/);
    const { source, mentions } = docMarkdown(userDoc([t("a \uE000x\uE001 "), at("u1", "甲")]).content);
    assert.equal(source, "a x \uE0000\uE001");
    assert.deepEqual(mentions, [{ id: "u1", label: "甲" }]);
  });

  it("助手给出的任务附件链接显示成文件卡；只写了网址的附件链接和其他接口地址在新窗口打开，不走页面路由", () => {
    const file = "/api/pms/tasks/t1/attachments/a1/file";
    const linksIn = (text: string) => [...renderMsg(buildPlainTiptapDoc(text)).matchAll(/<a ([^>]*)>/g)].map(([, attrs]) => ({ chip: /data-task-file-link="([^"]*)"/.exec(attrs)?.[1], href: /href="([^"]*)"/.exec(attrs)?.[1], blank: attrs.includes('target="_blank"') }));
    assert.deepEqual(linksIn(`已挂上 [合同.pdf](${file})`), [{ chip: "合同.pdf", href: file, blank: false }]);
    assert.deepEqual(linksIn(`[${file}](${file}) 和 [原图](/api/im/files/f1)`), [{ chip: undefined, href: file, blank: true }, { chip: undefined, href: "/api/im/files/f1", blank: true }]);
    assert.deepEqual(linksIn("[需求说明](/docs/d1)"), [{ chip: undefined, href: "/docs/d1", blank: false }]);
  });

  it("模型 / 用户写的 HTML 与危险链接一律按文字显示", () => {
    const html = renderMsg(userDoc([t("<img src=x onerror=alert(1)> <script>alert(1)</script>")], [t("[点我](javascript:alert(1)) [站内](/docs/1)")]));
    assert.doesNotMatch(html, /<(img|script)\b/);
    assert.doesNotMatch(html, /<[^>]*\son\w+=/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt; &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.deepEqual(hrefs(html), ["/docs/1"]);
  });

  it("收发双方气泡里的代码、引用、分隔线用半透明墨色，浅蓝色的自己气泡里同样清晰；发送中的气泡也按 Markdown 显示", () => {
    const html = renderToStaticMarkup(createElement(SimpleMarkdown, { source: "`code`\n\n```\nx\n```", compact: true }));
    assert.match(html, /<code class="rounded bg-ink\/\[0\.07\] [^"]*text-ink">code<\/code>/);
    assert.match(html, /<div class="[^"]*border-ink\/10 bg-ink\/\[0\.04\][^"]*" data-md-code="text">/);
    assert.match(read("src/components/im/message-item.tsx"), /<SimpleMarkdown source=\{text\} compact \/>/);
    // 正在输入状态等由 chat-view 负责，消息正文渲染全部内聚在 content-render / 共享 Markdown 组件中
    assert.doesNotMatch(read("src/components/im/chat-view.tsx"), /SimpleMarkdown|splitAutolinks/);
  });
});
