// MessageContent 依赖 IM store → Server Action → 数据库，先指向测试库
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SimpleMarkdown } from "@/components/oa/markdown";
import { MessageContent } from "@/components/im/content-render";
import { buildAiReplyDoc, markdownPreview } from "@/lib/ai/shared";
import { inlineText, parseInline, parseMarkdown, safeHref, wrapColumns, type MdBlock, type MdInline, type MdTable } from "@/lib/simple-markdown";
import { assertLinearTime } from "../linear-time";

/** 用户截图里 AI 助手的原样回复：表格上下都紧贴普通文字（没有空行），列表项里也有竖线 */
const SCREENSHOT = [
  "当前你可见的项目只有 1 个：",
  "**OA软件开发维护 (PRJ001)**",
  "- 状态: 进行中 | 负责人: admin | 成员: 仅你 1 人 | 可见范围: 私有",
  "- 开始日期: 2026-11-02 | 结束日期: 未设置 | 里程碑: 无",
  "待办任务（4 个，均未设截止日期）：",
  "| 编号 | 任务 | 优先级 | 状态 |",
  "|---|---|---|---|",
  "| PRJ001-1 | AI接入 | 低 | 待办 |",
  "| PRJ001-2 | 接入Hermes | 中 | 待办（子任务） |",
  "| PRJ001-7 | 实现右击菜单 | 中 | 待办 |",
  "| PRJ001-15 | 接入orca插件 | 中 | 待办（子任务） |",
  "提示：项目没有结束日期、没有里程碑，4 个待办也都没排期...",
].join("\n");

const render = (source: string, opts: { streaming?: boolean; compact?: boolean } = {}) =>
  renderToStaticMarkup(createElement(SimpleMarkdown, { source, compact: opts.compact ?? true, streaming: opts.streaming }));
const textOf = (html: string) => html.replace(/<[^>]+>/g, "");
const tables = (blocks: MdBlock[]) => blocks.filter((b): b is MdTable => b.type === "table");
const cells = (rows: MdInline[][]) => rows.map(inlineText);
const types = (nodes: MdInline[]) => nodes.map((n) => n.type);

describe("Markdown 表格：GFM 解析与大模型输出容错", () => {
  it("复现截图原文：前置段落、列表、表格、后置段落准确切分，列表项里的竖线不算表格", () => {
    const blocks = parseMarkdown(SCREENSHOT);
    assert.deepEqual(
      blocks.map((b) => b.type),
      ["paragraph", "list", "paragraph", "table", "paragraph"],
    );
    const list = blocks[1] as Extract<MdBlock, { type: "list" }>;
    assert.equal(inlineText(list.items[0].content), "状态: 进行中 | 负责人: admin | 成员: 仅你 1 人 | 可见范围: 私有");
    const t = blocks[3] as MdTable;
    assert.deepEqual(cells(t.head), ["编号", "任务", "优先级", "状态"]);
    assert.deepEqual(t.rows.map(cells), [
      ["PRJ001-1", "AI接入", "低", "待办"],
      ["PRJ001-2", "接入Hermes", "中", "待办（子任务）"],
      ["PRJ001-7", "实现右击菜单", "中", "待办"],
      ["PRJ001-15", "接入orca插件", "中", "待办（子任务）"],
    ]);
    const html = render(SCREENSHOT);
    assert.equal(html.match(/<table/g)?.length, 1);
    assert.equal(html.match(/<tr/g)?.length, 5);
    assert.match(html, /<li>状态: 进行中 \| 负责人: admin \| 成员: 仅你 1 人 \| 可见范围: 私有<\/li>/);
    assert.match(html, /<p[^>]*><span>提示：项目没有结束日期/);
    assert.doesNotMatch(textOf(html), /\|\s*-{3}|\|\s*编号|PRJ001-1 \|/);
  });

  it("没有分隔行的含竖线文字（• 列表、a | b、竖线开头的行）绝不误判为表格；单独的 --- 是分隔线", () => {
    const src = "• 状态: 进行中 | 负责人: admin\n状态: 进行中 | 负责人: admin\n| 只是 | 竖线 |\n选项 A | 选项 B\n---\n结束";
    const blocks = parseMarkdown(src);
    assert.equal(tables(blocks).length, 0);
    assert.deepEqual(
      blocks.map((b) => b.type),
      ["list", "paragraph", "hr", "paragraph"],
    );
    assert.doesNotMatch(render(src), /<table/);
  });

  it("左 / 中 / 右对齐：:--- / :---: / ---:，未标注的列默认左对齐", () => {
    const src = "| 左 | 中 | 右 | 默认 |\n| :--- | :---: | ---: | --- |\n| a | b | 12.50 | d |";
    const [t] = tables(parseMarkdown(src));
    assert.deepEqual(t.align, ["left", "center", "right", null]);
    const html = render(src);
    const th = [...html.matchAll(/<th [^>]*class="([^"]*)"/g)].map((m) => m[1]);
    const td = [...html.matchAll(/<td [^>]*class="([^"]*)"/g)].map((m) => m[1]);
    for (const cls of [th, td]) {
      assert.match(cls[0], /\btext-left\b/);
      assert.match(cls[1], /\btext-center\b/);
      assert.match(cls[2], /\btext-right\b/);
      assert.match(cls[3], /\btext-left\b/);
    }
  });

  it("首尾省略外侧竖线的写法也能识别；表格后紧跟的普通文字（不论是否含竖线）不并进表格", () => {
    const loose = parseMarkdown("编号 | 任务\n--- | ---\nA-1 | 写代码\nA-2 | 测试\n后续说明");
    assert.deepEqual(
      loose.map((b) => b.type),
      ["table", "paragraph"],
    );
    assert.deepEqual((loose[0] as MdTable).rows.map(cells), [
      ["A-1", "写代码"],
      ["A-2", "测试"],
    ]);
    const piped = parseMarkdown("| 编号 | 任务 |\n|---|---|\n| A-1 | 写代码 |\n备注：状态 | 负责人 都已同步");
    assert.deepEqual(
      piped.map((b) => b.type),
      ["table", "paragraph"],
    );
    assert.equal((piped[0] as MdTable).rows.length, 1);
  });

  it("单元格内支持粗体、斜体、行内代码、链接、删除线", () => {
    const src = "| 格式 | 示例 |\n|---|---|\n| 粗体 | **重点** |\n| 斜体 | *倾斜* |\n| 代码 | `npm i` |\n| 链接 | [文档](/docs/abc) |\n| 删除 | ~~作废~~ |\n| 混合 | **[任务](https://oa.test/t/1)** 与 `a` |";
    const [t] = tables(parseMarkdown(src));
    assert.deepEqual(
      t.rows.map((r) => types(r[1])),
      [["strong"], ["em"], ["code"], ["link"], ["del"], ["strong", "text", "code"]],
    );
    const html = render(src);
    assert.match(html, /<td[^>]*><strong class="font-semibold">重点<\/strong><\/td>/);
    assert.match(html, /<td[^>]*><em class="italic">倾斜<\/em><\/td>/);
    assert.match(html, /<td[^>]*><code[^>]*>npm i<\/code><\/td>/);
    assert.match(html, /<td[^>]*><a href="\/docs\/abc"[^>]*>文档<\/a><\/td>/);
    assert.match(html, /<td[^>]*><del[^>]*>作废<\/del><\/td>/);
    assert.match(html, /<strong class="font-semibold"><a href="https:\/\/oa.test\/t\/1" [^>]*target="_blank"[^>]*>任务<\/a><\/strong>/);
  });

  it("转义竖线 \\| 与行内代码里的竖线不切列", () => {
    const src = "| 表达式 | 说明 |\n|---|---|\n| x \\| y | 转义竖线 |\n| `a|b` | 代码里的竖线 |\n| `c\\|d` | 代码里转义 |\n| 结尾 \\| | 末尾转义 |";
    const [t] = tables(parseMarkdown(src));
    assert.equal(t.align.length, 2);
    assert.deepEqual(
      t.rows.map((r) => inlineText(r[0])),
      ["x | y", "a|b", "c|d", "结尾 |"],
    );
    assert.deepEqual(
      t.rows.map((r) => inlineText(r[1])),
      ["转义竖线", "代码里的竖线", "代码里转义", "末尾转义"],
    );
  });

  it("列数不一致容错：缺列补空、多写的列补出表头、表头与分隔行列数不同也照常显示", () => {
    const [t] = tables(parseMarkdown("| a | b | c |\n|---|---|\n| 1 |\n| 1 | 2 | 3 | 4 |\n| x | y | z | | |"));
    assert.equal(t.align.length, 4);
    assert.deepEqual(cells(t.head), ["a", "b", "c", ""]);
    assert.deepEqual(t.rows.map(cells), [
      ["1", "", "", ""],
      ["1", "2", "3", "4"],
      ["x", "y", "z", ""],
    ]);
    const html = render("| a | b | c |\n|---|---|\n| 1 |");
    assert.equal(html.match(/<td/g)?.length, 3);
  });

  it("表格在空行、标题、列表、引用、另一张表处正确结束", () => {
    const blocks = parseMarkdown("| a | b |\n|---|---|\n| 1 | 2 |\n| c | d | e |\n|---|---|---|\n| 3 | 4 | 5 |\n## 小结\n| k | v |\n| - | - |\n| 1 | 2 |\n- 列表\n\n| m | n |\n|:-:|:-:|\n> 引用");
    assert.deepEqual(
      blocks.map((b) => b.type),
      ["table", "table", "heading", "table", "list", "table", "quote"],
    );
    const ts = tables(blocks);
    assert.deepEqual(ts.map((t) => cells(t.head).join(",")), ["a,b", "c,d,e", "k,v", "m,n"]);
    assert.deepEqual(ts.map((t) => t.rows.length), [1, 1, 1, 0]);
  });

  it("代码块里的竖线与分隔行原样显示，不解析成表格；未闭合的代码块延续到末尾", () => {
    const blocks = parseMarkdown("```text\n| a | b |\n|---|---|\n```\n```js\nconst x = `a|b`;");
    assert.deepEqual(
      blocks.map((b) => b.type),
      ["code", "code"],
    );
    assert.equal((blocks[0] as Extract<MdBlock, { type: "code" }>).text, "| a | b |\n|---|---|");
    assert.equal((blocks[1] as Extract<MdBlock, { type: "code" }>).text, "const x = `a|b`;");
  });

  it("引用和列表项里的表格同样渲染", () => {
    const quote = parseMarkdown("> 引用里的表格：\n> | k | v |\n> |---|---|\n> | 1 | 2 |")[0] as Extract<MdBlock, { type: "quote" }>;
    assert.deepEqual(
      quote.children.map((b) => b.type),
      ["paragraph", "table"],
    );
    const list = parseMarkdown("- 项目 A\n  | k | v |\n  |---|---|\n  | 1 | 2 |\n- 项目 B")[0] as Extract<MdBlock, { type: "list" }>;
    assert.equal(list.items.length, 2);
    assert.deepEqual(
      list.items[0].children.map((b) => b.type),
      ["table"],
    );
    assert.match(render("- 项目 A\n  | k | v |\n  |---|---|\n  | 1 | 2 |"), /<li>项目 A<div[^>]*data-md-table[^>]*><table/);
  });
});

describe("Markdown 表格：SSE 流式输出", () => {
  it("逐字流式：表头出现后保持稳定、已完成的行不变、半截的最后一行直接进表格，全程不闪原始表格标记", () => {
    const chars = [...SCREENSHOT];
    const head = "编号,任务,优先级,状态";
    let firstTable = -1;
    for (let n = 1; n <= chars.length; n++) {
      const src = chars.slice(0, n).join("");
      const html = render(src, { streaming: true });
      assert.doesNotMatch(textOf(html), /\|\s*-|\|\s*编号|编号 \||PRJ001-\d+ \|/, `第 ${n} 个字符处出现了原始表格标记`);
      const ts = tables(parseMarkdown(src, { streaming: true }));
      if (firstTable < 0 && ts.length) firstTable = n;
      if (firstTable >= 0) {
        assert.equal(ts.length, 1, `第 ${n} 个字符处表格消失`);
        assert.equal(cells(ts[0].head).join(","), head);
      }
    }
    // 分隔行刚写出第一个「|」时就切换为表格
    assert.ok(chars.slice(0, firstTable).join("").endsWith("| 编号 | 任务 | 优先级 | 状态 |\n|"));

    // 已输出表头、分隔行和前 2 行，第 3 行还在半截追加中
    const partial = SCREENSHOT.slice(0, SCREENSHOT.indexOf("| PRJ001-7 | 实现右击菜单 |") + "| PRJ001-7 | 实现右".length);
    const [t] = tables(parseMarkdown(partial, { streaming: true }));
    assert.deepEqual(t.rows.map(cells), [
      ["PRJ001-1", "AI接入", "低", "待办"],
      ["PRJ001-2", "接入Hermes", "中", "待办（子任务）"],
      ["PRJ001-7", "实现右", "", ""],
    ]);
    const html = render(partial, { streaming: true });
    assert.equal(html.match(/<tr/g)?.length, 4);
  });

  it("流式中：还没等到分隔行的表头先不显示，分隔行写到一半即按表格显示，刚起头的「|」空行不画；生成结束后按普通文字显示", () => {
    const header = "待办任务：\n| 编号 | 任务 | 状态 |";
    assert.equal(render(header, { streaming: true }), render("待办任务：", { streaming: true }));
    assert.equal(render(`${header}\n`, { streaming: true }), render("待办任务：", { streaming: true }));
    assert.match(textOf(render(header)), /\| 编号 \| 任务 \| 状态 \|/);
    for (const delim of ["|", "|--", "|---|:-", "| --- | --- | ---: |"]) {
      const [t] = tables(parseMarkdown(`${header}\n${delim}`, { streaming: true }));
      assert.ok(t, delim);
      assert.deepEqual(cells(t.head), ["编号", "任务", "状态"]);
      assert.equal(t.rows.length, 0);
    }
    const [t] = tables(parseMarkdown(`${header}\n|---|---|---|\n| A-1 | 写代码 | 进行中 |\n|`, { streaming: true }));
    assert.equal(t.rows.length, 1);
  });

  it("流式中：半截链接只显示文字、未闭合的 ** 先不显示，代码块里的内容不受影响", () => {
    assert.equal(textOf(render("详见 [项目看板](/pms/proj", { streaming: true })), "详见 项目看板");
    assert.equal(textOf(render("| 链接 |\n|---|\n| [看板](https://oa", { streaming: true })), "链接看板");
    assert.equal(textOf(render("**OA软件开发维护 (PRJ0", { streaming: true })), "OA软件开发维护 (PRJ0");
    assert.match(render("**OA软件开发维护**", { streaming: true }), /<strong class="font-semibold">OA软件开发维护<\/strong>/);
    const code = render("```js\nconst a = `x **", { streaming: true });
    assert.equal(textOf(/<pre[^>]*>([\s\S]*)<\/pre>/.exec(code)![1]), "const a = `x **");
  });
});

describe("Markdown 渲染：XSS 防护", () => {
  it("原始 HTML 一律按文本显示，javascript: / data: / 协议相对地址的链接不生成 href", () => {
    const src = [
      "<script>alert(1)</script>",
      "| 字段 | 值 |",
      "|---|---|",
      "| <img src=x onerror=alert(1)> | [点我](javascript:alert(1)) |",
      '| <a href="javascript:alert(1)">x</a> | [大写](JaVaScRiPt:alert(1)) |',
      "[data](data:text/html;base64,PHNjcmlwdD4=) [协议相对](//evil.test) [反斜杠](/\\evil.test) [空白]( javascript:alert(1)) <javascript:alert(1)>",
      "![图](javascript:alert(1)) [安全](https://example.com/a_(b)) [站内](/docs/1) <https://oa.test/x>",
    ].join("\n");
    const html = render(src);
    // 没有真正的 script / img 元素，也没有任何元素带上事件属性（escape 后的文字不算）
    assert.doesNotMatch(html, /<(script|img|iframe)\b/i);
    assert.doesNotMatch(html, /<[^>]*\son\w+=/i);
    assert.doesNotMatch(html, /href="[^"]*(javascript|data):/i);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /<td[^>]*>&lt;img src=x onerror=alert\(1\)&gt;<\/td>/);
    assert.match(html, /<td[^>]*>点我<\/td>/);
    assert.deepEqual(
      [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]),
      ["https://example.com/a_(b)", "/docs/1", "https://oa.test/x"],
    );
    for (const f of ["src/components/oa/markdown.tsx", "src/components/oa/markdown-code.tsx", "src/components/im/content-render.tsx"]) assert.doesNotMatch(fs.readFileSync(f, "utf8"), /dangerouslySetInnerHTML/);
  });

  it("safeHref 白名单：http(s) / mailto / tel / 站内路径", () => {
    for (const ok of ["https://oa.test/a?b=1", "http://127.0.0.1:3000/x", "mailto:a@b.test", "tel:10086", "/pms/projects/1"]) assert.equal(safeHref(ok), ok);
    for (const bad of ["javascript:alert(1)", " JAVASCRIPT:alert(1)", "java\tscript:alert(1)", "data:text/html,1", "vbscript:x", "//evil.test", "/\\evil.test", "https:/x", "docs/1", "#top", ""]) {
      assert.equal(safeHref(bad), null, bad);
    }
  });
});

describe("Markdown 表格：视觉样式与窄屏横向滚动", () => {
  it("表格卡片只在内部横向滚动；表头浅底色 + 细分隔线，数据行悬停态；短列不折行、长文本列保留最小宽度换行", () => {
    const src = "| 编号 | 任务描述 | 状态 |\n|---|---|---|\n| PRJ001-15 | 接入 orca 插件，打通 IM 机器人与工作区的双向消息同步 | 待办（子任务） |";
    const [t] = tables(parseMarkdown(src));
    assert.deepEqual(wrapColumns(t), [false, true, false]);
    const html = render(src);
    assert.match(html, /<div class="my-2 max-w-full overflow-x-auto [^"]*rounded-lg border border-border\/70 bg-background\/80[^"]*" data-md-table="true">/);
    assert.match(html, /<table class="w-full [^"]*text-xs [^"]*sm:text-\[13px\]">/);
    assert.match(html, /<thead class="bg-muted\/60"><tr class="border-b border-border\/70">/);
    assert.match(html, /<tbody class="divide-y divide-border\/60"><tr class="[^"]*hover:bg-muted\/30">/);
    const td = [...html.matchAll(/<td class="([^"]*)"/g)].map((m) => m[1]);
    assert.ok(td.every((c) => /\bpx-2\.5\b/.test(c) && /\bpy-1\.5\b/.test(c)));
    assert.match(td[0], /whitespace-nowrap/);
    assert.match(td[1], /min-w-\[10em\]/);
    assert.doesNotMatch(td[1], /whitespace-nowrap/);
    assert.match(td[2], /whitespace-nowrap/);
    // border / background / muted 是在主题里定义的语义色（否则这些工具类不会生成样式）
    const css = fs.readFileSync("src/app/globals.css", "utf8");
    for (const token of ["--color-border", "--color-background", "--color-muted"]) assert.match(css, new RegExp(`${token}:\\s*#[0-9a-f]{6};`));
  });
});

describe("共享 Markdown：其他块与行内语法", () => {
  it("中文常见写法：**状态：**进行中 能加粗，snake_case 不变斜体，1~3 天不是删除线", () => {
    assert.deepEqual(types(parseInline("**状态：**进行中")), ["strong", "text"]);
    assert.deepEqual(types(parseInline("my_var_name 和 1~3 天")), ["text"]);
    assert.deepEqual(types(parseInline("***强调*** 与 *a **b** c*")), ["strong", "text", "em"]);
    assert.equal(textOf(render("```code``` 行内")), "code 行内");
  });

  it("嵌套列表、续行、任务列表；有序列表被打断后保持原序号", () => {
    const blocks = parseMarkdown("1. **第一步**\n   说明文字\n   - 子项 a\n     - 孙项\n2. 第二步\n\n3. 第三步\n\n中间说明\n\n4. 第四步\n- [ ] 待办\n- [x] 完成");
    assert.deepEqual(
      blocks.map((b) => b.type),
      ["list", "paragraph", "list", "list"],
    );
    const first = blocks[0] as Extract<MdBlock, { type: "list" }>;
    assert.equal(first.items.length, 3);
    assert.deepEqual(types(first.items[0].content), ["strong", "br", "text"]);
    assert.equal(first.items[0].children[0].type, "list");
    assert.equal((blocks[2] as Extract<MdBlock, { type: "list" }>).start, 4);
    const html = render("3. 第三步\n4. 第四步\n- [x] 完成");
    assert.match(html, /<ol start="3"/);
    assert.match(html, /<li class="list-none"><span aria-hidden="true"[^>]*>☑<\/span>完成<\/li>/);
  });

  it("异常输入不卡顿、不栈溢出：大量未闭合标记、超宽表格、深层嵌套的引用与列表", async () => {
    const inputs: [(n: number) => string, number][] = [
      [(n) => "_a ".repeat(n), 4000],
      [(n) => "**a ".repeat(n), 4000],
      [(n) => "[a](".repeat(n), 3000],
      [(n) => "[".repeat(n), 10000],
      [(n) => "`a ``b ".repeat(n), 2000],
      [(rows) => `${"| 列 ".repeat(300)}|\n${"|---".repeat(300)}|\n${`${"| 值 ".repeat(300)}|\n`.repeat(rows)}`, 100],
      [(n) => `${"> ".repeat(n)}深层引用`, 5000],
      [(n) => Array.from({ length: n }, (_, i) => `${" ".repeat(i * 2)}- 第 ${i} 层`).join("\n"), 2000],
    ];
    const parseAndRender = (src: string) => {
      parseMarkdown(src, { streaming: true });
      assert.ok(render(src).length > 0);
    };
    for (const [input, n] of inputs) await assertLinearTime(`Markdown ${JSON.stringify(input(2).slice(0, 16))}…`, parseAndRender, input, n);
  });

  it("会话列表单行预览去掉表格分隔行与外侧竖线", () => {
    assert.equal(
      markdownPreview("待办任务（4 个）：\n| 编号 | 任务 | 状态 |\n|---|:---:|---|\n| PRJ001-1 | **AI接入** | 待办 |\n提示：~~旧~~ 新"),
      "待办任务（4 个）： 编号 任务 状态 PRJ001-1 AI接入 待办 提示：旧 新",
    );
    assert.equal(markdownPreview("- 状态: 进行中 | 负责人: admin"), "状态: 进行中 | 负责人: admin");
  });
});

describe("接入点：IM 气泡 / AI Studio / 日报 / 文档内联 AI 共用同一个渲染器", () => {
  it("AI 回复消息（IM 与 AI Studio 共用 MessageContent）渲染为表格；生成中把 pending 作为 streaming 传入", () => {
    const done = renderToStaticMarkup(createElement(MessageContent, { content: buildAiReplyDoc(SCREENSHOT), meId: null }));
    assert.match(done, /data-ai-reply/);
    assert.equal(done.match(/<table/g)?.length, 1);
    assert.match(done, /<th [^>]*>编号<\/th>/);
    const head = "待办任务：\n| 编号 | 任务 |";
    const streaming = renderToStaticMarkup(createElement(MessageContent, { content: buildAiReplyDoc(head, { pending: true }), meId: null }));
    assert.doesNotMatch(streaming, /编号/);
    const finished = renderToStaticMarkup(createElement(MessageContent, { content: buildAiReplyDoc(head), meId: null }));
    assert.match(finished, /\| 编号 \| 任务 \|/);
    // 同事 / Webhook 机器人发的普通文本消息同样按 Markdown 渲染（流式状态只有 AI 回复才有）
    const plain = renderToStaticMarkup(createElement(MessageContent, { content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "| a | b |" }] }, { type: "paragraph", content: [{ type: "text", text: "|---|---|" }] }] }, meId: null }));
    assert.match(plain, /<table/);
  });

  it("各入口都走共享渲染器并传入流式状态", () => {
    const read = (f: string) => fs.readFileSync(f, "utf8");
    const body = read("src/components/im/content-render.tsx");
    assert.match(body, /<SimpleMarkdown source=\{text\} compact renderLink=\{renderLink\} streaming=\{!!attrs\.pending\} \/>/);
    assert.match(body, /<SimpleMarkdown source=\{source\} compact renderLink=\{renderLink\} atoms=\{atoms\} \/>/);
    const studio = read("src/components/ai-studio/studio-panel.tsx");
    assert.match(studio, /data-studio-msg="ai"[\s\S]*<MessageContent content=\{msg\.content\}/);
    assert.match(read("src/components/im/message-item.tsx"), /<MessageContent content=\{msg\.content\} meId=\{me\.id\} \/>/);
    assert.match(read("src/app/(app)/work/daily-report-card.tsx"), /<SimpleMarkdown source=\{ai\.text\} streaming=\{streaming\} compact/);
    assert.match(read("src/components/docs/editor/inline-ai.tsx"), /<SimpleMarkdown source=\{ai\.text\} streaming=\{streaming\} compact/);
    assert.match(read("src/app/(app)/oa/announcements/[id]/page.tsx"), /<SimpleMarkdown source=\{a\.content\} \/>/);
  });
});
