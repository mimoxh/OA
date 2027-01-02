// 弹窗关闭方式、表单行与按钮层级：逐个检查源码里的每一个弹窗，新写的弹窗也受约束
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { ActionField, Input } from "@/components/ui/input";

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function tsxFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) tsxFiles(rel, out);
    else if (rel.endsWith(".tsx")) out.push(rel);
  }
  return out;
}

type Tag = { at: string; file: string; name: string; attrs: Map<string, string>; source: string };

/** 源码里名字在 names 中的 JSX 元素 */
function elements(names: string[]): Tag[] {
  const found: Tag[] = [];
  for (const file of tsxFiles("src")) {
    const text = read(file);
    if (!names.some((name) => text.includes(`<${name}`))) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node: ts.Node) => {
      const opening = ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : null;
      const name = opening?.tagName.getText();
      if (opening && name && names.includes(name)) {
        const attrs = new Map<string, string>();
        for (const attr of opening.attributes.properties) if (ts.isJsxAttribute(attr)) attrs.set(attr.name.getText(), attr.initializer?.getText() ?? "");
        found.push({ at: `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`, file, name, attrs, source: node.getText() });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

const dialogs = elements(["DialogContent"]);
const PRIMITIVE = "src/components/ui/dialog.tsx";

/** 有 footer、但没有「取消」的弹窗：里面没有要保存的输入，或者操作点了就生效 */
const NO_CANCEL = new Map([
  ["src/app/(app)/oa/calendar/event-dialog.tsx", "日程详情：只有接受 / 拒绝与会议入口"],
  ["src/app/(app)/oa/calendar/sync-drawer.tsx", "一次性密钥：「我已保存」"],
  ["src/components/contacts/background-dialog.tsx", "个性化背景：选了就保存，footer 是「恢复默认」"],
  ["src/components/im/message-item.tsx", "图片预览：footer 是下载原图"],
  ["src/components/settings/ai-mcp.tsx", "一次性密钥：「我已保存」"],
  ["src/components/settings/webhook-bots.tsx", "一次性密钥：「我已保存」"],
  ["src/components/workflow/workflow-webhooks-section.tsx", "一次性密钥：「我已保存」"],
]);

describe("弹窗关闭方式", () => {
  it("扫描覆盖到全站弹窗", () => assert.ok(dialogs.length > 90, `只找到 ${dialogs.length} 个`));

  it("没有右上角 ×：全站只有全屏预览的「返回」和底部菜单的「取消」用 D.Close", () => {
    const closes = elements(["D.Close", "DialogClose"]).map((el) => [el.file, /aria-label="返回"|取消/.test(el.source)]);
    assert.deepEqual(closes, [
      ["src/components/file-preview/file-preview-dialog.tsx", true],
      ["src/components/mobile/action-sheet.tsx", true],
      ["src/components/mobile/image-viewer.tsx", true],
      ["src/components/mobile/mobile-more.tsx", true],
    ]);
    assert.doesNotMatch(read(PRIMITIVE), /lucide-react|aria-label="关闭"/);
  });

  it("没有孤立的「关闭」按钮：footer 里有「关闭」时一定还有主按钮", () => {
    const lone = dialogs.filter((el) => />\s*关闭\s*</.test(el.attrs.get("footer") ?? "") && !/variant="primary"/.test(el.attrs.get("footer")!));
    assert.deepEqual(lone.map((el) => el.at), []);
  });

  it("去掉 × 之后，每个带 footer 的表单都有「取消」", () => {
    const missing = dialogs.filter((el) => {
      const footer = el.attrs.get("footer");
      return footer && !footer.includes("取消") && !NO_CANCEL.has(el.file);
    });
    assert.deepEqual(missing.map((el) => el.at), []);
  });

  it("只显示一次的密钥 / 凭据：点遮罩和 Esc 都关不掉，只能点「我已保存」", () => {
    const oneTime = dialogs.filter((el) => /我已保存/.test(el.attrs.get("footer") ?? "") || /仅显示这一次|只显示一次|无法再次查看/.test(el.attrs.get("description") ?? ""));
    assert.deepEqual(oneTime.map((el) => el.file), ["src/app/(app)/oa/calendar/sync-drawer.tsx", "src/components/settings/ai-mcp.tsx", "src/components/settings/webhook-bots.tsx", "src/components/workflow/workflow-webhooks-section.tsx"]);
    for (const el of oneTime) {
      assert.equal(el.attrs.get("unsaved"), '"acknowledge"', el.at);
      assert.match(el.attrs.get("footer") ?? "", /^\{\s*<Button variant="primary" onClick=\{onClose\}>\s*我已保存\s*<\/Button>\s*\}$/, el.at);
    }
    assert.deepEqual(dialogs.filter((el) => el.attrs.get("unsaved") === '"acknowledge"' && !oneTime.includes(el)).map((el) => el.at), []);
  });

  it("每个 Radix 弹窗都是 aria-modal，且有标题", () => {
    const contents = elements(["D.Content"]);
    assert.ok(contents.length >= 14);
    assert.deepEqual(contents.filter((el) => el.attrs.get("aria-modal") !== '"true"').map((el) => el.at), []);
    for (const file of new Set(contents.map((el) => el.file))) if (!/command-palette|mobile-more|action-sheet|studio-panel/.test(file)) assert.match(read(file), /<D\.Title/, file);
  });

  it("手机上不铺满：宽高都留出遮罩，抽屉从状态栏下方 56px 开始", () => {
    const primitive = read(PRIMITIVE);
    assert.match(primitive, /top-\[11vh\][^"]*max-h-\[min\(78vh,calc\(100dvh-2rem\)\)\] w-\[calc\(100vw-2rem\)\]/);
    assert.match(primitive, /MOBILE_DRAWER_GAP = "max-md:top-\[calc\(var\(--sat\)\+3\.5rem\)\]/);
    for (const file of ["docs/doc-peek-panel.tsx", "orca/workbench/orca-drawer.tsx"]) assert.match(read(`src/components/${file}`), /MOBILE_DRAWER_GAP/, file);
    const full = dialogs.filter((el) => /(?:^|[\s"])(?:max-md:)?(?:inset-0|w-full|w-screen|max-h-none|h-screen|h-dvh)\b/.test(el.attrs.get("className") ?? ""));
    assert.deepEqual(full.map((el) => el.at), []);
    assert.doesNotMatch(read("src/app/(app)/oa/calendar/event-dialog.tsx"), /max-md:inset-0|max-md:max-h-none/);
  });

  it("有没保存的改动时，点遮罩和 Esc 都走同一个拦截", () => {
    const primitive = read(PRIMITIVE);
    assert.match(primitive, /onEscapeKeyDown=\{\(e\) => \{[\s\S]*?guardUnsaved\(e\);/);
    assert.match(primitive, /onPointerDownOutside=\{\(e\) => \{[\s\S]*?guardUnsaved\(e\);/);
    assert.match(primitive, /unsaved = footer \? "cancel" : "discard"/);
  });
});

describe("输入框与右侧按钮同一行", () => {
  const html = renderToStaticMarkup(
    createElement(ActionField, { label: "节点名称", hint: "留空自动取主机名", action: createElement(Button, { variant: "primary" }, "生成配对码") } as ComponentProps<typeof ActionField>, createElement(Input, { placeholder: "例如" })),
  );

  it("标签在上、控件与按钮同一行、提示在整行下方", () => {
    const row = /<div class="flex items-center gap-2[^"]*">(.*?)<\/div>/.exec(html);
    assert.ok(row, html);
    assert.match(row[1], /^<input[^>]*>.*<button/);
    assert.doesNotMatch(row[1], /节点名称|留空/);
    assert.ok(html.indexOf("节点名称") < row.index && html.indexOf("留空自动取主机名") > row.index + row[0].length);
  });

  it("按钮和 Input 同高、同圆角；标签与提示关联到控件", () => {
    assert.match(html, /\[&amp;&gt;button\]:h-\[34px\] \[&amp;&gt;button\]:rounded-\[7px\] max-md:\[&amp;&gt;button\]:h-9/);
    assert.match(html, /<input[^>]*class="[^"]*rounded-\[7px\][^"]*h-\[34px\] max-md:h-9/);
    const id = /<input[^>]* id="([^"]+)"/.exec(html)?.[1];
    assert.ok(id && html.includes(`for="${id}"`) && html.includes(`aria-describedby="${id}-hint"`) && html.includes(`id="${id}-hint"`), html);
  });

  it("Orca 节点接入：用 ActionField，没有 footer", () => {
    const file = "src/components/settings/orca-node-access-dialog.tsx";
    assert.match(read(file), /<ActionField\s+label="节点名称（可选）"/);
    assert.equal(dialogs.find((el) => el.file === file)?.attrs.has("footer"), false);
  });
});

describe("按钮三级层级", () => {
  const markup = (danger: boolean, variant?: "default" | "ghost" | "primary") =>
    renderToStaticMarkup(createElement(ConfirmButton, { danger, variant, onConfirm: () => {} }, "撤销接入"));

  it("危险操作的触发按钮用危险色，其它按钮不变", () => {
    assert.match(markup(true), /oa-btn-keycap oa-btn-danger/);
    assert.match(markup(true, "ghost"), /oa-btn-ghost oa-btn-danger/);
    assert.match(markup(false, "ghost"), /oa-btn-ghost(?! oa-btn-danger)/);
    assert.match(markup(false, "primary"), /oa-btn-frosted/);
  });

  it("弹窗里没有手写的实心红按钮或强调色按钮", () => {
    const raw = dialogs.filter((el) => /\bbg-(?:danger|accent|brand)\b[^"]*text-white/.test(el.attrs.get("footer") ?? ""));
    assert.deepEqual(raw.map((el) => el.at), []);
  });

  it("主按钮的描边比次级按钮深，危险色只引用 Token", () => {
    const css = read("src/app/globals.css");
    const alpha = (name: string) => Number(new RegExp(`--${name}: rgba\\([^)]*, ([\\d.]+)\\)`).exec(css)?.[1]);
    assert.ok(alpha("frosted-edge") > alpha("line-strong") * 2);
    assert.match(css, /\.oa-btn-frosted \{[^}]*border: 1px solid var\(--frosted-edge\)/);
    const danger = [...css.matchAll(/\.oa-btn-danger[^{]*\{([^}]*)\}/g)].map((match) => match[1]).join();
    assert.match(danger, /var\(--color-risk-ink\)/);
    assert.doesNotMatch(danger, /#[0-9a-f]{3,8}|rgba?\(/i);
  });
});
